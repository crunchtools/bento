# SPDX-License-Identifier: AGPL-3.0-or-later
"""Sync delta, long-poll, ingest, and the reconcile/truth endpoints."""

from __future__ import annotations

import time
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

from bento.eml import DEFAULT_SOURCE, IngestMessage
from bento.sources import SOURCES
from bento.store import (
    CATEGORY_LABEL_PATHS,
    LINE_SOURCES,
    SourceLabel,
    derive_message_id,
)

from ._constants import (
    log,
)
from ._helpers import (
    Response,
    _batch_view,
    _diag_shape,
    _folded_view_label,
    _inbox_membership,
    _json,
    _json_object_body,
    _messages_removal_floor,
    _prune_controls,
    _raw_source_labels,
    _read_began_at,
    _resolve_chat_removal_floor,
    _str_param,
    _strings,
    _unsent_slack_message,
)

#: The views whose list says what is in a source's inbox. A post that names none is from before they were named.
_INBOX_VIEWS = ("", "inbox", "history")

#: The floor of a read that covers all mail: older than any message.
_ALL_TIME = "1970-01-01T00:00:00+00:00"

if TYPE_CHECKING:
    from ._protocol import AppProtocol

    _Base = AppProtocol
else:
    _Base = object


def _str_field(payload: dict[str, object], key: str) -> str:
    """One string field from an untrusted ingest payload: the value when it is a string, else ""."""
    value = payload.get(key)
    return value if isinstance(value, str) else ""


class SyncMixin(_Base):
    """Sync delta, long-poll, ingest, and the reconcile/truth endpoints."""

    def _last_sync(self, snapshot_last_sync: str | None) -> str | None:
        """The last-sync time to report: the coordinator's in-memory clock, or (when it has
        none, e.g. right after a restart) the newest stored ingest time, so the freshness line
        never reads "never" while mail is plainly in the store."""
        return snapshot_last_sync or self._store.latest_ingest_time()

    def _sync_wait(self, query: dict[str, list[str]]) -> Response:
        """The extension's long-poll: blocks until a Refresh asks for a sync. The extension
        tags the URL with its version (?v=), so this doubles as its check-in heartbeat."""
        version = _str_param(query, "v", "")
        if version:
            self._ext_version = version
        reported_build = _str_param(query, "b", "")
        if reported_build:
            self._ext_build = reported_build  # the build id the extension last reported (diagnostics)
        self._ext_checkin = datetime.now(UTC).isoformat()
        if self._drain_on_connect:
            self._drain_on_connect = False
            requested = True
        else:
            requested = self._sync.wait_for_request()
        # Tell the extension to reload on any of: the served manifest version differs from the one it
        # reported, Scott clicked "Reload extension" (one-shot, cleared below), or -- the build-id
        # handshake -- the build id it reports (?b=) differs from the one we serve. The handshake is NOT
        # one-shot: it keeps asking every check-in until the reported build matches, so a copy reloaded to
        # stale bytes without a version bump is still corrected. Both build ids must be non-empty to fire,
        # so a copy sending no ?b= (or a server that cannot read its extension) falls back to the version
        # logic. The content script relays the reload to the worker, which calls chrome.runtime.reload().
        served = self._served_ext_version()
        served_build = self._ext_build_id()
        build_mismatch = bool(reported_build) and bool(served_build) and reported_build != served_build
        reload_needed = (
            self._ext_reload_requested or (bool(version) and bool(served) and version != served) or build_mismatch
        )
        if self._ext_reload_requested:
            self._ext_reload_requested = False
        # Hand off a queued sweep command (one-shot): the content script relays it to the worker.
        sweep = self._sweep_requested
        self._sweep_requested = None
        open_messages = self._messages_open_requested
        self._messages_open_requested = ""
        # One-shot source controls the web UI parked (S9b): the content script relays each to the worker.
        # Drop any past their TTL (a client enqueued them while the extension was away), then clear.
        live = _prune_controls(self._pending_controls, time.monotonic())
        self._pending_controls = {}
        controls = [{k: v for k, v in c.items() if k != "parked_at"} for c in live.values()]
        return _json(
            200,
            {
                "sync": requested,
                "reload": reload_needed,
                "sweep": sweep,
                "open_messages": open_messages,
                "control": controls,
                "boot_id": self._boot_id,
            },
        )

    def _window_since(self) -> str | None:
        """The global sync-window cutoff as an ISO timestamp, or None for "all mail". Reads
        ``sync_window_days`` from settings; 0 (or a bad value) means no window."""
        days = self._store.get_settings().get("sync_window_days", 0)
        if not isinstance(days, int) or days <= 0:
            return None
        return (datetime.now(UTC) - timedelta(days=days)).isoformat()

    def _window_since_for(self, account: str) -> str | None:
        """The window cutoff for ONE account: its lookback_days override when set, else the global
        default. 0 (override or global) means all mail -> None. Used by the per-account truth floors
        and folder counts so each account honours its own lookback."""
        default_days = self._store.get_settings().get("sync_window_days", 0)
        if not isinstance(default_days, int):
            default_days = 0
        days = self._store.effective_lookback_days(account, default_days)
        if not isinstance(days, int) or days <= 0:
            return None
        return (datetime.now(UTC) - timedelta(days=days)).isoformat()

    def _truth_floor_for(self, account: str, source: str) -> str:
        """How far back a read of ``account`` speaks for: its window, or everything when that is all mail.
        The extension reads a source with no lookback of its own (Gmail, ``default_lookback_days`` None) back
        to the GLOBAL window, so for it the floor is the newer of the two: mail older than the read looked must
        not be taken for gone. Read off the descriptor, not a source name (a2892)."""
        desc = SOURCES.get(source)
        reads_global_window = desc is not None and desc.default_lookback_days is None
        windows = [self._window_since_for(account), self._window_since() if reads_global_window else None]
        return max((window for window in windows if window), default=_ALL_TIME)

    def _restore_inbox_from_view(
        self, account: str, source: str, view: str, threads: set[str], message_ids: set[str]
    ) -> None:
        """Bring back any thread Bento stranded out of the inbox that Gmail's own Inbox VIEW still renders
        (a2862). A confirmed #inbox / #category scrape is Gmail's word that these threads are in the inbox,
        so it corrects the in:inbox SEARCH's blind spot. The store matches a stored row by the thread id the
        view reports OR by a message id it reports -- the message id survives Gmail re-keying a thread id on
        relabel, so a single-message thread keyed by that message id is still reachable (a2876). Add-only and
        lag/in-flight guarded in the store, so a stale render can never undo a fresh archive and the view
        never sweeps anything out."""
        desc = SOURCES.get(source)
        if (
            desc is None
            or not desc.placement.server_view_restore
            or not (threads or message_ids)
            or not (view == "inbox" or view.startswith("category/"))
        ):
            return
        restored = self._store.restore_inbox_from_view(
            account, source, threads, self._truth_floor_for(account, source), message_ids=message_ids
        )
        if restored:
            # No account identifier here: it can be an email address (PII), and the sweep's other log
            # lines already carry it for correlation by timestamp.
            log.info("inbox view: restored %d thread(s) the in:inbox search omitted", restored)

    def _api_sync_delta(self, query: dict[str, list[str]]) -> Response:
        """GET /api/sync?since=<cursor> -- the change feed the browser's IndexedDB cache consumes.

        Returns ``{cursor, reset, threads, details, tombstones}``:
          * ``cursor``   -- the cursor to send back as ``?since=`` next time. It only advances as far
                            as this response delivered, so nothing is skipped; the cache keeps polling
                            until the cursor stops moving.
          * ``reset``    -- true when the caller sent no cursor (a cold cache): the cache replaces its
                            contents, then keeps polling -- the inbox is paged in, oldest first.
          * ``threads``  -- inbox rows (the /api/threads item shape) new or changed since the cursor,
                            for the cache to upsert (at most one page per response).
          * ``details``  -- each of those threads' full detail (the /api/threads/<id> shape), so an
                            offline open is instant without a second round trip.
          * ``tombstones.threads`` -- thread ids that left the inbox since the cursor (archive, trash,
                            spam, snooze, or aged out of the window) for the cache to drop. Empty on a
                            reset (a cold cache has nothing to drop).

        This GET coexists with POST /api/sync (the phone-Refresh trigger): different method, same path.
        Scoped to the enabled accounts and floored to the sync window, exactly like the inbox views."""
        accounts = self._store.enabled_account_addresses()
        window = self._window_since()
        # The cursor is an ISO timestamp carrying a ``+00:00`` offset. A client that drops it into the
        # query string without percent-encoding the ``+`` has it decoded back as a space (form rules),
        # which would read as an EARLIER instant and re-send everything every poll. Our cursor never
        # holds a real space, so restoring ``+`` is safe and also leaves a properly-encoded one intact.
        since = _str_param(query, "since", "").replace(" ", "+")
        reset = not since
        # A reset pages the whole inbox in (upserts only; the empty cache needs no tombstones); an
        # incremental poll returns both the upserts and the tombstones since its cursor. Either way
        # the store returns one page and the cursor that only covers what this response delivered.
        threads, tombstones, cursor = self._store.sync_delta(since, accounts, window, upserts_only=reset)
        # Cache the newest page per thread, not the whole history: an offline open paints that page and
        # "Load older" fetches the rest live, so a 2,000-message DM never lands in the cache whole.
        page_size = self._thread_page_size()
        details = [
            self._thread_detail_json(d)
            for d in (self._store.get_thread(t.thread_id, limit=page_size) for t in threads)
            if d
        ]
        return _json(
            200,
            {
                "cursor": cursor,
                "reset": reset,
                "threads": self._thread_rows_json(threads),
                "details": details,
                "tombstones": {"threads": tombstones},
            },
        )

    def _ingest(self, origin: str | None, body: bytes) -> Response:
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        payload = parsed
        raw_account = payload.get("account", "")
        account = raw_account if isinstance(raw_account, str) else ""
        raw_source = payload.get("source", DEFAULT_SOURCE)
        default_source = raw_source if isinstance(raw_source, str) else DEFAULT_SOURCE
        raw_messages = payload.get("messages", [])
        if not isinstance(raw_messages, list):
            return _json(400, {"error": "messages must be a list"}, origin)
        copies = self._store.gmail_copies(account)  # Bento lists the originals already
        raw_messages = [m for m in raw_messages if not (isinstance(m, dict) and str(m.get("gmail_draft_id")) in copies)]
        # Slack's page gives a message still on its way out a made-up id; the same message comes again under its
        # real one (digits.digits), so taking both would file it twice (a2805).
        raw_messages = [m for m in raw_messages if not _unsent_slack_message(m, default_source)]
        try:
            messages = [IngestMessage.from_json(item, default_source) for item in raw_messages]
        except (TypeError, ValueError) as exc:
            return _json(400, {"error": str(exc)}, origin)
        # The Gmail view this scrape came from (hash minus the '#': "inbox", "label/Events",
        # "search/...", "sent", "all"). It decides inbox membership: a message seen in the
        # inbox view (or carrying the INBOX label) is in the inbox; one seen only in a label
        # or search view is not. An absent view leaves membership unchanged.
        view = _batch_view(payload)
        observed_at = _read_began_at(payload)
        messages = [
            replace(msg, in_inbox=_inbox_membership(msg.source, view, _raw_source_labels(raw)))
            for raw, msg in zip(raw_messages, messages, strict=False)
        ]
        # Record the account the moment it's seen, so Settings can offer it for approval. A new
        # account lands pending and stores nothing until Scott approves it. Idempotent. A source may
        # carry a friendlier display name (Slack's workspace name) used only when first created.
        account_name = _str_field(payload, "account_name")
        if account:
            self._store.upsert_account(default_source, account, account_name)
            # Learn the page this account syncs from, from the first tab that identifies as it (§3.5).
            # No-ops on a blank URL or one already set (the fixed-URL drivers, or a URL learned before).
            self._store.learn_account_url(account, _str_field(payload, "account_url"))
            # A disabled, pending or dismissed account stores nothing: detect it (so it shows in
            # Settings to be approved or re-enabled) but drop its batch. Existing mail stays. Log the
            # skip (source only, never the address) so a brand-new source whose account is still pending
            # -- which otherwise drops every batch silently -- is diagnosable from the server log.
            if not self._store.is_account_enabled(account):
                log.info("ingest skipped: %s account pending/disabled (approve it in Settings)", default_source)
                return _json(200, {"stored": 0, "threads": 0, "skipped": "account disabled"}, origin)
        # DIAGNOSTIC: log sampled settings-table row HTML to learn where the full label path lives.
        label_diag = payload.get("label_diag")
        if isinstance(label_diag, list) and label_diag:
            log.info(
                "label diag: account=%s row_count=%s rows=%s",
                account,
                payload.get("label_row_count"),
                label_diag,
            )
        self._ingest_label_catalog(
            default_source,
            payload.get("labels"),
            account,
            complete=payload.get("labels_complete") is True,
        )
        # A reason for the inbox-membership audit. Note upsert no longer SETS membership from the
        # view (it only keeps existing rows and zeroes new ones); this reason just annotates a row.
        reason = "inbox-scrape" if (view == "inbox" or view.startswith("category/")) else "label-ingest"
        # A platform phrase-search batch (view "search") carries the exact phrase it ran; record every row
        # as a hit for it so the phrase lists even when Bento holds only the preview of a deep-body match
        # (a2966). The phrase is Scott's own search text, kept off the server log like the rest of the query.
        search_query = _str_field(payload, "search_query") if view == "search" else ""
        began = datetime.now(UTC).isoformat()
        stored, threads, new_rows = self._store.upsert_messages(
            account, messages, reason=reason, search_query=search_query, observed_at=observed_at, view=view
        )
        self._wake_for_moves_back(began)
        self._store.drop_downloaded_stand_ins(threads, payload.get("undownloaded"))
        # Drop the folded view label: an older extension appends the current view's label to every
        # row, which a stale render makes wrong. Keep only the per-row chips Gmail actually drew.
        self._ingest_source_labels(
            account, raw_messages, messages, exclude_label=_folded_view_label(view), observed_at=observed_at
        )
        if payload.get("gmail_label_truth") is True and default_source == "gmail":
            self._ingest_gmail_user_labels(account, raw_messages, messages, observed_at=observed_at)
        # A drafts batch (the in:draft sweep) is the account's own mail but NOT sent mail, so it must
        # not be swept into Sent here; the Drafts label is owned by the drafts-truth pass instead.
        if stored and default_source == "gmail" and payload.get("drafts") is not True:
            self._store.label_own_mail_sent(account)
        # Ingest NEVER sets inbox membership from a view and NEVER reconciles: the URL hash leads the rendered list.
        # Membership is owned by set_inbox_truth(), fed by the confirmed in:inbox read (/api/inbox-truth). ONE
        # exception, add-only: Gmail's search index can lag its own Inbox, stranding a thread Bento archived but
        # Gmail never did (a2862). Only a row whose conversation Gmail itself labels as inbox may restore one: rows
        # left over from Sent were read under #inbox, and brought archived mail back (a2904). Matched by message id
        # too, so a re-keyed thread is still reached (a2876; see _restore_inbox_from_view).
        vouched = [
            msg
            for raw, msg in zip(raw_messages, messages, strict=True)
            if msg.source == "gmail" and raw.get("gmail_inbox") is True
        ]
        view_threads = {f"gmail:{m.source_thread_id}" for m in vouched if m.source_thread_id}
        view_mids = {derive_message_id(account, m) for m in vouched}
        self._restore_inbox_from_view(account, default_source, view, view_threads, view_mids)
        if stored:
            self._sync.note_ingest()
        # A read of this account's source finished (even storing nothing): record it for source health,
        # flagging a store when the batch landed at least one row. No-op for an unknown or blank account.
        self._store.stamp_source_read(account, stored=stored > 0)
        log.info("ingested %d message(s) across %d thread(s)", stored, len(threads))
        # ``new`` is the count of genuinely NEW messages (inserts, not re-scrape updates). The
        # extension triggers its quick freshness sweep only when new > 0, so a foreground tab
        # re-sending rows whose snippet/relative-date mutated no longer fires a sweep every few
        # seconds (the quick-sweep "burst").
        # ``files_wanted``, when there are any, names the files whose contents the extension now fetches.
        asks = {**self._store.files_wanted(messages), **self._lines_to_send_again(messages, observed_at)}
        answer = {"stored": stored, "threads": len(threads), "new": new_rows, **asks}
        return _json(200, answer, origin)

    def _lines_to_send_again(self, messages: list[IngestMessage], observed_at: str | None) -> dict[str, list[str]]:
        """``again``, when there are any: the chat list lines of this batch that Bento set aside. A tab sends a line
        again only when it changes, or after a good while, so one that confirms his read mark would be late (a2985)."""
        lines = {
            str(m.source_message_id): f"{m.source}:{m.source_thread_id}"
            for m in messages
            if m.source in LINE_SOURCES and str(m.source_message_id).startswith("L")
        }
        aside = self._store.lines_not_taken(lines.values(), observed_at) if lines else set()
        again = [line for line, thread_id in lines.items() if thread_id in aside]
        return {"again": again} if again else {}

    def _reconcile(self, origin: str | None, body: bytes) -> Response:  # noqa: ARG002 — (origin, body) is the fixed handler signature
        """Reconcile one account's inbox from a COMPLETE paged scrape: the background sweep
        pages the whole inbox back to the window, then posts every source_message_id it saw.
        Anything in that account's inbox, within the sync window, not in the set has been
        archived in Gmail -> dropped. Uses the window cutoff as the floor."""
        # DISABLED pending the #search/in:inbox truth path. The old reconcile inferred the inbox
        # from a view-based sweep whose rendered list lagged the URL hash, so it wrongly archived
        # (and, via the old upsert, re-added) hundreds of rows. Membership is now owned solely by
        # set_inbox_truth() fed by a confirmed in:inbox search page-through. Until that is wired and
        # verified against Gmail's own count, reconcile does nothing rather than risk the truth DB.
        log.info("reconcile refused: disabled pending the in:inbox search-truth path")
        return _json(200, {"archived": 0, "skipped": "reconcile disabled pending search-truth path"}, origin)

    def _inbox_truth_full_pass_guard(
        self, complete: bool, ids: list[str], account: str, origin: str | None
    ) -> Response | None:
        """Reject a FULL inbox-truth pass (the caller gates on removals) that is unsafe to apply, or None to
        proceed. A truncated or unconfirmed sweep is never half-applied, and an empty id set on a full pass
        is refused rather than risking emptying the inbox (an empty list is indistinguishable from a failed
        scrape; Prime re-pulls truth if the inbox is really empty)."""
        if not complete:
            log.info("inbox-truth rejected for %s: sweep not complete", account)
            return _json(200, {"applied": False, "skipped": "sweep incomplete"}, origin)
        if not ids:
            log.info("inbox-truth rejected for %s: empty id set", account)
            return _json(200, {"applied": False, "skipped": "empty id set"}, origin)
        return None

    def _authoritative_inbox_sweep(  # noqa: PLR0913, PLR0917 -- one walk: (account, source) key it, the rest shape it
        self,
        account: str,
        source: str,
        authoritative: list[str],
        floor: str | None,
        complete: bool,
        origin: str | None,
        observed_at: str | None = None,
    ) -> Response:
        """Placement truth from a complete-list walk, for any source that declares ``placement.authoritative_sweep``
        (a2795 A01, a2884 Messenger; a2892 generalized -- LinkedIn). Brings back any archived chat the walk shows is
        back in the source's list, then drops any in-inbox thread the walk did not see -- gone at the source.
        A ``complete`` walk reached the list's bottom, so it is authoritative over the WHOLE list and every unseen
        thread is eligible regardless of age. A partial walk instead carries a ``floor`` (its deepest drawn instant)
        that bounds the removal to what it covered, so a deep walk reaches chats deleted long ago without a
        bottom-of-list read. The store guards the removal on a per-(account, source) high-water mark (refuse a walk
        below the largest accepted minus a margin, so a shrunk/second-tab walk can't drive it) AND on unread /
        recent-row / recent-action, and logs the swept ids only (a conversation id is opaque, never message
        content)."""
        result = self._store.sweep_if_authoritative(
            account,
            source,
            {f"{source}:{c}" for c in authoritative},
            floor=floor,
            complete=complete,
            observed_at=observed_at,
        )
        back = result.get("back", 0)
        if not result.get("applied"):
            log.info(
                "%s inbox sweep %s: brought back %s, removal refused for a %d-conversation walk (high-water %s)",
                source,
                account,
                back,
                len(authoritative),
                result.get("high_water"),
            )
            return _json(200, {"applied": False, "back": back, "skipped": result.get("skipped", "")}, origin)
        raw_swept = result.get("swept")
        swept = raw_swept if isinstance(raw_swept, list) else []
        log.info(
            "%s inbox sweep %s: brought back %s, dropped %d thread(s) absent from a %d-conversation walk"
            " (floor=%s, high-water %s): %s",
            source,
            account,
            back,
            len(swept),
            len(authoritative),
            "complete" if complete else ("bottom" if floor is None else "set"),
            result.get("high_water"),
            ", ".join(swept),
        )
        return _json(200, {"applied": True, "removed": result.get("removed", 0), "back": back}, origin)

    def _messenger_requests_reconcile(
        self, account: str, raw_classes: dict[object, object], complete: bool, origin: str | None
    ) -> Response:
        """Set the message-request class of each conversation a /requests/ walk saw, and (on a complete both-tab
        walk) clear the flag on any thread no longer in Messenger's Requests (a2795 M22). Logs counts/ids only."""
        seen = {
            f"messenger:{k}": v
            for k, v in raw_classes.items()
            if isinstance(k, str) and isinstance(v, str) and v in ("request", "spam")
        }
        result = self._store.reconcile_messenger_requests(account, seen, complete)
        raw_cleared = result.get("cleared")
        cleared = raw_cleared if isinstance(raw_cleared, list) else []
        log.info(
            "messenger requests reconcile %s: set %s, cleared %d (complete=%s): %s",
            account,
            result.get("set"),
            len(cleared),
            complete,
            ", ".join(cleared),
        )
        return _json(200, {"applied": True, "set": result.get("set", 0), "cleared": len(cleared)}, origin)

    def _linkedin_places(self, account: str, raw_places: object, observed_at: str | None) -> None:
        """Follow the conversations a LinkedIn tab says were archived, or moved back to the inbox, on LinkedIn."""
        if not isinstance(raw_places, dict):
            return
        places = {f"linkedin:{cid}": place for cid, place in raw_places.items() if place in ("inbox", "away")}
        back, out = self._store.set_linkedin_places(account, places, observed_at=observed_at)
        if back or out:
            log.info("linkedin places %s: %d back in the inbox, %d put away", account, back, out)

    def _wake_for_moves_back(self, began: str) -> None:
        """Have the extension act at once on a move back to the inbox that a read begun at ``began`` queued: until
        then the source may hold the new message in its archive, and the next look at the queue is minutes away."""
        if self._store.moves_back_since(began):
            self._sync.poke_in(0.0)

    def _inbox_truth(self, origin: str | None, body: bytes) -> Response:  # noqa: C901, PLR0911 -- one endpoint fans out to several authoritative shapes (Gmail/Slack id truth, messenger inbox sweep, messenger requests reconcile), each an early return
        """Authoritative inbox membership from a COMPLETE #search/in:inbox page-through. The sweep
        confirms the rendered search really is in:inbox, pages to the window edge, and posts every
        source_message_id it saw -- that set IS the inbox across every category. The server sets
        exactly those rows (within the window) to in_inbox=1 and every other in-window row to 0.
        ``complete`` must be true: a truncated or unconfirmed sweep is rejected, never half-applied,
        so the truth DB is only ever rewritten from a clean full read."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_account = parsed.get("account")
        account = raw_account if isinstance(raw_account, str) else ""
        # source keys the truth to the right id namespace (gmail:/slack:); Slack's backfill posts
        # source="slack", the Gmail sweep omits it and defaults to gmail. Only known sources are honoured.
        raw_source = parsed.get("source")
        source = raw_source if isinstance(raw_source, str) and raw_source in SOURCES else "gmail"
        placement = SOURCES[source].placement
        raw_ids = parsed.get("ids")
        ids = [i for i in raw_ids if isinstance(i, str)] if isinstance(raw_ids, list) else []
        complete = parsed.get("complete") is True
        # removals:false marks the QUICK, add-only first-page pass for freshness between full passes.
        # It only adds new inbox rows (never archives), so it needs neither a complete page-through nor
        # the empty-set guard -- an empty quick pass is simply "no new mail".
        removals = parsed.get("removals") is not False
        # folder_view marks a read of Gmail's OWN Inbox-folder (fd) listing -- the request the Inbox page
        # makes -- which corrects the in:inbox SEARCH index's blind spot (a2862). Until a live QA pass
        # proves that capture complete, it may only ADD threads, never remove: force add-only here (the
        # server's own gate, so a stale or future extension cannot bypass it) unless the operator has
        # explicitly trusted folder-view removals in settings. Default is add-only.
        folder_view = parsed.get("folder_view") is True
        if folder_view and not self._store.get_settings().get("gmail_folder_view_removals", False):
            removals = False
        if not account:
            return _json(400, {"error": "account is required"}, origin)
        observed_at = _read_began_at(parsed)
        # A chat app draws its search results, archive and requests in the same column as its inbox. Only the inbox
        # says what is in the inbox (a2985); the requests pages say who is in them, below.
        view = _batch_view(parsed)
        if view not in _INBOX_VIEWS and not (view == "requests" and "request_classes" in parsed):
            log.info("inbox-truth rejected (%s): read from the %s view", source, view[:20])
            return _json(200, {"applied": False, "skipped": "not an inbox view"}, origin)
        # Messenger A01: a COMPLETE Chats-list walk posts its whole conversation-id set so the server can
        # drop inbox threads Messenger no longer lists (archived / message-requests). ids carries nothing on
        # this post, so handle it before the id-based Gmail/Slack path below.
        raw_auth = parsed.get("authoritative_threads")
        authoritative = [t for t in raw_auth if isinstance(t, str)] if isinstance(raw_auth, list) else None
        if authoritative and placement.authoritative_sweep:
            # The walk's deepest drawn instant (epoch seconds -> ISO), bounding the removal to what it covered;
            # None when the walk sent none (a bottom-of-list read, or an older client), which removes every
            # unseen thread under the store's conservative two-walk gate instead (a2884).
            walk_floor = _messages_removal_floor(parsed.get("floor"))
            return self._authoritative_inbox_sweep(
                account, source, authoritative, walk_floor, complete, origin, observed_at
            )
        # Messenger M22: a /requests/ walk posts the class of each conversation it saw ({cid: 'request'|'spam'}).
        # The server sets those classes and, on a COMPLETE both-tab walk, clears the flag on any thread no longer
        # in Messenger's Requests, so a stale request/spam flag can't strand a conversation in that view.
        raw_rc = parsed.get("request_classes")
        if isinstance(raw_rc, dict) and placement.message_requests:
            return self._messenger_requests_reconcile(account, raw_rc, complete, origin)
        if removals:
            guard = self._inbox_truth_full_pass_guard(complete, ids, account, origin)
            if guard is not None:
                return guard
        # The sweep is a read that finished for this account -- even a quick, add-only pass that saw
        # nothing new (spec §4.1: last_read is stamped for any finished read). Record it for source
        # health before the no-ids early return below; it never stores message rows, so stored is False.
        self._store.stamp_source_read(account, stored=False)
        if placement.per_thread_places:
            self._linkedin_places(account, parsed.get("places"), observed_at)
        if not ids:
            return _json(200, {"applied": True, "added": 0, "removed": 0, "quick": True}, origin)
        seen = {f"{source}:{i}" for i in ids}
        # A DOM-scraped chat source (Messages, Messenger or LinkedIn) has no server-side in:inbox search: the
        # extension proves membership only for the recency-ordered, fully-drawn TOP of the conversation
        # list and sends a removal floor, so only conversations newer than it are swept and older,
        # possibly virtualised ones are left alone.
        removals, floor = _resolve_chat_removal_floor(parsed, source, removals, self._truth_floor_for(account, source))
        # Gmail's own Inbox-FOLDER (fd) listing is the authoritative label index, so a thread it lists is in
        # the inbox however old it is: let a folder-view ADD ignore the age floor (removal stays floored). A
        # rendered #inbox/#category view keeps the floor -- a stale render must not drag old mail in (a2876).
        began = datetime.now(UTC).isoformat()
        added, removed = self._store.set_inbox_truth(
            account,
            source,
            seen,
            floor=floor,
            remove=removals,
            unfloored_adds=folder_view,
            observed_at=observed_at,
        )
        self._wake_for_moves_back(began)
        log.info(
            "inbox-truth %s (%s): +%d into inbox, -%d out, from a %d-id %s sweep",
            account,
            source,
            added,
            removed,
            len(ids),
            "full" if removals else "quick",
        )
        return _json(200, {"applied": True, "added": added, "removed": removed}, origin)

    def _slack_unread(self, origin: str | None, body: bytes) -> Response:
        """Slack read-state from the extension's own sidebar scrape -- the only source that knows it, as
        the read-only web API does not expose per-conversation unread on Enterprise Grid. Body:
        {rows: [{cid, unread}], complete}. Only a COMPLETE read (the sidebar was actually found) is
        applied, so a scrape that could not read the sidebar never clears the dots. Each listed
        conversation's thread is lit or cleared; conversations the scrape did not list are left as-is."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        if parsed.get("complete") is not True:
            return _json(200, {"applied": False, "skipped": "sidebar read incomplete"}, origin)
        raw_rows = parsed.get("rows")
        rows: list[tuple[str, bool]] = []
        if isinstance(raw_rows, list):
            for r in raw_rows:
                cid = r.get("cid") if isinstance(r, dict) else None
                if isinstance(cid, str) and cid:
                    rows.append((cid, r.get("unread") is True))
        if not rows:
            return _json(200, {"applied": True, "lit": 0, "cleared": 0}, origin)
        lit, cleared = self._store.set_slack_unread(rows, observed_at=_read_began_at(parsed))
        log.info("slack-unread: %d lit, %d cleared from a %d-conversation sidebar read", lit, cleared, len(rows))
        return _json(200, {"applied": True, "lit": lit, "cleared": cleared}, origin)

    def _category_truth(self, origin: str | None, body: bytes) -> Response:
        """Authoritative membership of ONE inbox category from a COMPLETE #search/category:X in:inbox
        page-through, confirmed by the search box. The seen ids ARE that category's inbox mail: link
        exactly those inbox rows (in window) to the category label and unlink the rest. An EMPTY set
        is legitimate here (an empty category) as long as complete is true, so it is applied; an
        incomplete sweep is rejected rather than half-applied. Primary is swept and stored like any
        other category now (a message carries its personal marker alongside others), not derived."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_account = parsed.get("account")
        account = raw_account if isinstance(raw_account, str) else ""
        raw_category = parsed.get("category")
        category = raw_category if isinstance(raw_category, str) else ""
        raw_ids = parsed.get("ids")
        ids = [i for i in raw_ids if isinstance(i, str)] if isinstance(raw_ids, list) else []
        complete = parsed.get("complete") is True
        label_path = CATEGORY_LABEL_PATHS.get(category.lower())
        if not account or not label_path:
            return _json(400, {"error": "account and a known category are required"}, origin)
        if not complete:
            reason = parsed.get("reason")
            log.info(
                "category-truth rejected for %s/%s: sweep not complete (%d ids, reason=%s)",
                account,
                category,
                len(ids),
                reason if isinstance(reason, str) and reason else "?",
            )
            return _json(200, {"applied": False, "skipped": "sweep incomplete"}, origin)
        seen = {f"gmail:{i}" for i in ids}
        added, removed = self._store.set_category_truth(
            account, "gmail", label_path, seen, floor=self._truth_floor_for(account, "gmail")
        )
        log.info(
            "category-truth %s/%s: +%d, -%d, from a %d-id sweep",
            account,
            category,
            added,
            removed,
            len(ids),
        )
        return _json(200, {"applied": True, "added": added, "removed": removed}, origin)

    def _label_truth(self, origin: str | None, body: bytes) -> Response:
        """Authoritative membership of ONE user label from a COMPLETE #search/label:"X" page-through,
        the search box confirmed. The seen ids ARE that label's mail: link exactly those rows (in
        window) to the label and unlink the rest. Only gmail-sourced, non-reserved labels are owned
        (set_label_truth guards this), so folder/category and manual Bento labels are never disturbed.
        An EMPTY set is accepted when complete (a label with no mail in the window); an incomplete
        sweep is rejected rather than half-applied."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_account = parsed.get("account")
        account = raw_account if isinstance(raw_account, str) else ""
        raw_path = parsed.get("label")
        label_path = raw_path if isinstance(raw_path, str) else ""
        raw_ids = parsed.get("ids")
        ids = [i for i in raw_ids if isinstance(i, str)] if isinstance(raw_ids, list) else []
        complete = parsed.get("complete") is True
        if not account or not label_path:
            return _json(400, {"error": "account and label are required"}, origin)
        if not complete:
            reason = parsed.get("reason")
            log.info(
                "label-truth rejected for %s/%s: sweep not complete (%d ids, reason=%s)",
                account,
                label_path,
                len(ids),
                reason if isinstance(reason, str) and reason else "?",
            )
            return _json(200, {"applied": False, "skipped": "sweep incomplete"}, origin)
        seen = {f"gmail:{i}" for i in ids}
        added, removed = self._store.set_label_truth(
            account,
            "gmail",
            label_path,
            seen,
            floor=self._truth_floor_for(account, "gmail"),
            observed_at=_read_began_at(parsed),
        )
        log.info(
            "label-truth %s/%s: +%d, -%d, from a %d-id sweep",
            account,
            label_path,
            added,
            removed,
            len(ids),
        )
        return _json(200, {"applied": True, "added": added, "removed": removed}, origin)

    def _drafts_truth(self, origin: str | None, body: bytes) -> Response:
        """Authoritative membership of the Drafts folder from a COMPLETE #search/in:draft page-through.
        The seen ids ARE that account's current Gmail drafts: link exactly those rows (in window) to
        the reserved Drafts label and unlink the rest, so a draft sent or discarded in Gmail leaves
        the folder. An EMPTY set is accepted when complete (no drafts left); an incomplete sweep is
        rejected rather than half-applied, so a truncated read can never empty the folder."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_account = parsed.get("account")
        account = raw_account if isinstance(raw_account, str) else ""
        raw_ids = parsed.get("ids")
        ids = [i for i in raw_ids if isinstance(i, str)] if isinstance(raw_ids, list) else []
        complete = parsed.get("complete") is True
        if not account:
            return _json(400, {"error": "account is required"}, origin)
        if not complete:
            reason = parsed.get("reason")
            log.info(
                "drafts-truth rejected for %s: sweep not complete (%d ids, reason=%s)",
                account,
                len(ids),
                reason if isinstance(reason, str) and reason else "?",
            )
            return _json(200, {"applied": False, "skipped": "sweep incomplete"}, origin)
        seen = {f"gmail:{i}" for i in ids}
        floor = self._truth_floor_for(account, "gmail")
        added, removed = self._store.set_drafts_truth(account, "gmail", seen, floor=floor)
        log.info("drafts-truth %s: +%d, -%d, from a %d-id sweep", account, added, removed, len(ids))
        return _json(200, {"applied": True, "added": added, "removed": removed}, origin)

    def _gmail_folders(self, origin: str | None, body: bytes) -> Response:
        """Which of Spam, Trash and Sent Gmail has each message in, from a full read:
        {account, folders: {message hex: [folder, ...]}, reminders: [message hex, ...]}, where reminders
        are the ones Gmail labels as snooze reminders, which are not mail and are taken out. Replies
        {changed, check, reminders, ghosts}: check lists messages whose folder is in doubt and wasn't covered,
        reminders ones that look like a reminder, and ghosts his own that may be a draft Gmail no longer has,
        for the extension to look up. It posts those back too: gone for the ones Gmail no longer has, which are
        removed, and here for the ones it does."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        account = parsed.get("account")
        raw_folders = parsed.get("folders")
        if not isinstance(account, str) or not account or not isinstance(raw_folders, dict):
            return _json(400, {"error": "account and folders are required"}, origin)
        folders = {hex_id: names for hex_id, names in raw_folders.items() if isinstance(names, list)}
        floor = self._window_since_for(account)
        changed, check = self._store.set_gmail_folders(
            account, folders, floor=floor, observed_at=_read_began_at(parsed)
        )
        here = [hex_id for hex_id, names in folders.items() if "Sent" in names] + _strings(parsed.get("here"))
        self._store.note_gmail_shown(here)
        log.info("gmail folders: %d change(s) from %d message(s), %d to check", changed, len(folders), len(check))
        removed = self._store.remove_gmail_reminders(account, _strings(parsed.get("reminders")))
        candidates = self._store.gmail_reminder_candidates(account)
        if removed or candidates:
            log.info("gmail reminders: removed %d, %d more to confirm", removed, len(candidates))
        removed = self._store.remove_gmail_ghosts(account, _strings(parsed.get("gone")), floor=floor)
        ghosts = self._store.gmail_ghost_candidates(account, floor=floor)
        if removed or ghosts:
            log.info("gmail former drafts: removed %d, %d more to confirm", removed, len(ghosts))
        reply = {"changed": changed, "check": check, "reminders": candidates, "ghosts": ghosts}
        return _json(200, reply, origin)

    def _diag(self, origin: str | None, body: bytes) -> Response:
        """Accept a small privacy-safe diagnostics report from the extension (no message
        content), log a one-line summary of whatever keys it carried, and acknowledge. Nothing
        is stored: the point is to see, in the server log, why a page scraped the way it did."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        summary = " ".join(f"{key}={_diag_shape(parsed[key])}" for key in sorted(parsed))
        log.info("diag report: %s", summary)
        return _json(200, {"ok": True}, origin)

    def _ingest_label_catalog(self, source: str, catalog: object, account: str = "", *, complete: bool = False) -> None:
        """Resolve an optional label catalog carried by an ingest payload. Each entry maps a
        source label to a Bento label; a malformed entry is skipped, never raised.

        When ``complete`` is set the catalog is the account's FULL label list (from the dedicated
        settings/labels scrape): reconcile to it, so renamed/deleted Gmail labels are dropped. A
        partial catalog (the handful of labels a sweep tab happened to render) is additive only --
        it must never delete, so ``complete`` is false for it and it just find-or-creates."""
        if not isinstance(catalog, list):
            return
        specs = [spec for spec in (SourceLabel.from_json(entry, source) for entry in catalog) if spec is not None]
        if complete and account:
            # Diagnostic (full label sync bring-up): log what the extension's complete catalog carries,
            # so a missing branch of the tree (e.g. the Team labels) is visible server-side without
            # needing to see the browser. Sample a few paths and count any that look like Team labels.
            paths = sorted(s.path for s in specs)
            teams = [p for p in paths if "team" in p.lower()]
            log.info(
                "label catalog complete: account=%s count=%d team=%d sample=%s teams=%s",
                account,
                len(paths),
                len(teams),
                paths[:3] + paths[-3:],
                teams[:5],
            )
            self._store.reconcile_label_catalog(source, account, specs)
            return
        for spec in specs:
            self._store.find_or_create_source_label(spec, account)

    def _ingest_source_labels(
        self,
        account: str,
        raw_messages: list[object],
        messages: list[IngestMessage],
        exclude_label: str = "",
        observed_at: str | None = None,
    ) -> None:
        """Apply each message's optional ``source_labels`` list after it is upserted, so the
        message carries exactly the Bento labels its source labels resolve to. ``exclude_label`` is
        the view's folded label (if any): it is dropped, because an older extension folds the
        current view's label onto every row it scraped, and a stale render makes that wrong (see
        _folded_view_label). Only the chips Gmail actually drew on each row survive."""
        for raw_item, message in zip(raw_messages, messages, strict=False):
            if not isinstance(raw_item, dict):
                continue
            raw_labels = raw_item.get("source_labels")
            if not isinstance(raw_labels, list):
                continue
            source_label_ids = [
                item for item in raw_labels if isinstance(item, str) and (not exclude_label or item != exclude_label)
            ]
            self._store.sync_message_source_labels(
                derive_message_id(account, message), message.source, source_label_ids, observed_at=observed_at
            )

    def _ingest_gmail_user_labels(
        self,
        account: str,
        raw_messages: list[object],
        messages: list[IngestMessage],
        observed_at: str | None = None,
    ) -> None:
        """Apply the Gmail user-label ids ('^x_N') a full inbox read carried on each row
        (``gmail_user_label_ids``), so a label Scott adds or removes in Gmail shows in Bento. A row
        without the field is left alone."""
        labels_by_message = {
            derive_message_id(account, message): [i for i in raw["gmail_user_label_ids"] if isinstance(i, str)]
            for raw, message in zip(raw_messages, messages, strict=False)
            if isinstance(raw, dict) and isinstance(raw.get("gmail_user_label_ids"), list)
        }
        changed = self._store.apply_gmail_user_labels(account, labels_by_message, observed_at=observed_at)
        if changed:
            log.info("gmail labels: %d label change(s) from Gmail on %s", changed, account)

    def _gmail_labels_to_learn(self, query: dict[str, list[str]]) -> Response:
        """The few labels of one account whose Gmail id the extension should learn by search on this
        full read (at most GMAIL_LABEL_LEARN_MAX), with the ids already known."""
        account = _str_param(query, "account", "")
        if not account:
            return _json(400, {"error": "account is required"})
        return _json(200, self._store.gmail_labels_to_learn(account))

    def _gmail_label_ids(self, origin: str | None, body: bytes) -> Response:
        """The extension reports Gmail label ids it learned for one account: {account, label_ids}, where
        label_ids is {label path: '^x_N'}. Replies {recorded, offered}: offered is how many ids came in,
        recorded how many matched one of the account's Gmail labels and were stored, so recorded is the
        lower number whenever Gmail has a label Bento doesn't."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        account = parsed.get("account")
        label_ids = parsed.get("label_ids")
        if not isinstance(account, str) or not account or not isinstance(label_ids, dict):
            return _json(400, {"error": "account and label_ids are required"}, origin)
        accepted = self._store.record_account_gmail_label_ids(account, label_ids)
        return _json(200, {"recorded": accepted, "offered": len(label_ids)}, origin)

    def _sync_request(self, origin: str | None) -> Response:
        """A phone Refresh: wake the extension and wait briefly for it to finish a scrape."""
        result = self._sync.request_sync()
        return _json(
            200,
            {
                "connected": result.connected,
                "synced": result.synced,
                "responded": result.responded,
                "last_sync": self._last_sync(result.last_sync),
            },
            origin,
        )

    def _sync_handled(self, origin: str | None) -> Response:
        """The extension acks a refresh-triggered scrape (even with nothing new), releasing a
        waiting Refresh so it reads up-to-date rather than "didn't respond"."""
        self._sync.note_sync_handled()
        return _json(200, {"ok": True}, origin)
