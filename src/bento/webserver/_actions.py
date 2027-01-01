# SPDX-License-Identifier: AGPL-3.0-or-later
"""Queued actions, sends, body/enumerate backfill, the inbox brief, and the summariser worker."""

from __future__ import annotations

import json
import sqlite3
import time
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, cast

# summarize_message is resolved off the package namespace (the monkeypatch seam).
from bento import webserver
from bento.eml import parse_eml
from bento.store import ACTION_UNDO_WINDOW, Press
from bento.store.history import clean_label_ids
from bento.summarize import inbox_brief

from ._constants import (
    _BODY_BATCH,
    _BODY_WANTED_SECONDS,
    _HISTORY_PRUNE_SECONDS,
    _HISTORY_RETRY_SECONDS,
    _SUMMARY_BATCH,
    _SUMMARY_COOLDOWN_SECONDS,
    _SUMMARY_TICK_SECONDS,
    log,
)
from ._helpers import (
    Response,
    _json,
    _json_object_body,
    _reported_turn,
    _str_param,
)

if TYPE_CHECKING:
    from ._protocol import AppProtocol

    _Base = AppProtocol
else:
    _Base = object


class ActionsMixin(_Base):
    """Queued actions, sends, body/enumerate backfill, the inbox brief, and the summariser worker."""

    def run_summarizer_worker(self) -> None:
        """Daemon loop: summarise the newest messages lacking a summary, then sleep. Never raises out
        of the loop, so a single bad message can't stop the worker."""
        cooldown: dict[str, float] = {}
        while True:
            time.sleep(_SUMMARY_TICK_SECONDS)
            try:
                self._summarizer_tick(cooldown)
            except Exception as exc:
                log.warning("summarizer tick failed: %s", exc)

    def run_history_pruner(self) -> None:
        """Daemon loop: drop history past its keep time, at start and then daily, or within the hour when the
        database was busy."""
        while True:
            pause = _HISTORY_PRUNE_SECONDS
            try:
                self._store.prune_history()
            except sqlite3.OperationalError as exc:
                pause = _HISTORY_RETRY_SECONDS
                log.warning("history prune put off: %s", exc)
            time.sleep(pause)

    def _summarizer_tick(self, cooldown: dict[str, float]) -> None:
        """One pass: summarise up to _SUMMARY_BATCH messages (concurrency 1), logging spend per
        provider. ``cooldown`` maps a message id to the monotonic time its retry unblocks."""
        from bento.models import provider_for  # noqa: PLC0415 -- lazy, avoids import cycle

        now = time.monotonic()
        for mid in [m for m, exp in cooldown.items() if exp <= now]:
            cooldown.pop(mid, None)
        # Pull more than we'll do so cooled-down messages at the top don't starve older ones.
        candidates = self._store.messages_needing_summary(_SUMMARY_BATCH * 6)
        settings = self._store.get_settings()
        self._newsletter_tick(settings, cooldown, now)
        done = {"vertex": 0, "openrouter": 0}
        chars = {"vertex": 0, "openrouter": 0}
        processed = 0
        for msg in candidates:
            if processed >= _SUMMARY_BATCH:
                break
            message_id = msg["message_id"]
            if message_id in cooldown:
                continue
            body = (msg["body_text"] or "").strip()
            if not body:
                continue
            account = msg["account"]
            account_row = self._store.get_account(account) if account else None
            model = account_row.summarizer_model if account_row else ""
            provider = provider_for(account, settings) if account else "vertex"
            summary = webserver.summarize_message(settings, account, msg["subject"], body, model)
            processed += 1
            if summary:
                self._store.set_message_summary(message_id, summary)
                done[provider] = done.get(provider, 0) + 1
                chars[provider] = chars.get(provider, 0) + len(body)
            else:
                # The provider can't summarise this one (no key / unreachable); park and move on.
                cooldown[message_id] = now + _SUMMARY_COOLDOWN_SECONDS
        if done["vertex"] or done["openrouter"]:
            log.info(
                "summarizer tick: vertex=%d (%d chars) openrouter=%d (%d chars); %d parked",
                done["vertex"],
                chars["vertex"],
                done["openrouter"],
                chars["openrouter"],
                len(cooldown),
            )

    def _brief_get(self) -> Response:
        """The cached Inbox briefs, per provider group: ``{"work": {...}, "personal": {...}}``. The two
        are cached separately and never mix (work = non-personal on Vertex, personal = allowlisted on
        OpenRouter). A group never generated reads empty."""
        groups = self._store.get_brief_groups()
        empty = {"content": "", "created_at": ""}
        return _json(
            200,
            {
                "work": groups.get("work", empty),
                "personal": groups.get("personal", empty),
            },
        )

    def _api_models(self, query: dict[str, list[str]]) -> Response:
        """The model picker list for ``?account=``: OpenRouter's Anthropic+Gemini models for an
        allowlisted personal account, this deployment's Vertex models otherwise (and when no account
        is given). Each model's id, name, cost tier and whether it's callable here; ``provider`` and
        ``openrouter_key_present`` say which provider this account uses and whether its key is mounted.
        Cached 24h; ?recheck=1 re-probes. Lazy import; never raises."""
        recheck = _str_param(query, "recheck", "") in ("1", "true", "yes")
        account = _str_param(query, "account", "") or None
        settings = self._store.get_settings()
        try:
            from bento.models import (  # noqa: PLC0415 -- lazy, best-effort
                get_models,
                last_checked,
                provider_for,
                read_openrouter_key,
            )

            models = get_models(settings, account, recheck=recheck)
            provider = provider_for(account, settings) if account else "vertex"
            return _json(
                200,
                {
                    "models": models,
                    "cached_at": last_checked(settings, account),
                    "provider": provider,
                    "openrouter_key_present": bool(read_openrouter_key()),
                },
            )
        except Exception:
            log.warning("model listing failed", exc_info=True)
            return _json(
                200,
                {
                    "models": [],
                    "cached_at": "",
                    "provider": "vertex",
                    "openrouter_key_present": False,
                },
            )

    def _brief_generate(self, origin: str | None, body: bytes) -> Response:
        """Generate Inbox brief(s) PER PROVIDER GROUP and cache each separately. Work (non-personal
        threads) runs on Vertex; personal (allowlisted threads) runs on OpenRouter -- each group only
        ever summarises its own provider's threads, so no Red Hat content reaches OpenRouter and no
        personal content reaches Vertex (enforced in summarize). An all-inboxes POST generates both
        groups (work first); a single-account POST (``{"account": ...}``) generates only that
        account's group. Each group degrades to empty + ``unavailable`` when its model isn't usable
        (e.g. personal with no OpenRouter key) -- never a fallback to the other provider."""
        from bento.models import provider_for  # noqa: PLC0415 -- lazy, avoids import cycle

        settings = self._store.get_settings()
        try:
            parsed = json.loads(body) if body else {}
        except json.JSONDecodeError:
            parsed = {}
        account = str(parsed.get("account", "")).strip() if isinstance(parsed, dict) else ""
        since = self._window_since()
        addresses = [account] if account else self._store.enabled_account_addresses()
        sections: list[dict[str, object]] = []
        for address in addresses:
            rows = self._store.list_threads(60, inbox_only=True, since=since, accounts=[address])
            lines = [
                ("[unread] " if row.unread else "")
                + (row.from_name or row.from_address or "?")
                + ": "
                + (row.subject or "(no subject)")
                for row in rows[:40]
            ]
            if lines:
                sections.append({"account": address, "lines": lines})
        if account:
            groups = ["personal" if provider_for(account, settings) == "openrouter" else "work"]
        else:
            groups = ["work", "personal"]  # work first
        out: dict[str, object] = {}
        for grp in groups:
            content = inbox_brief(settings, sections, grp)
            if content:
                out[grp] = self._store.set_brief_group(grp, content)
            else:
                out[grp] = {"content": "", "created_at": "", "unavailable": True}
        return _json(200, out, origin)

    def _sends_pending(self, query: dict[str, list[str]]) -> Response:
        account = _str_param(query, "account", "")
        if not account:
            return _json(400, {"error": "account is required"})
        return _json(200, {"sends": self._store.pending_sends(account)})

    def _sends_pending_accounts(self) -> Response:
        return _json(200, {"accounts": self._store.accounts_with_pending_sends()})

    def _sends_failures(self, query: dict[str, list[str]]) -> Response:
        """Drafts whose send failed since ``since`` (an ISO cursor), so the UI toasts them with a
        Retry. Without ``since``, returns just the current cursor to seed the poll."""
        cursor = datetime.now(UTC).isoformat()
        if not query.get("since"):
            return _json(200, {"failures": [], "cursor": cursor})
        failures = self._store.failed_sends_since(_str_param(query, "since", ""))
        return _json(200, {"failures": failures, "cursor": cursor})

    def _sends_report(self, origin: str | None, body: bytes) -> Response:
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_results = parsed.get("results")
        if not isinstance(raw_results, list):
            return _json(400, {"error": "results must be a list"}, origin)
        done = 0
        for item in raw_results:
            if not isinstance(item, dict):
                continue
            raw_id = item.get("id")
            if isinstance(raw_id, bool) or not isinstance(raw_id, int):
                continue
            error = item.get("error")
            turn = _reported_turn(item)
            # Not now (the Gmail tab was in view, or Scott had a compose open): the extension never
            # touched the send, so it goes back in the queue without counting as a failure. One that may have gone
            # out never does: it waits for Scott.
            maybe_sent = item.get("maybe_sent") is True and not item.get("ok")
            if item.get("retry") is True and not item.get("ok") and not maybe_sent:
                waiting_on = error if isinstance(error, str) else ""
                log.info("send %d waits: %s", raw_id, waiting_on or "no reason given")
                summary = self._store.requeue_send(raw_id, waiting_on, turn)
            else:
                ok = None if maybe_sent else bool(item.get("ok"))
                summary = self._store.complete_send(raw_id, ok, error if isinstance(error, str) else "", turn)
                if item.get("copy_gone") is True and not item.get("ok"):
                    self._store.forget_gmail_copy(raw_id)
            if summary is not None:
                done += 1
        return _json(200, {"recorded": done}, origin)

    def _gmail_drafts_report(self, origin: str | None, body: bytes) -> Response:
        """What became of one Gmail copy of a draft: {id, turn, outcome, stamp_ms, error}. See
        store.settle_gmail_draft for the outcomes."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        numbers = [n for n in map(parsed.get, ("id", "turn", "stamp_ms")) if isinstance(n, int)]
        outcome = parsed.get("outcome")
        if not isinstance(outcome, str) or len(numbers) != 3:
            return _json(400, {"error": "id, turn, stamp_ms and outcome are required"}, origin)
        copy_id, turn, stamp_ms = numbers
        known = self._store.settle_gmail_draft(copy_id, turn, outcome, stamp_ms)
        log.info("gmail draft copy %d: %s%s", copy_id, outcome, f" ({parsed['error']})" if parsed.get("error") else "")
        return _json(200, {"recorded": known}, origin)

    _ACTION_NAMES = (
        "archive",
        "unarchive",
        "trash",
        "read",
        "unread",
        "star",
        "unstar",
        "mute",
        "unmute",
        "delete",
        "spam",
    )

    def _actions_submit(self, origin: str | None, body: bytes) -> Response:
        """Apply an action to one or more threads in Bento and queue it for the extension: ``{action, thread_ids,
        hold, client_key, confirm_live}`` -> ``{applied, actions: [{id, thread_id, ...}]}``. With ``hold`` true the
        extension gets it only once the Undo window (ACTION_UNDO_WINDOW) has passed, and the ids are what
        /api/actions/undo takes. ``client_key`` names the press: the same one again applies nothing twice."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        action = parsed.get("action")
        raw_ids = parsed.get("thread_ids")
        if action not in self._ACTION_NAMES or not isinstance(raw_ids, list):
            return _json(400, {"error": "action and thread_ids are required"}, origin)
        thread_ids = [t for t in raw_ids if isinstance(t, str)]
        # An explicit per-chat confirm (the "Delete chat" / "Report spam" dialog) arms that one Messenger
        # mirror to run live without flipping the global dry_run. Honoured only for a single chosen thread --
        # a bulk action never carries one -- and only ever for delete/spam on Messenger inside the store.
        confirm_live = bool(parsed.get("confirm_live")) and len(thread_ids) == 1
        key = parsed.get("client_key")
        press = Press(
            hold=ACTION_UNDO_WINDOW if parsed.get("hold") is True else timedelta(0),
            key=key if isinstance(key, str) else "",
        )
        results: list[dict[str, Any]] = []
        for tid in thread_ids:
            try:
                saved = self._store.perform_action(action, tid, actor="web", confirm_live=confirm_live, press=press)
            except sqlite3.Error as exc:
                # The ones before it are saved and will go out, so answer for them. The short count tells the page.
                log.warning(
                    "action %s stopped after %d of %d thread(s): %s", action, len(results), len(thread_ids), exc
                )
                break
            if saved is not None:
                results.append(saved)
        self._wake_for([r["due"] for r in results if r["state"] == "queued"])
        log.info("action %s applied to %d thread(s)", action, len(results))
        return _json(200, {"applied": len(results), "actions": results}, origin)

    def _wake_for(self, dues: list[str]) -> None:
        """Nudge the extension's parked long-poll for queued actions that may go out at these times ('' for at once),
        so a background tab drains them promptly instead of at the next poll. Those due within the same second share
        a wake, at the last of them. One for at once is an alarm too: a poke that falls between two polls wakes
        nobody, and the next look at the queue is minutes away (a2908)."""
        now = datetime.now(UTC)
        waits = [(datetime.fromisoformat(due) - now).total_seconds() if due else 0.0 for due in dues]
        if any(wait <= 0 for wait in waits):
            self._sync.poke_in(0.0)
        for wait in {int(wait): wait for wait in sorted(waits) if wait > 0}.values():
            self._sync.poke_in(wait)

    def _actions_undo(self, origin: str | None, body: bytes) -> Response:
        """Scott pressed Undo: ``{ids}``, the action ids his press returned -> ``{undone: [id], refused: [{id,
        reason}]}``. See store.undo_actions for the reasons."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        ids = parsed.get("ids")
        if not isinstance(ids, list) or not all(type(i) is int for i in ids):
            return _json(400, {"error": "ids must be a list of action ids"}, origin)
        outcomes = self._store.undo_actions(ids)
        undone = [o["id"] for o in outcomes if o["outcome"] == "undone"]
        refused = [{"id": o["id"], "reason": o["outcome"]} for o in outcomes if o["outcome"] != "undone"]
        # An older action the undone one had replaced waits again, and its own wake may have passed meanwhile.
        if undone:
            self._wake_for(self._store.dues())
        log.info("undo: %d action(s) taken back, %d refused", len(undone), len(refused))
        return _json(200, {"undone": undone, "refused": refused}, origin)

    def _react(self, origin: str | None, body: bytes) -> Response:
        """Queue an emoji reaction to one Messenger message or Google Messages text and nudge the
        extension. Message-level, so it takes a single thread_id + source_message_id + emoji rather
        than the thread-list action shape."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        thread_id = parsed.get("thread_id")
        source_message_id = parsed.get("source_message_id")
        emoji = parsed.get("emoji")
        remove = bool(parsed.get("remove"))  # a removal un-reacts Scott's own emoji (batch 10); default add
        if not (isinstance(thread_id, str) and isinstance(source_message_id, str) and isinstance(emoji, str)):
            return _json(400, {"error": "thread_id, source_message_id and emoji are required"}, origin)
        summary = self._store.queue_messenger_react(thread_id, source_message_id, emoji, actor="web", remove=remove)
        if summary is None:
            return _json(400, {"error": "not a message Bento can react to, or an unsupported reaction"}, origin)
        if "refused" in summary:
            return _json(409, {"error": summary["refused"]}, origin)
        if summary["state"] == "queued":
            self._wake_for([summary["due"]])
        return _json(200, {"reacted": summary}, origin)

    def _actions_pending(self, query: dict[str, list[str]]) -> Response:
        """The extension pulls the queued actions for one account (marked 'sent' as handed out). ``reacts=only``
        gives the reactions alone, ``reacts=none`` all the rest."""
        account = _str_param(query, "account", "")
        if not account:
            return _json(400, {"error": "account is required"})
        reacts = {"only": True, "none": False}.get(_str_param(query, "reacts", ""))
        return _json(200, {"actions": self._store.pending_actions(account, reacts=reacts)})

    def _wake_due_source_snoozes(self) -> int:
        """Unarchive at the source each non-Gmail thread whose snooze has come due and that a snooze
        archived there, dropping its snooze -- so it returns to the inbox on the platform as well as in
        Bento (Scott: every snooze uses the platform's own archive). Driven both by the extension's
        pending-accounts poll and by a thread-list read, whichever comes first. Returns how many woke."""
        woke = self._store.due_source_snoozes()
        for tid in woke:
            self._store.perform_action("unarchive", tid, actor="snooze")
        if woke:
            self._sync.poke()  # a queued source unarchive: wake the parked extension long-poll to mirror it
        return len(woke)

    def _actions_pending_accounts(self) -> Response:
        """The accounts that have queued actions, without marking any sent -- so the extension
        opens a background tab only for accounts that actually need mirroring. A snooze that has come
        due is first unarchived at the source here (the extension's frequent poll). ``slack_reacts`` names the
        Slack workspaces with a reaction waiting, which goes out apart from the rest."""
        self._wake_due_source_snoozes()
        accounts = self._store.accounts_with_pending_actions()
        return _json(200, {"accounts": accounts, "slack_reacts": self._store.slack_accounts_with_reacts()})

    def _actions_report(self, origin: str | None, body: bytes) -> Response:
        """The extension reports the outcome of each mirrored action. A Messages mirror dry-run probe
        (the control it WOULD click, not clicked) is logged and the action kept queued. A Gmail refusal
        is retried a few times, then rolls Bento back. A ``retry`` result (the account's Gmail tab was
        not ready, so nothing was attempted) is held pending with a backoff instead, and only fails
        after it has waited out its budget -- so a tab that is briefly not ready never bounces the mail
        back."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_results = parsed.get("results")
        if not isinstance(raw_results, list):
            return _json(400, {"error": "results must be a list"}, origin)
        done = 0
        for item in raw_results:
            if not isinstance(item, dict) or isinstance(item.get("id"), bool) or not isinstance(item.get("id"), int):
                continue
            raw_id = item["id"]
            error = item.get("error")
            turn = _reported_turn(item)
            # Riders, no-ops unless the item carried them: that a Gmail reaction may have landed unheard, the
            # Gmail @-label dry-run strip log (item 6), and the Gmail label ids a relabel resolved so the next one
            # need not search. The store methods tolerate an empty payload, so no truthiness guard is needed here.
            self._store.note_react_maybe_sent(raw_id, item.get("maybe_sent"))
            dry = item.get("dry_run_labels")
            if isinstance(dry, list):
                self._store.record_label_mirror_dryrun(raw_id, [p for p in dry if isinstance(p, str)])
            label_ids = item.get("label_ids")
            if isinstance(label_ids, dict):
                self._store.record_gmail_label_ids(raw_id, label_ids)
            # The label ids Gmail showed on each message before and after the try, for the action's history.
            gmail_labels = clean_label_ids(item.get("gmail_labels"))
            # Terminal step, one of three. dry_run: a Messages mirror probe (not an outcome) -- record it
            # and keep the action queued. retry: a not-ready Gmail tab, held with a backoff rather than
            # spending a terminal refusal try. else: the real outcome -- done, or retried then rolled back.
            if item.get("dry_run") is True:
                probe = item.get("probe")
                probed = probe if isinstance(probe, dict) else {}
                summary = self._store.note_messages_mirror_dryrun(raw_id, probed, turn)
            elif bool(item.get("retry")):
                # A retry report means the tab wasn't ready, so nothing was attempted (or, with ``maybe_sent``, that a
                # Gmail reaction went out and nothing said whether it landed): whatever the tab said it
                # is waiting on is a reason worth showing. Keep any non-empty one -- most sources (LinkedIn, and
                # some Messenger/Messages paths) never used the "waiting: " form a few others do, so filtering on
                # that prefix dropped every one of theirs and the hold showed an empty reason (a2888).
                said = error if isinstance(error, str) else ""
                summary = self._store.hold_action_not_ready(raw_id, said[:500], gmail_labels, turn=turn)
            else:
                # Settled without the site changing (a read mark on a chat archived there): done, with the reason kept.
                ok = bool(item.get("ok"))
                err = error if isinstance(error, str) and (not ok or item.get("not_applied") is True) else ""
                summary = self._store.complete_action(raw_id, ok, err, gmail_labels, turn=turn)
            if summary is not None:
                done += 1
                self._wake_for_retry(summary)
        return _json(200, {"recorded": done}, origin)

    def _wake_for_retry(self, summary: dict[str, Any]) -> None:
        """Have a Slack action or a Gmail reaction that didn't land tried again when it is due: nothing else looks at
        the queue for minutes, and Scott expects it, or the word that it failed, within seconds."""
        gmail_react = summary["action"] == "react" and summary["thread_id"].startswith("gmail:")
        if summary["state"] == "queued" and (gmail_react or summary["thread_id"].startswith("slack:")):
            self._wake_for([summary.get("due", "")])

    def _bodies_pending(self, query: dict[str, list[str]]) -> Response:
        """One batch of Gmail messages needing a body, newest first, for the given account."""
        account = _str_param(query, "account", "")
        if not account:
            return _json(400, {"error": "account is required"})
        raw_limit = _str_param(query, "limit", "")
        limit = int(raw_limit) if raw_limit.isdigit() else _BODY_BATCH
        bodies = self._store.messages_needing_body(account, limit=limit)
        return _json(200, {"bodies": bodies})

    def _bodies_pending_accounts(self) -> Response:
        """Accounts with any Gmail message still missing a body, so the extension opens a tab only
        when there is work to do. Empty once the backfill has caught up."""
        return _json(200, {"accounts": self._store.accounts_needing_body()})

    def _bodies_want(self, origin: str | None, body: bytes) -> Response:
        """Scott opened a conversation Bento holds only a preview of: POST /api/bodies/want {"thread_id"} has the
        extension fetch its missing text now, not at the backfill's turn minutes later (a2978). Answers how many
        messages are on their way, 0 with no extension to fetch them, so the page never waits for nothing."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        thread_id = parsed.get("thread_id")
        if not isinstance(thread_id, str) or not thread_id:
            return _json(400, {"error": "thread_id is required"}, origin)
        items = self._store.thread_needing_body(thread_id)
        if not items or not self._ext_connected():
            return _json(200, {"waiting": 0}, origin)
        now = time.monotonic()
        on_their_way = self._bodies_on_their_way()
        fresh = [item for item in items if item["message_id"] not in on_their_way]
        self._bodies_wanted = on_their_way | {
            item["message_id"]: {"thread_id": thread_id, "item": item, "at": now, "handed": False} for item in fresh
        }
        if fresh:
            self._sync.poke_in(0.0)  # not poke(): one that falls between two polls wakes nobody (a2908)
        return _json(200, {"waiting": len(items)}, origin)

    def _bodies_on_their_way(self) -> dict[str, dict[str, object]]:
        """The opened messages still being fetched, without those asked for too long ago to be coming."""
        oldest = time.monotonic() - _BODY_WANTED_SECONDS
        return {mid: want for mid, want in self._bodies_wanted.copy().items() if cast("float", want["at"]) > oldest}

    def _bodies_waiting(self, query: dict[str, list[str]]) -> Response:
        """GET /api/bodies/want?thread_id= -> how many of the conversation's messages are still being fetched."""
        thread_id = _str_param(query, "thread_id", "")
        waiting = [want for want in self._bodies_on_their_way().values() if want["thread_id"] == thread_id]
        return _json(200, {"waiting": len(waiting)})

    def _bodies_wanted_pending(self) -> Response:
        """GET /api/bodies/wanted: the opened messages for the extension to fetch, by account, newest first and each
        handed out once."""
        by_account: dict[str, list[dict[str, str]]] = {}
        for want in self._bodies_on_their_way().values():
            if not want["handed"]:
                want["handed"] = True
                item = cast("dict[str, str]", want["item"])
                by_account.setdefault(item["account"], []).append(item)
        return _json(200, {"wanted": [{"account": a, "bodies": items} for a, items in by_account.items()]})

    def _bodies_stats(self) -> Response:
        """Coverage for the backfill: total Gmail rows and how many carry a real body."""
        return _json(200, self._store.body_backfill_stats())

    def _bodies_report(self, origin: str | None, body: bytes) -> Response:
        """The extension posts the fetched RFC 822 source for each message; we store it in place
        (keyed on the exact message_id) and re-index FTS. A thin/failed fetch is simply skipped."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_bodies = parsed.get("bodies")
        if not isinstance(raw_bodies, list):
            return _json(400, {"error": "bodies must be a list"}, origin)
        stored = 0
        rejected = 0
        for item in raw_bodies:
            if not isinstance(item, dict):
                continue
            message_id = item.get("message_id")
            eml = item.get("eml")
            if not isinstance(message_id, str) or not isinstance(eml, str) or not eml:
                continue
            # Proof trail (per Prime): log the id the extension keyed the om fetch on against the
            # Message-ID the returned source actually carries. When they disagree across rows of a
            # thread, the fetch resolved to the wrong message.
            sent_id = item.get("sent_id")
            parsed_eml = parse_eml(eml)
            got_mid = parsed_eml.message_id if parsed_eml is not None else ""
            accepted = self._store.set_message_body(message_id, eml)
            self._bodies_wanted.pop(message_id, None)
            log.info(
                "bodies/report item: row=%s sent=%s got-Message-ID=%s accepted=%s",
                message_id,
                sent_id if isinstance(sent_id, str) else "?",
                got_mid or "?",
                accepted,
            )
            if accepted:
                stored += 1
            else:
                rejected += 1
        # Rows the extension attempted but could not fetch at all (no 2xx raw source) never reach
        # set_message_body, so count them here too: without this they stay bodyless with an unchanged
        # miss count and are re-handed-out every cycle (the empty-body retry loop). A 429-throttled run
        # reports none of these, so a transient rate-limit never burns a miss.
        raw_misses = parsed.get("misses")
        missed = 0
        if isinstance(raw_misses, list):
            for mid in raw_misses:
                if isinstance(mid, str) and mid:
                    self._store.note_body_miss(mid)
                    self._bodies_wanted.pop(mid, None)
                    missed += 1
        log.info(
            "bodies/report: received=%d stored=%d rejected=%d missed=%d", len(raw_bodies), stored, rejected, missed
        )
        return _json(200, {"stored": stored}, origin)

    def _enumerate_pending(self, query: dict[str, list[str]]) -> Response:
        """Gmail threads whose stored source implies more messages than we hold rows for. The
        extension opens each thread's conversation and reads every message id, so the missing replies
        (middle and sent messages, never seen as a list row) become their own rows."""
        account = _str_param(query, "account", "")
        raw_limit = _str_param(query, "limit", "")
        limit = int(raw_limit) if raw_limit.isdigit() else _BODY_BATCH
        threads = self._store.threads_needing_enumeration(account, limit=limit)
        if threads:
            # Diag: which threads are short and by how much, before the extension opens any tab.
            log.info(
                "enumerate/pending: account=%s flagged=%d %s",
                account or "*",
                len(threads),
                " ".join(f"{t['thread_hex']}(want={t['want']},have={t['have']})" for t in threads),
            )
        return _json(200, {"threads": threads})

    def _enumerate_pending_accounts(self) -> Response:
        """Accounts with any thread short of its implied message count, so the extension opens a tab
        only when there is enumeration work to do."""
        # Server-side shortcut first: add the first message of any short thread missing it (the thread
        # hex is its id), so the common 'original email missing' case is fixed without a DOM read and the
        # backfill fills it. Runs on this cheap polled probe so newly-synced threads are caught without a
        # restart. Idempotent; only the middle/sent replies then need the extension's enumeration.
        added = self._store.ensure_first_message_rows(limit=500)
        if added:
            self._sync.note_ingest()
            log.info("enumerate/accounts: added %d first-message rows via thread-hex shortcut", added)
        return _json(200, {"accounts": self._store.accounts_needing_enumeration()})

    def _enumerate_report(self, origin: str | None, body: bytes) -> Response:
        """The extension posts every message id it read off one thread's conversation; we create a
        bodyless row for each we do not already hold, and the per-message backfill fills it (under the
        Message-ID guard). ``{account, thread_hex, message_hexes:[...]}`` -> ``{added}``."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        account = parsed.get("account")
        thread_hex = parsed.get("thread_hex")
        raw_hexes = parsed.get("message_hexes")
        if not isinstance(thread_hex, str) or not thread_hex or not isinstance(raw_hexes, list):
            return _json(400, {"error": "thread_hex (str) and message_hexes (list) are required"}, origin)
        hexes = [h for h in raw_hexes if isinstance(h, str) and h.strip()]
        added = self._store.add_enumerated_messages(account if isinstance(account, str) else "", thread_hex, hexes)
        self._store.note_enumeration(thread_hex, added)
        if added:
            self._sync.note_ingest()
        # Diag: what the conversation yielded against what the server expected (``want``). ``found`` is
        # the raw count the extension read; ``short`` is true when it still came back under target, so a
        # conversation that could not be fully read is visible instead of silently looking complete.
        want = parsed.get("want")
        found = parsed.get("found")
        want_n = int(want) if isinstance(want, int) else 0
        found_n = int(found) if isinstance(found, int) else len(hexes)
        log.info(
            "enumerate/report: thread=%s want=%d found=%d discovered=%d added=%d short=%s",
            thread_hex,
            want_n,
            found_n,
            len(hexes),
            added,
            bool(want_n and found_n < want_n),
        )
        return _json(200, {"added": added}, origin)

    def _label_mirror_recent(self, query: dict[str, list[str]]) -> Response:
        """The recent dry-run @-label strip observations for one account, for the Settings panel."""
        account = _str_param(query, "account", "")
        if not account:
            return _json(400, {"error": "account is required"})
        return _json(200, {"recent": self._store.recent_label_mirror(account)})

    def _messages_mirror_recent(self, query: dict[str, list[str]]) -> Response:
        """The recent Messages archive/read mirror dry-run probes for one account, for the Settings panel:
        what the mirror would click (role + allow-listed label match) before real clicks are on.

        Request: ``?account=<address>`` (required). Missing -> 400 ``{"error": "account is required"}``.
        Response 200: ``{"recent": [{"thread_id": str, "at": iso8601, "subject": str, "probe": {"found":
        bool, "allowed": bool, "verb": "archive"|"read"|"unread"|"", "role": str, "label_hash": str}},
        ...]}`` newest first (``recent`` is ``[]`` when there are none). The probe is content-free: no
        conversation name, number or message text, only the control's role and a hash of its aria-label."""
        account = _str_param(query, "account", "")
        if not account:
            return _json(400, {"error": "account is required"})
        return _json(200, {"recent": self._store.recent_messages_mirror(account)})

    def _actions_failures(self, query: dict[str, list[str]]) -> Response:
        """Actions rolled back after a refusal since ``since`` (an ISO cursor), so the UI can toast them and
        put the rows back. Without ``since``, returns just the current cursor to seed the poll. ``held`` is what the
        sites haven't taken yet, always in full, for the conversations to show."""
        cursor = datetime.now(UTC).isoformat()
        since = _str_param(query, "since", "")
        failures = self._store.failed_actions_since(since) if since else []
        return _json(200, {"failures": failures, "cursor": cursor, "held": self._store.held_actions()})
