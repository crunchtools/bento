# SPDX-License-Identifier: AGPL-3.0-or-later
"""ActionsMixin: the action queue and the Gmail label mirror."""

from __future__ import annotations

import json
import re
import sqlite3
from collections.abc import Iterable
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, NamedTuple

from bento.emoji import apply_own_reaction, is_single_emoji, own_reactions_replaced
from bento.models import (
    GMAIL_REACTION_MAYBE_SENT,
    GMAIL_REACTION_SENT,
    LINKEDIN_REACTIONS,
    MESSAGES_REACTIONS,
    MESSENGER_REACTIONS,
    SLACK_REACTIONS,
)
from bento.sources import KNOWN_SOURCES, SOURCES

from ._constants import (
    _GMAIL_USER_LABEL_ID,
    ACTION_LABEL_PATHS,
    ACTION_MAX_ATTEMPTS,
    ACTION_MAX_RETRIES,
    ACTION_PICKUP,
    ACTION_REPORT_TIMEOUT,
    ACTION_RETRY_WINDOW,
    ACTION_UNDO_WINDOW,
    GMAIL_LABEL_LEARN_MAX,
    RESERVED_LABEL_PATHS,
    recent_ts,
)
from ._rows import _CHAT_SOURCES, _action_retry_backoff, failure_counts, slack_conv_from_permalink
from .gmail_drafts import new_gmail_id
from .intents import LABELLING, MARKING, PLACING, read_began, site_can_confirm

#: The error of a try the extension never reported on, and of a Messages mirror probe that clicked nothing.
_NO_REPORT = "no report from the extension"
_DRY_RUN = "dry run: nothing was clicked"

if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object


class Press(NamedTuple):
    """How an action was asked for."""

    #: How long Undo is on offer. Until then the extension doesn't get the action.
    hold: timedelta = timedelta(0)
    #: The page's own name for this press. The same one again changes nothing.
    key: str = ""


def _action_summary(row: sqlite3.Row) -> dict[str, Any]:
    """What the HTTP layer needs to know of an action. ``due`` is when it may go out, '' for at once."""
    return {
        "id": int(row["id"]),
        "action": str(row["action"]),
        "thread_id": str(row["thread_id"]),
        "account": str(row["account"]),
        "gmail_thread_ids": json.loads(row["gmail_thread_ids"] or "[]"),
        "state": str(row["state"]),
        "due": str(row["retry_after"]),
    }


class ActionsMixin(_Base):
    """The action queue and Gmail label mirror: queue, perform, roll back, drafts-truth, label learning."""

    # --- Actions: archive/delete/read/unread/star, with memory and rollback -----------
    # An action is applied to Bento's own store at once (optimistic), logged, and queued for
    # the extension to mirror in Gmail. If Gmail refuses, complete_action rolls Bento back
    # from the undo snapshot. Delete means Gmail Trash, never an outright delete.

    _ACTIONS: tuple[str, ...] = (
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

    #: The Messages actions Bento can mirror back into the web client's own controls (step 3). Archive,
    #: read/unread, and trash -- a Bento TRASH mirrors as an ARCHIVE in Messages (Prime's decision), never
    #: a delete (a text is never deleted from Messages) and never star (none). The extension maps a queued
    #: 'trash' to the web client's Archive control (bentoMsgActionKind).
    _MESSAGES_MIRROR_ACTIONS: tuple[str, ...] = ("archive", "unarchive", "read", "unread", "trash")

    #: The Messenger actions Bento can mirror into the Messenger web client via the conversation's own row
    #: menu ("Archive chat", "Mark as read" or "Mark as unread", "Delete chat"). No trash/star -- Messenger
    #: has neither. "delete" is the
    #: irreversible "Delete chat" and rides dry-run until Scott confirms it live, behind a Bento confirm.
    #: "spam" rides here too: on Messenger a spam report is driven via the row menu (and only on an e2ee
    #: chat -- perform_action refuses a non-e2ee Messenger one), likewise dry-run until confirmed live.
    _MESSENGER_MIRROR_ACTIONS: tuple[str, ...] = (
        "archive",
        "unarchive",
        "read",
        "unread",
        "mute",
        "unmute",
        "delete",
        "spam",
    )

    #: The LinkedIn actions Bento mirrors into the LinkedIn web client via the conversation's own row menu
    #: (Archive/Unarchive, Mute/Unmute, "Delete chat"). No mirror toggle and no dry-run (unlike Messenger):
    #: Bento is replacing the LinkedIn app, so these go out live the moment they are queued. read/unread are
    #: NOT here -- they ride Slack's "only when something changed, only the latest" rule below. "Delete chat"
    #: is irreversible on LinkedIn, so perform_action refuses it unless the web toolbar's confirm is cleared.
    _LINKEDIN_MIRROR_ACTIONS: tuple[str, ...] = (
        "archive",
        "unarchive",
        "mute",
        "unmute",
        "delete",
    )

    #: The Slack actions Bento mirrors to the source, via the web client's own API through the open tab: archive
    #: calls conversations.close and unarchive conversations.open, for a DM or group DM only. A CHANNEL is never
    #: closed -- in a channel /close means /leave -- so its archive stays Bento-local and is not listed here.
    #: read/unread are NOT here: they ride the "only when something changed, only the latest" rule in perform_action.
    _SLACK_MIRROR_ACTIONS: tuple[str, ...] = ("archive", "unarchive")

    #: Actions that undo each other at the source, where only the newest on a chat may go out: a retried older one
    #: would land after it and leave the chat the wrong way round (a2819). Slack's read marks and Messenger's and
    #: LinkedIn's follow the same idea in perform_action.
    _OPPOSITES: tuple[tuple[str, tuple[str, ...]], ...] = (
        ("messages:", ("archive", "trash", "unarchive")),
        ("messages:", ("read", "unread")),
        ("messenger:", ("archive", "unarchive")),
        ("linkedin:", ("archive", "unarchive")),
        ("slack:", ("archive", "unarchive")),
    )

    #: The actions that decide the same thing about a conversation, whatever its source.
    _MATTERS: tuple[tuple[str, ...], ...] = (
        PLACING,
        MARKING,
        ("star", "unstar"),
        ("mute", "unmute"),
    )

    def _same_matter_locked(self, action: str, thread_id: str, after: int = 0) -> list[sqlite3.Row]:
        """The actions on the chat that settle the same thing as ``action`` and still count (waiting, on their way or
        done), oldest first; only those later than the id ``after``. The caller holds the lock."""
        verbs = next(
            (verbs for prefix, verbs in self._OPPOSITES if thread_id.startswith(prefix) and action in verbs), ()
        )
        rows = self._conn.execute(
            "SELECT id, action, undo, state, result, retry_after, prior FROM actions WHERE thread_id = ? AND id > ?"
            " AND state IN ('queued', 'sent', 'done') AND result != 'superseded' ORDER BY id ASC",
            (thread_id, after),
        ).fetchall()
        return [row for row in rows if str(row["action"]) in verbs]

    def _supersede_locked(self, action_id: int, now: str) -> None:
        """Drop an action a newer one replaced. It ends as done, so Scott is never shown a failure."""
        self._conn.execute(
            "UPDATE actions SET state = 'done', result = 'superseded', retry_after = '', updated_at = ? WHERE id = ?",
            (now, action_id),
        )

    @staticmethod
    def _as_it_waits(row: sqlite3.Row) -> dict[str, Any]:
        """A waiting action as Undo puts it back, should the one about to replace it be undone."""
        return {key: row[key] for key in ("id", "state", "result", "retry_after")}

    def _drop_opposites_locked(
        self, action: str, thread_id: str, undo: dict[str, Any], now: str
    ) -> list[dict[str, Any]]:
        """Drop the opposite actions on the chat that are still waiting to go out, now that ``action`` is to go
        instead, and a Google Messages read mark the same as this one: both showed as waiting (a3023). The other chat
        sources drop theirs in ``_drop_read_marks_locked``. ``undo`` takes over the oldest one's snapshot: the site
        never saw any of them, so should the new action fail, that is the state to go back to. Returns those dropped
        (see ``_as_it_waits``). The caller holds the lock."""
        dropped = []
        repeats = action in ("read", "unread") and thread_id.startswith("messages:")
        for row in reversed(self._same_matter_locked(action, thread_id)):
            if str(row["state"]) == "queued" and (repeats or str(row["action"]) != action):
                undo.update(json.loads(row["undo"] or "{}"))
                dropped.append(self._as_it_waits(row))
                self._supersede_locked(int(row["id"]), now)
        return dropped

    def _cancel_overtaken_archives_locked(self, threads: Iterable[str], now: str) -> None:
        """Cancel the archive of each of these conversations that hasn't landed, now that a newer message has come
        in: sent on, it would put that message away at the source while Bento shows it in the inbox (a2987). One
        still waiting is dropped. One the extension has been handed may yet land, so a move to the inbox goes after
        it, which changes nothing at the source if the conversation is there already. That move has nothing to go
        back to: refused, the new message stays in sight. A delete Google Messages gets as an archive counts as one.
        The caller holds the lock, and has named what the change is for."""
        for thread_id in threads:
            verbs = next(
                (v for prefix, v in self._OPPOSITES if thread_id.startswith(prefix) and "unarchive" in v), ("archive",)
            )
            waiting = self._conn.execute(
                "SELECT id, action, state, account, gmail_thread_ids, undo FROM actions WHERE thread_id = ?"
                " AND state IN ('queued', 'sent') AND action IN (SELECT value FROM json_each(?)) ORDER BY id DESC",
                (thread_id, json.dumps(verbs)),
            ).fetchall()
            if not waiting or str(waiting[0]["action"]) == "unarchive":
                continue
            archives = [row for row in waiting if str(row["action"]) != "unarchive"]
            for row in archives:
                undo = json.loads(row["undo"] or "{}")
                # Only what was in the inbox goes back: what came in since must not be taken out.
                undo["in_inbox"] = {mid: 1 for mid, was in (undo.get("in_inbox") or {}).items() if was}
                self._rollback_locked(undo)
                self._supersede_locked(int(row["id"]), now)
            if any(str(row["state"]) == "sent" for row in archives):
                self._conn.execute(
                    "INSERT INTO actions (actor, action, thread_id, account, gmail_thread_ids,"
                    " undo, state, created_at, updated_at) VALUES ('new message', 'unarchive', ?, ?, ?, '{}',"
                    " 'queued', ?, ?)",
                    (thread_id, archives[0]["account"], archives[0]["gmail_thread_ids"], now, now),
                )

    def _chats_back_before_archive_locked(self) -> list[str]:
        """The chats whose archive hasn't landed and that a newer message has put back in the inbox: an archive takes
        every message of the chat out, so one that is in came since. His own reply is no news, and replying and
        archiving go together, but a note to himself is. Not Gmail (see ``_mail_since_archive_locked``). The caller
        holds the lock."""
        rows = self._conn.execute(
            "SELECT DISTINCT thread_id FROM actions WHERE state IN ('queued', 'sent')"
            " AND action IN ('archive', 'trash') AND thread_id NOT LIKE 'gmail:%' AND thread_id IN"
            " (SELECT thread_id FROM messages WHERE thread_id = actions.thread_id AND in_inbox = 1"
            " AND (from_address <> 'self' OR LOWER(TRIM(to_line)) = 'me'))"
        )
        return [str(row["thread_id"]) for row in rows]

    def _drop_read_marks_locked(self, thread_id: str, now: str) -> list[dict[str, Any]]:
        """Drop the chat's read marks still waiting to go out: only the latest does. Returns them (see
        ``_as_it_waits``). The caller holds the lock."""
        waiting = self._conn.execute(
            "SELECT id, state, result, retry_after FROM actions WHERE thread_id = ?"
            " AND action IN ('read', 'unread') AND state = 'queued'",
            (thread_id,),
        ).fetchall()
        self._conn.executemany(
            "UPDATE actions SET state = 'local', updated_at = ? WHERE id = ?", [(now, int(r["id"])) for r in waiting]
        )
        return [self._as_it_waits(row) for row in waiting]

    def _pressed_before_locked(self, key: str, thread_id: str) -> dict[str, Any] | None:
        """The action an earlier POST of the same press made on this thread, None on the first. The caller holds the
        lock."""
        row = self._conn.execute(
            "SELECT * FROM actions WHERE thread_id = ? AND client_key = ? AND client_key != ''", (thread_id, key)
        ).fetchone()
        return None if row is None else _action_summary(row)

    def _join_twin_locked(
        self, twin: sqlite3.Row, undo: dict[str, Any], replaced: list[dict[str, Any]], now: str
    ) -> str:
        """A held action whose twin (the same one on the same chat) hasn't finished. The site must see one of them,
        and Undo must take back this press alone, so a twin the site can't have acted on gives way, to be put back by
        Undo, and any other stays while this press remains a change in Bento only. Returns this action's state. The
        caller holds the lock."""
        was = json.loads(twin["undo"] or "{}")
        # A confirmed delete or spam report after an unconfirmed one: that was a dry run, so it clicked nothing.
        arming = bool(undo.get("armed_live")) and not was.get("armed_live")
        if str(twin["state"]) == "queued" and (arming or not int(twin["turn"])):
            undo.update(was)
            replaced.append(self._as_it_waits(twin))
            self._supersede_locked(int(twin["id"]), now)
            return "queued"
        return "queued" if arming else "local"

    def _due_locked(self, thread_id: str, state: str, hold: timedelta, now: str) -> str:
        """When a new action on the thread may go out, '' for at once: when its own hold ends, and never before an
        older one still held, or that one would land last and win. The caller holds the lock."""
        own = (datetime.fromisoformat(now) + hold).isoformat() if hold else ""
        if state != "queued":
            return own
        older = self._conn.execute(
            "SELECT MAX(retry_after) FROM actions WHERE thread_id = ? AND state = 'queued' AND turn = 0"
            " AND retry_after > ?",
            (thread_id, now),
        ).fetchone()[0]
        return max(own, str(older or ""))

    def _gave_way_locked(self, action_id: int, row: sqlite3.Row, now: str) -> dict[str, Any] | None:
        """Drop an action that came back without landing when a newer one on its chat has replaced it, rather than try
        it again or roll Bento back over the newer one. Its summary, or None when nothing newer counts. The caller
        holds the lock and commits."""
        action, thread_id = str(row["action"]), str(row["thread_id"])
        was = json.loads(row["undo"] or "{}")
        if action == "react" and thread_id.startswith(("messenger:", "slack:", "linkedin:", "gmail:")):
            # A newer reaction on the message replaces this one, whatever its emoji: the older one tried again after
            # it would undo it (a2899, a2915), or in Gmail stay beside it for good (a2902). Elsewhere each emoji is
            # a reaction of its own.
            newer = self._conn.execute(
                "SELECT id, state, undo, prior FROM actions WHERE thread_id = ? AND id > ? AND action = 'react'"
                " AND state IN ('queued', 'sent', 'done') AND result != 'superseded'"
                " AND json_extract(undo, '$.react.source_message_id') = ? ORDER BY id ASC",
                (thread_id, action_id, was["react"]["source_message_id"]),
            ).fetchall()
            del was["react"]  # the newer one keeps its own emoji, and takes over only what to go back to
        else:
            newer = self._same_matter_locked(action, thread_id, after=action_id)
        if not newer:
            return None
        if str(newer[0]["state"]) != "done":
            undo = {**json.loads(newer[0]["undo"] or "{}"), **was}
            prior = str(newer[0]["prior"])
            if prior:  # should the newer one be undone, this one is tried again
                held = json.loads(prior)
                held["replaced"].append({"id": action_id, "state": "queued", "result": "", "retry_after": ""})
                prior = json.dumps(held)
            self._conn.execute(
                "UPDATE actions SET undo = ?, prior = ? WHERE id = ?", (json.dumps(undo), prior, int(newer[0]["id"]))
            )
        self._supersede_locked(action_id, now)
        return {"id": action_id, "state": "done", "action": action, "thread_id": thread_id}

    def perform_action(  # noqa: C901, PLR0912, PLR0915, PLR0911 -- perform_action dispatches over the action verbs (archive/unarchive/trash/read/star/...) plus per-source refusal and dup-collapse guards
        self,
        action: str,
        thread_id: str,
        actor: str = "web",
        confirm_live: bool = False,
        press: Press = Press(),  # noqa: B008 -- immutable
    ) -> dict[str, Any] | None:
        """Apply one action to a thread in Bento at once, log it with an undo snapshot, and
        return a summary for the HTTP layer to queue for the extension. Returns None if the
        action is unknown or the thread has no messages. ``trash`` adds the reserved Trash
        label and drops the thread from the inbox; it never deletes a message. Archiving or moving a
        trashed chat to the inbox takes it out of Trash (see ``_refile_trash_locked``).

        ``confirm_live`` ARMS one irreversible Messenger mirror -- "Delete chat" or "Report
        spam" -- to run live for this one action even while the global messenger_mirror.dry_run
        is still on (every other queued action keeps probing). It is the server side of the
        web toolbar's explicit confirm dialog, honoured ONLY for delete/spam on a Messenger
        thread with the mirror enabled; ignored for any other verb or source. It never touches
        the global flag, so arming one chat's delete does not take the whole mirror live.

        ``press`` says how long Undo is on offer (see ``undo_actions``) and names the press, so a POST that is sent
        twice applies once."""
        if action not in self._ACTIONS:
            return None
        # Read the mirror flags BEFORE the lock (get_settings takes it; the lock is not reentrant). Both
        # OFF by default: a Messages/Messenger archive/read then stays Bento-local like Slack.
        settings = self.get_settings()
        messages_mirror = bool((settings.get("messages_mirror") or {}).get("enabled", False))
        messenger_mirror = bool((settings.get("messenger_mirror") or {}).get("enabled", False))
        with self._tx() as now:
            done_before = self._pressed_before_locked(press.key, thread_id)
            if done_before is not None:
                return done_before
            rows = self._conn.execute(
                "SELECT message_id, in_inbox, unread, account, source, archived_at, e2ee, inbox_reason, chip"
                " FROM messages WHERE thread_id = ?",
                (thread_id,),
            ).fetchall()
            if not rows:
                return None
            account = str(rows[0]["account"])
            source = str(rows[0]["source"])
            # Unsupported-action gates, resolving to "refuse", read from the source's descriptor so no
            # source is named here (S11, Scott's unified-path rule): mute/unmute/delete-chat exist only on
            # a source's own conversation menu; a spam report means nothing on some sources and only on an
            # e2ee thread on others; an irreversible delete needs the toolbar's explicit confirm; and a
            # 'trash' has no meaning on a source with no Trash. An unknown source (no descriptor) fails closed.
            descriptor = SOURCES.get(source)
            menu = descriptor.menu_actions if descriptor is not None else frozenset()
            if action in ("mute", "unmute", "delete") and action not in menu:
                return None
            if action == "spam":
                if descriptor is None or not descriptor.reports_spam:
                    return None
                if descriptor.spam_requires_e2ee and not int(rows[0]["e2ee"]):
                    return None
            if action == "delete" and descriptor is not None:
                needs_confirm = descriptor.delete_requires_confirm
                if needs_confirm and not confirm_live:
                    return None
            if action == "trash" and (descriptor is None or not descriptor.has_trash):
                return None
            # Unarchive ("Move to Inbox") undoes a Bento-local archive. Gmail's inbox is its own label state,
            # so there it is queued like an archive and Gmail puts the thread back; a Gmail thread Bento can't
            # name in Gmail is refused, since the next inbox sweep would only take it out again. (The Gmail
            # locator moves to the descriptor in S15.)
            if action == "unarchive" and (
                source not in KNOWN_SOURCES or (source == "gmail" and self._gmail_thread_id(thread_id) is None)
            ):
                return None
            message_ids = [str(r["message_id"]) for r in rows]
            undo: dict[str, Any] = {}
            mark = self._history_mark_locked()
            self._conn.because("action")

            # Delete-chat (and spam, and trash) leave the inbox locally like archive (reversible via undo).
            # For Messenger the outbound part -- the mirrored "Delete chat" / "Report spam" -- rides dry-run
            # until confirmed; a spam-reported chat has no business staying in the inbox once reported.
            if action in ("archive", "trash", "delete", "spam"):
                undo["in_inbox"] = {str(r["message_id"]): int(r["in_inbox"]) for r in rows}
                self._conn.executemany(
                    "UPDATE messages SET in_inbox = 0, inbox_reason = ?, inbox_changed_at = ? WHERE message_id = ?",
                    [(f"user:{action}", now, mid) for mid in message_ids],
                )
                # A source whose archive is Bento-local (archive_is_local, the chat sources) stamps
                # archived_at now -- the extension mirror, where there is one, rides the queued action
                # separately -- and its inbox-truth keeps the conversation out until a message newer than
                # this arrives (see set_inbox_truth). Snapshot for rollback. Descriptor-driven, no source names.
                if descriptor is not None and descriptor.archive_is_local:
                    undo["archived_at"] = {str(r["message_id"]): str(r["archived_at"] or "") for r in rows}
                    self._conn.executemany(
                        "UPDATE messages SET archived_at = ? WHERE message_id = ?",
                        [(now, mid) for mid in message_ids],
                    )
                # Scott's rule (mirrors inbox-tagger): archiving clears all four triage action labels,
                # since the thread has left the triage flow. Recorded for rollback.
                removed_actions: dict[str, list[str]] = {}
                for path in ACTION_LABEL_PATHS:
                    got = self._remove_label_from_messages_locked(path, message_ids)
                    if got:
                        removed_actions[path] = got
                if removed_actions:
                    undo["removed_action_labels"] = removed_actions
            if action == "unarchive":
                # "Move to Inbox": the inverse of archive. Put the thread back in the inbox and
                # clear the archived_at stamp, or set_inbox_truth's archive guard would drop it straight back
                # out. Snapshot both for rollback. (No label changes: archive cleared the triage labels, and
                # unarchive does not presume to restore them.)
                undo["in_inbox"] = {str(r["message_id"]): int(r["in_inbox"]) for r in rows}
                undo["archived_at"] = {str(r["message_id"]): str(r["archived_at"] or "") for r in rows}
                self._conn.executemany(
                    "UPDATE messages SET in_inbox = 1, archived_at = '', inbox_reason = ?,"
                    " inbox_changed_at = ? WHERE message_id = ?",
                    [("user:unarchive", now, mid) for mid in message_ids],
                )
            if action in ("archive", "unarchive", "trash"):
                self._refile_trash_locked(action, source, message_ids, undo)
            if action == "spam":
                # Report spam: add the reserved Spam folder label (Gmail ^s) and drop from the inbox,
                # same shape as trash; the Spam folder then reflects it and the mirror adds ^s in Gmail.
                undo["removed_spam"] = self._add_label_to_messages_locked("Spam", message_ids)
            if action in ("read", "unread"):
                undo["unread"] = {str(r["message_id"]): int(r["unread"]) for r in rows}
                target = 1 if action == "unread" else 0
                # Bump the change instant alongside the flag (issue #121 step 7): a read/unread flip must
                # travel the GET /api/sync feed so another open client re-fetches and sees it, as an
                # archive/trash already does by bumping inbox_changed_at.
                self._conn.executemany(
                    "UPDATE messages SET unread = ?, inbox_changed_at = ? WHERE message_id = ?",
                    [(target, now, mid) for mid in message_ids],
                )
            if action == "star":
                undo["removed_star"] = self._add_label_to_messages_locked("Starred", message_ids)
            if action == "unstar":
                undo["added_star"] = self._remove_label_from_messages_locked("Starred", message_ids)
            if action in ("star", "unstar"):
                # A star flip is stored as a label, with no column of its own, so bump the change instant
                # explicitly (issue #121 step 7) -- otherwise the feed never carries it and a second open
                # client stays stale.
                self._conn.executemany(
                    "UPDATE messages SET inbox_changed_at = ? WHERE message_id = ?",
                    [(now, mid) for mid in message_ids],
                )

            gmail_tid = self._gmail_thread_id(thread_id)
            gmail_thread_ids = [gmail_tid] if gmail_tid else []
            # 'local' means Bento applied it but no Gmail row can be located to mirror it;
            # the next inbox sweep reconciles any drift.
            state = "queued" if gmail_thread_ids else "local"
            # Messages mirror: with the flag ON, queue an archive/read so the extension drives
            # the web client's own control in the open Messages tab. OFF (the default) leaves it 'local'
            # exactly like Slack -- Bento's own archive/read still works, nothing is written to Messages.
            if (
                state == "local"
                and messages_mirror
                and source == "messages"
                and action in self._MESSAGES_MIRROR_ACTIONS
                and self._messages_thread_id(thread_id) is not None
            ):
                state = "queued"
            # Messenger mirror: same shape, driving the conversation's own row menu in the open Messenger
            # tab. OFF by default; a Messenger archive or read mark then stays Bento-local like Slack. A read
            # mark that changed nothing here has nothing to change there either.
            changed = action not in ("read", "unread") or any(was != target for was in undo["unread"].values())
            if (
                state == "local"
                and messenger_mirror
                and source == "messenger"
                and changed
                and action in self._MESSENGER_MIRROR_ACTIONS
                and self._messenger_thread_id(thread_id) is not None
            ):
                state = "queued"
            # LinkedIn mirror: same shape, driving the conversation's own row menu in the open LinkedIn tab.
            # No toggle (unlike Messenger): Bento is replacing the LinkedIn app, so an archive/mute/delete
            # goes out live the moment it is queued. read/unread fall through to the Slack rule just below.
            if (
                state == "local"
                and source == "linkedin"
                and action in self._LINKEDIN_MIRROR_ACTIONS
                and self._linkedin_thread_id(thread_id) is not None
            ):
                state = "queued"
            # Slack archive: a DM or group DM's archive/unarchive is mirrored to Slack too -- the extension calls
            # the web client's conversations.close (archive) or conversations.open (unarchive) through the open tab,
            # so the conversation leaves or returns to Slack's sidebar, matching Bento. A CHANNEL is NEVER closed
            # (in a channel /close means /leave): its archive stays Bento-local. The gate is the DM/group-DM id shape
            # (_slack_conversation_id: no root-ts dot) AND a DM/Group DM chip, so a channel -- even one stored under a
            # bare id -- cannot slip through. No toggle: like Slack's read marks, it goes out live once queued.
            if (
                state == "local"
                and source == "slack"
                and action in self._SLACK_MIRROR_ACTIONS
                and self._slack_conversation_id(thread_id) is not None
                and str(rows[0]["chip"]) in ("DM", "Group DM")
            ):
                state = "queued"
            # Slack and LinkedIn: a DM or group DM's read state is marked at the source too, through its open tab.
            # Only a mark that changed something goes out, since each one moves that tab to the conversation.
            if (
                state == "local"
                and action in ("read", "unread")
                and (self._slack_conversation_id(thread_id) is not None or source == "linkedin")
                and changed
            ):
                state = "queued"
            # What Undo goes back to: the conversation as this press found it, and the waiting actions it replaces.
            # ``undo`` is for a refusal, and may reach further back.
            found = dict(undo)
            if "in_inbox" in undo:
                found["inbox_reason"] = {str(r["message_id"]): str(r["inbox_reason"]) for r in rows}
            replaced: list[dict[str, Any]] = []
            # Only the latest read mark goes out, so marking unread then read again doesn't visit the chat twice,
            # and a retried older mark can't land after a newer one.
            if state == "queued" and source in ("slack", "messenger", "linkedin") and action in ("read", "unread"):
                replaced += self._drop_read_marks_locked(thread_id, now)
            if state == "queued":
                replaced += self._drop_opposites_locked(action, thread_id, undo, now)
            # Arm this one irreversible Messenger mirror (Delete chat / Report spam) to go live despite the
            # global dry_run, when the web toolbar's confirm was cleared. Rides in undo (read back in
            # pending_actions); never flips the global flag (a2795 M24/M25, Prime live-QE).
            armed_live = confirm_live and state == "queued" and source == "messenger" and action in ("delete", "spam")
            if armed_live:
                undo["armed_live"] = True
            # Collapse a duplicate queued Messenger/LinkedIn mirror action on the same thread+verb into the one
            # already in flight: a second unarchive/mute/... while one is pending would otherwise each drive the
            # tab (unarchive re-navigates it to /archived/ forever). The local effect above already re-applied
            # idempotently; just don't enqueue a second mirror (a2795, Prime live-QE). LinkedIn and Slack collapse
            # only their mirror verbs; their read/unread are already deduped by the Slack rule above.
            if state == "queued" and (
                source == "messenger"
                or (source == "linkedin" and action in self._LINKEDIN_MIRROR_ACTIONS)
                or (source == "slack" and action in self._SLACK_MIRROR_ACTIONS)
            ):
                dup = self._conn.execute(
                    "SELECT * FROM actions WHERE thread_id = ? AND action = ? AND state IN ('queued', 'sent')"
                    " ORDER BY id DESC LIMIT 1",
                    (thread_id, action),
                ).fetchone()
                if dup is not None and self._same_matter_locked(action, thread_id, after=int(dup["id"])):
                    dup = None
                if dup is not None and press.hold:
                    state = self._join_twin_locked(dup, undo, replaced, now)
                elif dup is not None:
                    # A fresh confirm upgrades the in-flight delete/spam to live, so re-confirming an already
                    # queued one still arms it rather than being silently swallowed by the collapse.
                    if armed_live:
                        dup_undo = json.loads(dup["undo"] or "{}")
                        dup_undo["armed_live"] = True
                        self._conn.execute(
                            "UPDATE actions SET undo = ?, updated_at = ? WHERE id = ?",
                            (json.dumps(dup_undo), now, int(dup["id"])),
                        )
                    self._settle_cause_locked(mark, "action", int(dup["id"]))
                    return {**_action_summary(dup), "state": "queued"}
            due = self._due_locked(thread_id, state, press.hold, now)
            cur = self._conn.execute(
                "INSERT INTO actions (actor, action, thread_id, account, gmail_thread_ids,"
                " undo, state, retry_after, client_key, prior, created_at, updated_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    actor,
                    action,
                    thread_id,
                    account,
                    json.dumps(gmail_thread_ids),
                    json.dumps(undo),
                    state,
                    due,
                    press.key,
                    json.dumps({"found": found, "replaced": replaced}) if press.hold else "",
                    now,
                    now,
                ),
            )
            action_id = cur.lastrowid
            if action_id is None:  # INSERT always sets lastrowid
                raise RuntimeError("inserting the action did not set a rowid")
            self._settle_cause_locked(mark, "action", action_id)
        return {
            "id": action_id,
            "action": action,
            "thread_id": thread_id,
            "account": account,
            "gmail_thread_ids": gmail_thread_ids,
            "state": state,
            "due": due,
        }

    def undo_actions(self, action_ids: list[int]) -> list[dict[str, Any]]:
        """Take back held actions, for Scott's Undo: ``{"id", "outcome"}`` for each. 'undone' (now or already): the
        conversation is as the press found it and nothing will go out. 'sent': too late, the extension has had it.
        'changed': something newer settled the same thing since, and that stands. 'unknown': no such action.
        Newest first, so several on one conversation come off in turn."""
        with self._tx() as now:
            return [
                {"id": action_id, "outcome": self._undo_action_locked(action_id, now)}
                for action_id in sorted(set(action_ids), reverse=True)
            ]

    def _undo_action_locked(self, action_id: int, now: str) -> str:
        """Take back one action; returns its outcome (see ``undo_actions``). The caller holds the lock."""
        row = self._conn.execute("SELECT * FROM actions WHERE id = ?", (action_id,)).fetchone()
        if row is None:
            return "unknown"
        state, action = str(row["state"]), str(row["action"])
        if state == "undone":
            return state
        if str(row["result"]) == "superseded":
            return "changed"
        if state not in ("queued", "local") or int(row["turn"]) or not row["prior"]:
            return "sent"
        verbs = next(verbs for verbs in self._MATTERS if action in verbs)
        newer = self._conn.execute(
            "SELECT 1 FROM actions WHERE thread_id = ? AND id > ? AND state NOT IN ('undone', 'failed')"
            " AND result != 'superseded' AND action IN (SELECT value FROM json_each(?))",
            (row["thread_id"], action_id, json.dumps(verbs)),
        ).fetchone()
        if newer is not None:
            return "changed"
        prior = json.loads(row["prior"])
        self._conn.because(f"undo of action {action_id}")
        self._rollback_locked(self._as_left_locked(action, str(row["created_at"]), prior["found"]))
        self._conn.executemany(
            "UPDATE actions SET state = :state, result = :result, retry_after = :retry_after WHERE id = :id",
            prior["replaced"],
        )
        self._conn.execute(
            "UPDATE actions SET state = 'undone', retry_after = '', prior = '', updated_at = ? WHERE id = ?",
            (now, action_id),
        )
        return "undone"

    def _as_left_locked(self, action: str, at: str, found: dict[str, Any]) -> dict[str, Any]:
        """``found``, less every value that is no longer the one ``action`` left ``at`` that time: something newer
        changed it. The caller holds the lock."""
        left = {
            "in_inbox": int(action == "unarchive"),
            "archived_at": "" if action == "unarchive" else at,
            "unread": int(action == "unread"),
        }
        still: dict[str, Any] = dict(found)
        for field in left.keys() & found.keys():
            rows = self._conn.execute(
                "SELECT message_id, in_inbox, archived_at, unread, inbox_reason FROM messages"
                " WHERE message_id IN (SELECT value FROM json_each(?))",
                (json.dumps(list(found[field])),),
            )
            still[field] = {
                str(row["message_id"]): found[field][row["message_id"]]
                for row in rows
                if row[field] == left[field] and (field != "in_inbox" or row["inbox_reason"] == f"user:{action}")
            }
        return still

    def moves_back_since(self, since: str) -> bool:
        """Whether a new message has queued a move back to the inbox since this time (see
        ``_cancel_overtaken_archives_locked``) that is still to go out."""
        with self._lock:
            row = self._conn.execute(
                "SELECT 1 FROM actions WHERE state = 'queued' AND actor = 'new message' AND created_at >= ? LIMIT 1",
                (since,),
            ).fetchone()
        return row is not None

    def dues(self) -> list[str]:
        """When each of the actions never handed out may go out, '' for at once."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT DISTINCT retry_after FROM actions WHERE state = 'queued' AND turn = 0"
            ).fetchall()
        return [str(row["retry_after"]) for row in rows]

    def queue_messenger_react(
        self, thread_id: str, source_message_id: str, emoji: str, actor: str = "web", remove: bool = False
    ) -> dict[str, Any] | None:
        """Queue an emoji reaction to one Messenger, Slack, Google Messages or LinkedIn message for the extension
        (a2795, a2805, a2819, a2820). A text's, Slack's or LinkedIn's reaction is always queued and never a dry
        run, like sending one: it is one click on one message, and a pill that never left Bento would be a lie.
        For Messenger, a reaction lives ONLY on Messenger -- there is no Bento-local state to change -- so this
        just records the action and, when the mirror is on, queues it (rides dry_run until confirmed, like the other
        Messenger writes). ``remove`` queues an un-react (toggle Scott's own reaction off) rather than an add; the emoji
        still names which reaction to clear (batch 10). Gmail can't change or take back a reaction once it is sent, so
        one to Gmail waits out ACTION_UNDO_WINDOW first, and another picked meanwhile goes in its place (a2902).
        Returns None for an unknown emoji, a thread with no
        messages, or a thread of another source. The payload (which message, which emoji, add-or-remove) rides in
        ``undo`` for the extension to read back."""
        messenger_mirror = bool((self.get_settings().get("messenger_mirror") or {}).get("enabled", False))
        with self._tx() as now:
            rows = self._conn.execute(
                "SELECT source, account FROM messages WHERE thread_id = ?", (thread_id,)
            ).fetchall()
            source = str(rows[0]["source"]) if rows else ""
            offered = {
                "messenger": MESSENGER_REACTIONS,
                "messages": MESSAGES_REACTIONS,
                "slack": SLACK_REACTIONS,
                "linkedin": LINKEDIN_REACTIONS,
                "gmail": None,  # Gmail takes any single emoji, not a fixed set
            }.get(source, ())
            # Where the extension finds a Slack message; {} for the other sources, None when it can't be found.
            place = self._slack_message_place_locked(thread_id, source_message_id) if source == "slack" else {}
            # A LinkedIn preview row ("L…") is only the list copy of a line, not a real bubble -- there is no
            # message to react to until the conversation is opened, so refuse it (a2820).
            if source == "linkedin" and source_message_id.startswith("L"):
                return None
            # Gmail (offered is None) takes any single emoji; the fixed-set sources gate on membership.
            emoji_ok = is_single_emoji(emoji) if offered is None else emoji in offered
            if not emoji_ok or not source_message_id or place is None:
                return None
            # Gmail reactions are add-only: a sent one can't be removed, nor changed, as Gmail would keep both (a2924).
            if source == "gmail":
                refusal = self._gmail_react_refusals_locked(thread_id).get(f"gmail:{source_message_id}")
                if remove or refusal:
                    return {"refused": refusal or GMAIL_REACTION_SENT}
            full_mid = f"{source}:{source_message_id}"
            account = str(rows[0]["account"])
            mirrored = messenger_mirror and self._messenger_thread_id(thread_id) is not None
            # LinkedIn, like Slack and Messages, always queues a react (never dry-run): it is one click on one
            # message, and a pill that never left Bento would be a lie.
            queued = source in ("messages", "slack", "linkedin", "gmail") or mirrored
            state = "queued" if queued else "local"
            # Local-first (Scott's rule): change the stored pill now, and stash the prior value so a mirror
            # failure restores it via _rollback_locked. The harvested bubble reconciles it on the next read. The
            # target message must belong to THIS thread -- both queries match thread_id as well, so a
            # request can't alter a message's reactions in another thread (gatehouse r5089327077).
            msg = self._conn.execute(
                "SELECT reactions FROM messages WHERE message_id = ? AND thread_id = ? AND source = ?",
                (full_mid, thread_id, source),
            ).fetchone()
            if msg is None:
                return None  # no such message in this thread -> nothing to react to
            prior = str(msg["reactions"])
            shown = apply_own_reaction(prior, emoji, remove, source)
            react = {"source_message_id": source_message_id, "emoji": emoji, "remove": bool(remove), **place}
            restore = prior
            if source in ("slack", "linkedin", "gmail"):
                replaces = [] if remove else own_reactions_replaced(prior, emoji, source)
                react["replaces"], restore = self._replace_reacts_locked(thread_id, react, replaces, prior, now)
            due = ""
            if source == "gmail":
                react["gmail_id"] = new_gmail_id()
                due = (datetime.fromisoformat(now) + ACTION_UNDO_WINDOW).isoformat()
            undo = {"react": react, "reactions_restore": {full_mid: restore}}
            cur = self._conn.execute(
                "INSERT INTO actions (actor, action, thread_id, account, gmail_thread_ids,"
                " undo, state, retry_after, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (actor, "react", thread_id, account, json.dumps([]), json.dumps(undo), state, due, now, now),
            )
            action_id = cur.lastrowid
            self._conn.because(f"action {action_id}")
            self._conn.execute(
                "UPDATE messages SET reactions = ? WHERE message_id = ? AND thread_id = ?",
                (shown, full_mid, thread_id),
            )
        return {
            "id": action_id,
            "action": "react",
            "thread_id": thread_id,
            "account": account,
            "source_message_id": source_message_id,
            "emoji": emoji,
            "remove": bool(remove),
            "state": state,
            "due": due,
        }

    def gmail_react_refusals(self, thread_id: str) -> dict[str, str]:
        """The messages of a Gmail conversation whose reaction from Scott has gone out, or may have, which Gmail can't
        change, each with the reason to show. Empty for any other source."""
        if not thread_id.startswith("gmail:"):
            return {}
        with self._lock:
            return self._gmail_react_refusals_locked(thread_id)

    def _gmail_react_refusals_locked(self, thread_id: str) -> dict[str, str]:
        """One handed to the Gmail tab counts at once: it may be in Gmail already. One known not to have landed is
        waiting again, or taken back, and doesn't; one that only may not have still does, even once given up on
        (a2926). The caller holds the lock."""
        rows = self._conn.execute(
            "SELECT json_extract(undo, '$.react.source_message_id') AS mid,"
            " state != 'done' AND json_extract(undo, '$.react.maybe_sent') IS NOT NULL AS unsure"
            " FROM actions WHERE thread_id = ? AND action = 'react' AND result != 'superseded'"
            " AND (state IN ('sent', 'done') OR json_extract(undo, '$.react.maybe_sent') IS NOT NULL) ORDER BY id ASC",
            (thread_id,),
        ).fetchall()
        return {
            f"gmail:{row['mid']}": GMAIL_REACTION_MAYBE_SENT if row["unsure"] else GMAIL_REACTION_SENT for row in rows
        }

    def note_react_maybe_sent(self, action_id: int, maybe_sent: object) -> None:
        """Note, when ``maybe_sent`` is True, that a try of a Gmail reaction may have landed though nothing said so,
        before the try is put back in the queue (a2926). It stays noted, whichever try it was: one Gmail refuses later
        says nothing of this one. Any other action is left alone."""
        if maybe_sent is not True:
            return
        with self._tx():
            self._conn.execute(
                "UPDATE actions SET undo = json_set(undo, '$.react.maybe_sent', 1)"
                " WHERE id = ? AND action = 'react' AND thread_id LIKE 'gmail:%'",
                (action_id,),
            )

    def _replace_reacts_locked(
        self, thread_id: str, react: dict[str, Any], replaces: list[str], prior: str, now: str
    ) -> tuple[list[str], str]:
        """Have a new Slack, LinkedIn or Gmail reaction stand in for those on the same message that haven't landed.
        Those still waiting are dropped. One on its way may or may not land, so like them it goes in what the new one
        takes off at the source (Gmail can't), and so does whatever it was itself to take off. Returns those emoji,
        ``replaces`` included, and the reactions to go back to should the source refuse: what was there before the
        oldest one dropped. The caller holds the lock."""
        waiting = self._conn.execute(
            "SELECT id, state, undo FROM actions WHERE thread_id = ? AND action = 'react'"
            " AND state IN ('queued', 'sent') AND json_extract(undo, '$.react.source_message_id') = ? ORDER BY id DESC",
            (thread_id, react["source_message_id"]),
        ).fetchall()
        gone = list(replaces)
        restore = prior
        for row in waiting:
            was = json.loads(row["undo"])
            gone += [was["react"]["emoji"], *was["react"].get("replaces", [])]
            if str(row["state"]) == "queued":
                restore = next(iter(was["reactions_restore"].values()))
                self._supersede_locked(int(row["id"]), now)
        return [e for e in dict.fromkeys(gone) if e != react["emoji"]], restore

    def _slack_message_place_locked(self, thread_id: str, ts: str) -> dict[str, str] | None:
        """Where the extension finds one Slack message: its conversation, and the thread it is in ('' when it
        is in the conversation itself). None when that isn't known, so nothing is queued that can't land. A
        channel thread is keyed by its root ts, so its channel comes from any permalink in it. The caller
        holds the lock."""
        links = {
            str(row["message_id"]): str(row["permalink"])
            for row in self._conn.execute(
                "SELECT message_id, permalink FROM messages WHERE thread_id = ? AND permalink != ''", (thread_id,)
            )
        }
        dm = self._slack_conversation_id(thread_id)
        conv = dm or next(filter(None, map(slack_conv_from_permalink, links.values())), "")
        if not conv or not re.fullmatch(r"\d+\.\d+", ts):
            return None
        in_thread = re.search(r"[?&]thread_ts=([\d.]+)", links.get(f"slack:{ts}", ""))
        root = in_thread.group(1) if in_thread else ("" if dm else thread_id.removeprefix("slack:"))
        return {"slack_conv_id": conv, "slack_root_ts": root}

    def slack_reply_root(self, thread_id: str, message_id: str) -> str:
        """The first message of the Slack thread that a reply to ``message_id`` belongs in: the one it is itself a
        reply in, or its own, which the reply starts. '' when Bento doesn't hold that message in ``thread_id`` or
        can't place it, so the reply isn't posted somewhere else (a2910)."""
        ts = message_id.removeprefix("slack:")
        with self._lock:
            held = self._conn.execute(
                "SELECT 1 FROM messages WHERE thread_id = ? AND message_id = ?", (thread_id, f"slack:{ts}")
            ).fetchone()
            place = self._slack_message_place_locked(thread_id, ts) if held else None
        return (place["slack_root_ts"] or ts) if place else ""

    def _queue_delabel_locked(
        self, thread_id: str, account: str, per_message: list[tuple[str, list[str]]]
    ) -> int | None:
        """Queue (or merge into) a thread-level 'delabel' action that strips action labels from the
        Gmail thread -- item 6's customer-label mirror. ``per_message`` is ``(message_id, paths)`` for
        each message that lost labels, applied in order, so a whole thread folds into ONE action in a
        single pass. Deduped per thread; its undo records which messages lost which label so a Gmail
        refusal rolls the Bento strip back. Internal only: 'delabel' is never accepted from the public
        action endpoint. Returns the action's id, or None when no message lost a label. The caller holds
        the lock."""
        per_message = [(message_id, paths) for message_id, paths in per_message if paths]
        if not per_message:
            return None
        now = datetime.now(UTC).isoformat()
        existing = self._conn.execute(
            "SELECT id, undo, turn FROM actions WHERE thread_id = ? AND action = 'delabel'"
            " AND state IN ('queued', 'sent') ORDER BY id DESC LIMIT 1",
            (thread_id,),
        ).fetchone()
        undo = json.loads(existing["undo"] or "{}") if existing is not None else {}
        removed = undo.setdefault("removed_action_labels", {})
        for message_id, paths in per_message:
            for path in paths:
                mids = removed.setdefault(path, [])
                if message_id not in mids:
                    mids.append(message_id)
        if existing is not None:
            # Re-queue so a merge after it was handed out is re-sent with the fuller label set.
            if int(existing["turn"]):
                undo["merged_at_turn"] = int(existing["turn"])  # a report up to that one is not about these
            self._conn.execute(
                "UPDATE actions SET undo = ?, state = 'queued', updated_at = ? WHERE id = ?",
                (json.dumps(undo), now, int(existing["id"])),
            )
            return int(existing["id"])
        return self._insert_label_action_locked("delabel", thread_id, account, undo)

    def _insert_label_action_locked(self, action: str, thread_id: str, account: str, undo: dict[str, Any]) -> int:
        """Log a label change to mirror in Gmail, 'local' when Gmail has no such thread. Returns the action's id. The
        caller holds the lock."""
        gmail_tid = self._gmail_thread_id(thread_id)
        now = datetime.now(UTC).isoformat()
        cur = self._conn.execute(
            "INSERT INTO actions (actor, action, thread_id, account, gmail_thread_ids,"
            " undo, state, created_at, updated_at) VALUES ('web',?,?,?,?,?,?,?,?)",
            (
                action,
                thread_id,
                account,
                json.dumps([gmail_tid] if gmail_tid else []),
                json.dumps(undo),
                "queued" if gmail_tid else "local",
                now,
                now,
            ),
        )
        return int(cur.lastrowid or 0)

    def _queue_relabel_locked(self, msg: sqlite3.Row, changes: list[tuple[str, list[int], list[int]]]) -> int | None:
        """Queue (or merge into) a thread-level 'relabel' action that mirrors a manual label change on
        one or more Gmail messages of a thread (``msg``: any of its messages, for thread_id/account/
        source) to Gmail. ``changes`` is ``(message_id, added_ids, removed_ids)`` for each message,
        applied in order, so a whole thread folds into ONE action in a single pass. Only labels that
        exist in Gmail for this account (a gmail ``label_sources`` row) are mirrored; Bento-only labels,
        system folders and categories are not, and nothing is queued for a non-Gmail message. The undo records
        which messages gained/lost which label path, so a Gmail refusal rolls both directions back.
        Merged per thread while still queued (the picker applies a label one message at a time):
        adding what is pending removal for that message, or the reverse, cancels out. An action
        already handed out is left alone; the change after it gets an action of its own. Internal
        only, like 'delabel'. Returns the action's id, None when nothing was queued. The caller holds the lock."""
        if str(msg["source"]) != "gmail":
            return None
        thread_id = str(msg["thread_id"])
        account = str(msg["account"])
        # Don't mirror a label Bento has TRIED to resolve and couldn't -- an empty Gmail label (no mail
        # carries it, so its id can't be found by search). Queuing it would fail every attempt and roll
        # back; instead it stays Bento-local until the id is learned (a2821). A label whose id is merely
        # not cached yet (never tried) is still mirrored: the extension resolves it live at apply time,
        # which works for any label that has mail.
        gmail_paths = {
            int(row["id"]): str(row["path"])
            for row in self._conn.execute(
                "SELECT l.id, l.path FROM labels l JOIN label_sources s ON s.label_id = l.id"
                " WHERE s.source = 'gmail' AND s.account = ?"
                " AND NOT (s.gmail_label_id IS NULL AND s.gmail_id_tried_at != '')",
                (account,),
            )
        }
        mirrored = [
            (
                message_id,
                [gmail_paths[i] for i in added_ids if gmail_paths.get(i, "") not in ("", *RESERVED_LABEL_PATHS)],
                [gmail_paths[i] for i in removed_ids if gmail_paths.get(i, "") not in ("", *RESERVED_LABEL_PATHS)],
            )
            for message_id, added_ids, removed_ids in changes
        ]
        if not any(add_paths or remove_paths for _, add_paths, remove_paths in mirrored):
            return None
        now = datetime.now(UTC).isoformat()
        existing = self._conn.execute(
            "SELECT id, undo, turn FROM actions WHERE thread_id = ? AND action = 'relabel'"
            " AND state = 'queued' ORDER BY id DESC LIMIT 1",
            (thread_id,),
        ).fetchone()
        undo = json.loads(existing["undo"] or "{}") if existing is not None else {}
        added = undo.setdefault("added_labels", {})
        removed = undo.setdefault("removed_labels", {})
        for message_id, add_paths, remove_paths in mirrored:
            for key, opposite, paths in ((added, removed, add_paths), (removed, added, remove_paths)):
                for path in paths:
                    pending = opposite.get(path, [])
                    if message_id in pending:
                        # The reverse change is still queued for this message: the two cancel out.
                        pending.remove(message_id)
                    elif message_id not in key.setdefault(path, []):
                        key[path].append(message_id)
        # Drop the paths a cancellation emptied, so the payload names only real changes.
        undo["added_labels"] = added = {path: mids for path, mids in added.items() if mids}
        undo["removed_labels"] = removed = {path: mids for path, mids in removed.items() if mids}
        if existing is not None:
            if int(existing["turn"]):
                undo["merged_at_turn"] = int(existing["turn"])  # a report up to that one is not about these
            # Nothing left to send: close it out rather than hand Gmail an empty change.
            no_change = not added and not removed
            self._conn.execute(
                "UPDATE actions SET undo = ?, state = ?, result = ?, updated_at = ? WHERE id = ?",
                (
                    json.dumps(undo),
                    "done" if no_change else "queued",
                    "cancelled: no net label change" if no_change else "",
                    now,
                    int(existing["id"]),
                ),
            )
            return int(existing["id"])
        return self._insert_label_action_locked("relabel", thread_id, account, undo)

    def _label_id_locked(self, path: str) -> int | None:
        """Id of the label with this exact path, or None. The caller holds the lock."""
        row = self._conn.execute("SELECT id FROM labels WHERE path = ?", (path,)).fetchone()
        return None if row is None else int(row["id"])

    def _refile_trash_locked(self, action: str, source: str, message_ids: list[str], undo: dict[str, Any]) -> None:
        """Move a conversation into Trash (``trash``) or out of it (``archive``, ``unarchive``), noting in
        ``undo["in_trash"]`` which messages were there. In a chat Trash is Bento's own and holds the whole
        conversation, so both take it out: one message left there kept an archived chat out of Archived (a2909). Gmail
        has its own Trash, message by message: archiving leaves that alone, and only a conversation with nothing left
        outside it comes back whole. The caller holds the lock."""
        if action == "trash":
            added = set(self._add_label_to_messages_locked("Trash", message_ids))
            undo["in_trash"] = {mid: int(mid not in added) for mid in message_ids}
            return
        label_id = self._label_id_locked("Trash")
        trashed = {
            str(row["message_id"])
            for row in self._conn.execute(
                "SELECT message_id FROM message_labels WHERE label_id = ?"
                " AND message_id IN (SELECT value FROM json_each(?))",
                (label_id, json.dumps(message_ids)),
            )
        }
        whole = action == "unarchive" and len(trashed) == len(message_ids)
        if trashed and (source in _CHAT_SOURCES or whole):
            self._remove_label_from_messages_locked("Trash", sorted(trashed))
            undo["in_trash"] = {mid: int(mid in trashed) for mid in message_ids}

    def _untrash_returned_chats_locked(self) -> None:
        """Take every chat that is in the inbox out of Trash, so a new message in a chat deleted earlier brings the
        whole conversation back to one place (a2909). Not Gmail, which files each message itself. The caller holds
        the lock."""
        self._conn.execute(
            "DELETE FROM message_labels WHERE label_id = ? AND EXISTS (SELECT 1 FROM messages m"
            " JOIN messages shown ON shown.thread_id = m.thread_id AND shown.in_inbox = 1"
            " WHERE m.message_id = message_labels.message_id AND m.source IN (SELECT value FROM json_each(?)))",
            (self._label_id_locked("Trash"), json.dumps(sorted(_CHAT_SOURCES))),
        )

    def _add_label_to_messages_locked(self, path: str, message_ids: list[str]) -> list[str]:
        """Add the label at ``path`` to each message that lacks it; return the ids that
        actually gained it (so a rollback removes only those). The caller holds the lock."""
        label_id = self._label_id_locked(path)
        if label_id is None:
            return []
        added: list[str] = []
        for mid in message_ids:
            had = self._conn.execute(
                "SELECT 1 FROM message_labels WHERE message_id = ? AND label_id = ?",
                (mid, label_id),
            ).fetchone()
            if had is None:
                added.append(mid)
                self._conn.execute(
                    "INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)",
                    (mid, label_id),
                )
        return added

    def _remove_label_from_messages_locked(self, path: str, message_ids: list[str]) -> list[str]:
        """Remove the label at ``path`` from each message that carries it; return the ids that
        actually lost it (so a rollback re-adds only those). The caller holds the lock."""
        label_id = self._label_id_locked(path)
        if label_id is None:
            return []
        removed: list[str] = []
        for mid in message_ids:
            had = self._conn.execute(
                "SELECT 1 FROM message_labels WHERE message_id = ? AND label_id = ?",
                (mid, label_id),
            ).fetchone()
            if had is not None:
                removed.append(mid)
                self._conn.execute(
                    "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                    (mid, label_id),
                )
        return removed

    def _slack_mirror_field(self, entry: dict[str, Any]) -> None:
        """Dress a queued Slack archive/unarchive with the DM/group-DM conversation id the extension closes or
        opens (conversations.close / conversations.open), located by the thread id without "slack:". Only a DM or
        group DM is ever queued -- perform_action keeps a channel's archive Bento-local -- and the extension
        re-checks the type at the source and refuses to close a channel. In place; no-op for any other action."""
        conv = self._slack_conversation_id(entry["thread_id"])
        if conv is not None and entry["action"] in self._SLACK_MIRROR_ACTIONS:
            entry["source"] = "slack"
            entry["slack_conv_id"] = conv

    def _react_fields(self, entry: dict[str, Any], react: dict[str, Any]) -> None:
        """Dress a queued reaction with the message and emoji it is for (kept in undo at queue time), so the
        extension can find the bubble and pick the reaction. ``remove`` takes Scott's own off instead. In place."""
        entry.update(
            source_message_id=str(react.get("source_message_id") or ""),
            emoji=str(react.get("emoji") or ""),
            remove=bool(react.get("remove")),
            # Slack's: the conversation and thread the message is in, and his own reactions this one replaces.
            slack_conv_id=str(react.get("slack_conv_id") or ""),
            slack_root_ts=str(react.get("slack_root_ts") or ""),
            replaces=list(react.get("replaces") or []),
        )
        if self._gmail_thread_id(entry["thread_id"]) is not None:
            # Without this the worker takes it for a Messenger reaction, which no Gmail tab answers (a2902).
            entry.update(source="gmail", gmail_id=str(react.get("gmail_id") or ""))

    def pending_actions(self, account: str, reacts: bool | None = None) -> list[dict[str, Any]]:
        """Queued actions for one account, marked 'sent' as they are handed out so the same
        action is not applied twice. Each carries the Gmail thread ids to action, and -- for item 6
        -- the @-triage labels to strip in Gmail (``remove_labels``) with the mirror's enabled/
        dry_run flags, so the extension logs-only until dry_run is turned off. A 'relabel' carries the
        label paths to add and remove in Gmail (``add_labels``/``remove_labels``, never dry-run) and
        ``label_ids``: the Gmail ids already known for those paths in this account. ``reacts`` True gives the
        reactions alone and False all the rest: Slack's go out by themselves, so as not to wait for its page."""
        # Read the mirror config first (get_settings takes the lock) so we don't re-enter it below.
        settings = self.get_settings()
        mirror = settings.get("gmail_label_mirror") or {}
        mirror_enabled = bool(mirror.get("enabled", True))
        mirror_dry_run = bool(mirror.get("dry_run", True))
        # The Messages mirror's dry_run rides on each messages action so the extension PROBES the control
        # it would click (reporting its role and allow-listed label match) instead of clicking, until
        # Prime has checked the diag and turned dry_run off.
        messages_mirror_dry_run = bool((settings.get("messages_mirror") or {}).get("dry_run", True))
        # The Messenger write mirror defaults to dry-run the same way: the extension finds and label-checks
        # the control but does not click until Scott/Prime confirm it live and turn dry_run off.
        messenger_dry_run = bool((settings.get("messenger_mirror") or {}).get("dry_run", True))
        with self._tx() as now:
            rows = self._conn.execute(
                "SELECT id, action, thread_id, gmail_thread_ids, undo, turn + 1 AS turn FROM actions"
                " WHERE state = 'queued' AND account = ? AND (retry_after = '' OR retry_after <= ?)"
                " AND (? IS NULL OR (action = 'react') = ?) ORDER BY id ASC",
                (account, now, reacts, reacts),
            ).fetchall()
            ids = [int(r["id"]) for r in rows]
            self._conn.executemany(
                "UPDATE actions SET state = 'sent', turn = turn + 1, prior = '', updated_at = ? WHERE id = ?",
                [(now, i) for i in ids],
            )
            known_ids = self._known_gmail_label_ids_locked(account)
        out: list[dict[str, Any]] = []
        for r in rows:
            undo = json.loads(r["undo"] or "{}")
            gmail_thread_ids = json.loads(r["gmail_thread_ids"] or "[]")
            entry = {
                "id": int(r["id"]),
                "turn": int(r["turn"]),
                "action": str(r["action"]),
                "thread_id": str(r["thread_id"]),
                "gmail_thread_ids": gmail_thread_ids,
                "gmail_messages": {tid: self._gmail_message_hexes(tid) for tid in gmail_thread_ids},
                # The @-triage labels this action stripped in Bento -> the ones to strip in Gmail too.
                # Only when the mirror is enabled; the dry_run flag rides along so the extension decides.
                "remove_labels": sorted((undo.get("removed_action_labels") or {}).keys()) if mirror_enabled else [],
                "remove_labels_dry_run": mirror_dry_run,
                # Moved to the inbox from Trash: Gmail has to take it out of its own Trash too (a2909).
                "untrash": str(r["action"]) == "unarchive" and any((undo.get("in_trash") or {}).values()),
            }
            if entry["action"] == "relabel":
                add_labels = sorted(undo.get("added_labels") or {})
                # A path one message gained and another lost nets to an add (Gmail labels a thread).
                remove_labels = sorted(set(undo.get("removed_labels") or {}) - set(add_labels))
                entry.update(add_labels=add_labels, remove_labels=remove_labels, remove_labels_dry_run=False)
            elif entry["action"] == "snooze":
                # Gmail's snooze names the wake time and the thread's latest message.
                wake_at = str(undo.get("snooze_until") or "")
                entry.update(
                    wake_at=wake_at,
                    wake_ms=int(datetime.fromisoformat(wake_at).timestamp() * 1000),
                    gmail_latest_message=self._gmail_latest_message_hex(entry["thread_id"]),
                )
            # Messages mirror: a text-conversation archive/read mirror. The extension drives the web
            # client's own control for this conversation in the open Messages tab. ``read`` names the
            # target state for a read/unread; ``source`` lets the extension route it to the Messages tab.
            msg_tid = self._messages_thread_id(entry["thread_id"])
            if msg_tid is not None:
                entry["source"] = "messages"
                entry["messages_thread_id"] = msg_tid
                # dry_run: the extension finds the control it WOULD click and reports it, without clicking,
                # until Prime turns dry_run off. A trash is mirrored as an archive (extension side).
                entry["messages_mirror_dry_run"] = messages_mirror_dry_run
                if entry["action"] in ("read", "unread"):
                    entry["read"] = entry["action"] == "read"
                if entry["action"] == "unarchive":
                    entry.update(self._messages_list_line(entry["thread_id"]))
            # Messenger mirror: the extension drives the conversation's own row menu ("Archive chat",
            # "Mark as unread") in the open Messenger tab, locating it by messenger_thread_id. dry_run on
            # means find and label-check the control but do not click (selector verification, no side effect).
            msgr_tid = self._messenger_thread_id(entry["thread_id"])
            if msgr_tid is not None:
                entry["source"] = "messenger"
                entry["messenger_thread_id"] = msgr_tid
                # An armed Delete chat / Report spam (undo.armed_live, set by an explicit web confirm) rides
                # LIVE even while the global mirror is still in dry-run; everything else obeys the flag.
                entry["dry_run"] = messenger_dry_run and not bool(undo.get("armed_live"))
            # LinkedIn mirror: the extension drives the conversation's own row menu (Archive/Mute/Delete) in
            # the open LinkedIn tab, locating it by linkedin_thread_id (the id without the "linkedin:" prefix).
            # No dry-run flag -- a queued LinkedIn action is live (a2820). The verb rides in entry["action"].
            li_tid = self._linkedin_thread_id(entry["thread_id"])
            if li_tid is not None:
                entry["source"] = "linkedin"
                entry["linkedin_thread_id"] = li_tid
            # Slack archive/unarchive mirror: conversations.close/open for a DM or group DM (see _slack_mirror_field).
            self._slack_mirror_field(entry)
            if entry["action"] == "react":
                self._react_fields(entry, undo.get("react") or {})
            # The Gmail ids already known for every label path the action adds or removes.
            entry["label_ids"] = {
                p: known_ids[p] for p in (*entry.get("add_labels", []), *entry["remove_labels"]) if p in known_ids
            }
            out.append(entry)
        return out

    def _messages_list_line(self, thread_id: str) -> dict[str, str]:
        """What the extension finds an archived Google Messages conversation by, since those rows carry no
        id: the name and latest line its list last showed. "me" is Bento's word: his own conversation is listed
        there under his name."""
        with self._lock:
            preview = self._conn.execute(
                "SELECT from_address, from_name, to_line, snippet FROM messages WHERE thread_id = ?"
                " AND message_id LIKE 'messages:L%' ORDER BY ts_utc DESC LIMIT 1",
                (thread_id,),
            ).fetchone()
        if preview is None:
            return {}
        name = str(preview["to_line" if str(preview["from_address"]) == "self" else "from_name"])
        return {
            "conversation_name": self.self_identity().get("name", "") if name == "me" else name,
            "conversation_snippet": str(preview["snippet"]),
        }

    def _gmail_latest_message_hex(self, thread_id: str) -> str:
        """The Gmail message id (legacy hex) of the thread's newest message, or '' if it has none."""
        with self._lock:
            row = self._conn.execute(
                "SELECT message_id FROM messages WHERE thread_id = ? AND message_id LIKE 'gmail:%'"
                " ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) DESC LIMIT 1",
                (thread_id,),
            ).fetchone()
        return "" if row is None else str(row["message_id"])[len("gmail:") :]

    def _known_gmail_label_ids_locked(self, account: str) -> dict[str, str]:
        """{label path: Gmail id} for the labels of ``account`` whose Gmail id is known. The caller
        holds the lock."""
        return {
            str(row["path"]): str(row["gmail_label_id"])
            for row in self._conn.execute(
                "SELECT l.path, s.gmail_label_id FROM label_sources s JOIN labels l ON l.id = s.label_id"
                " WHERE s.source = 'gmail' AND s.account = ? AND s.gmail_label_id IS NOT NULL",
                (account,),
            )
        }

    def record_gmail_label_ids(self, action_id: int, label_ids: dict[str, str]) -> None:
        """Cache the Gmail label ids the extension resolved while applying ``action_id``, against
        that action's account (see record_account_gmail_label_ids). No-op on an unknown action."""
        with self._lock:
            act = self._conn.execute("SELECT account FROM actions WHERE id = ?", (action_id,)).fetchone()
        if act is not None:
            self.record_account_gmail_label_ids(str(act["account"]), label_ids)

    def record_account_gmail_label_ids(self, account: str, label_ids: dict[str, str]) -> int:
        """Cache Gmail label ids for ``account``: ``label_ids`` maps a Bento label path to Gmail's
        internal id ('^x_N'). Only a gmail ``label_sources`` row that already maps the path for that
        account is updated; a value not shaped like a Gmail user-label id is ignored. Returns the number
        of rows actually updated (a path with no gmail row for the account updates nothing), so a caller
        can tell how many ids were really cached versus merely offered."""
        with self._tx():
            accepted = 0
            for path, gmail_id in label_ids.items():
                if not (isinstance(path, str) and isinstance(gmail_id, str) and _GMAIL_USER_LABEL_ID.match(gmail_id)):
                    continue
                cur = self._conn.execute(
                    "UPDATE label_sources SET gmail_label_id = ? WHERE source = 'gmail' AND account = ?"
                    " AND label_id = (SELECT id FROM labels WHERE path = ?)",
                    (gmail_id, account, path),
                )
                accepted += cur.rowcount
            return accepted

    def gmail_labels_to_learn(self, account: str, limit: int = GMAIL_LABEL_LEARN_MAX) -> dict[str, object]:
        """The few labels of ``account`` whose Gmail id is still unknown, for the extension to resolve
        by search on a full inbox read: ``{"paths": [...], "known": {path: id}}`` (``known`` helps it
        tell labels apart). At most GMAIL_LABEL_LEARN_MAX, never more: a burst of searches is what got
        the account locked. Oldest-tried first, and each handed out is stamped, so a label with no
        mail (which search can't resolve) rotates to the back. System folders and categories are
        never asked about."""
        limit = max(0, min(limit, GMAIL_LABEL_LEARN_MAX))
        with self._tx() as now:
            rows = self._conn.execute(
                "SELECT s.source_label_id, l.path FROM label_sources s JOIN labels l ON l.id = s.label_id"
                " WHERE s.source = 'gmail' AND s.account = ? AND s.gmail_label_id IS NULL"
                " ORDER BY s.gmail_id_tried_at, l.path",
                (account,),
            ).fetchall()
            picked = [r for r in rows if str(r["path"]) not in RESERVED_LABEL_PATHS][:limit]
            self._conn.executemany(
                "UPDATE label_sources SET gmail_id_tried_at = ?"
                " WHERE source = 'gmail' AND account = ? AND source_label_id = ?",
                [(now, account, str(r["source_label_id"])) for r in picked],
            )
            known = self._known_gmail_label_ids_locked(account)
        return {"paths": [str(r["path"]) for r in picked], "known": known}

    def label_own_mail_sent(self, account: str) -> int:
        """Put every Gmail message the account itself sent in its Sent folder: Gmail's Sent is mail
        from the account's own address. A Gmail DRAFT is also from the account's own address but is
        not sent mail, so a message carrying the reserved Drafts label (set by the drafts sweep) is
        excluded -- a draft belongs in Drafts, never Sent -- and so is one that was a draft until lately
        (see gmail_ghost_candidates). Add-only, since sent mail stays sent.
        Returns how many messages gained it."""
        if "@" not in account:
            return 0  # no address to match: a blank sender must not read as the account's own
        with self._tx():
            label_id = self._label_id_locked("Sent")
            if label_id is None:
                return 0
            drafts_id = self._label_id_locked("Drafts")
            self._conn.because("ingest")
            return self._conn.execute(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id)"
                " SELECT message_id, ? FROM messages"
                " WHERE account = ? AND source = 'gmail' AND LOWER(from_address) = LOWER(?) AND former_draft = 0"
                " AND message_id NOT IN (SELECT message_id FROM message_labels WHERE label_id = ?)",
                (label_id, account, account, drafts_id if drafts_id is not None else -1),
            ).rowcount

    def set_drafts_truth(
        self,
        account: str,
        source: str,
        seen_ids: set[str],
        floor: str | None = None,
    ) -> tuple[int, int]:
        """Authoritative membership of the reserved Drafts folder from a COMPLETE #search/in:draft
        page-through. The seen ids ARE that account's current Gmail drafts: within the window
        ``floor``, link exactly those rows to the Drafts label and unlink every OTHER in-window row
        of this account from it -- a draft sent or discarded in Gmail leaves the folder on the next
        sweep, and is remembered as a former draft until Gmail says what became of it. Drafts is a
        reserved folder label pre-registered with a gmail source, so (unlike set_label_truth, which
        refuses reserved paths) this owns it directly. An EMPTY confirmed set
        clears the folder (every draft gone). A draft that slipped into Sent (its own address) is
        pulled out of Sent as it is claimed here, so a message is never in both. Returns
        (added, removed). The caller gates on complete:true; floor is required."""
        if not floor:
            return (0, 0)
        label_id = self.label_id_by_path("Drafts")
        if label_id is None:
            return (0, 0)
        seen = {f"{source}:{i.split(':', 1)[1]}" if ":" in i else f"{source}:{i}" for i in seen_ids}
        with self._tx():
            self._conn.because("drafts read")
            self._conn.execute("CREATE TEMP TABLE IF NOT EXISTS _drafts_truth (mid TEXT PRIMARY KEY)")
            self._conn.execute("DELETE FROM _drafts_truth")
            if seen:
                self._conn.executemany("INSERT OR IGNORE INTO _drafts_truth (mid) VALUES (?)", [(m,) for m in seen])
            added = self._conn.execute(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id)"  # noqa: S608 -- recent_ts() is a fixed column/prefix fragment; every value is bound as a ? parameter
                " SELECT m.message_id, ? FROM messages m"
                " WHERE m.account = ? AND m.source = ?"
                f" AND {recent_ts('m.')} >= ?"
                " AND m.message_id IN (SELECT mid FROM _drafts_truth)",
                [label_id, account, source, floor],
            ).rowcount
            self._conn.execute(
                "UPDATE messages SET former_draft = message_id NOT IN (SELECT mid FROM _drafts_truth)"  # noqa: S608 -- recent_ts() is a fixed column/prefix fragment; every value is bound as a ? parameter
                f" WHERE account = ? AND source = ? AND {recent_ts()} >= ?"
                " AND message_id IN (SELECT message_id FROM message_labels WHERE label_id = ?)",
                (account, source, floor, label_id),
            )
            removed = self._conn.execute(
                "DELETE FROM message_labels WHERE label_id = ? AND message_id IN ("  # noqa: S608 -- recent_ts() is a fixed column/prefix fragment; every value is bound as a ? parameter
                " SELECT m.message_id FROM messages m"
                " WHERE m.account = ? AND m.source = ?"
                f" AND {recent_ts('m.')} >= ?"
                " AND m.message_id NOT IN (SELECT mid FROM _drafts_truth))",
                [label_id, account, source, floor],
            ).rowcount
            # A draft that reached Sent (both are from the account's own address) is pulled out of
            # Sent for exactly the ids claimed here, so Drafts and Sent never both hold a draft.
            # Scoped through ``messages`` by account, source and window exactly like the add/remove
            # above: the request's ids alone must never reach another account's rows, so an id that
            # is not this account's in-window gmail mail is ignored, not acted on.
            sent_id = self._label_id_locked("Sent")
            if sent_id is not None and seen:
                self._conn.execute(
                    "DELETE FROM message_labels WHERE label_id = ? AND message_id IN ("  # noqa: S608 -- recent_ts() is a fixed column/prefix fragment; every value is bound as a ? parameter
                    " SELECT m.message_id FROM messages m"
                    " WHERE m.account = ? AND m.source = ?"
                    f" AND {recent_ts('m.')} >= ?"
                    " AND m.message_id IN (SELECT mid FROM _drafts_truth))",
                    (sent_id, account, source, floor),
                )
            self._conn.execute("DELETE FROM _drafts_truth")
        return (added, removed)

    def apply_gmail_user_labels(
        self, account: str, labels_by_message: dict[str, list[str]], observed_at: str | None = None
    ) -> int:
        """Gmail's labels flowing back into Bento. ``labels_by_message`` maps a Gmail message id to
        the user-label ids ('^x_N') Gmail has on it, from a full inbox read. Each id with a known
        mapping for this account (label_sources.gmail_label_id) is a Bento label Gmail owns here: the
        message gains the ones Gmail has and loses the ones it no longer has. A label with no known
        id, a Bento-only label, and system folders/categories are never touched. A thread with a
        label change of Bento's own that Gmail hasn't confirmed is skipped (see ``intents``); a read begun at
        ``observed_at`` that shows each message it changed as Bento has it confirms it. While the @-label mirror is off
        or in dry run, the four @-triage labels are left alone too: Gmail still carries the ones Bento's
        filing rule stripped, and that rule wins until Scott turns the mirror live. Queues nothing: this
        is Gmail's truth, not a change to mirror. Returns how many labels were added or removed."""
        mirror = self.get_settings().get("gmail_label_mirror") or {}
        mirror_live = bool(mirror.get("enabled", True)) and mirror.get("dry_run", True) is False
        skipped_paths = RESERVED_LABEL_PATHS if mirror_live else RESERVED_LABEL_PATHS | set(ACTION_LABEL_PATHS)
        with self._tx():
            mapping = {
                str(row["gmail_label_id"]): int(row["label_id"])
                for row in self._conn.execute(
                    "SELECT s.gmail_label_id, s.label_id, l.path FROM label_sources s"
                    " JOIN labels l ON l.id = s.label_id"
                    " WHERE s.source = 'gmail' AND s.account = ? AND s.gmail_label_id IS NOT NULL",
                    (account,),
                )
                if str(row["path"]) not in skipped_paths
            }
            owned = set(mapping.values())
            began = read_began(observed_at)
            changed = 0
            differing: dict[str, tuple[str, set[int], set[int]]] = {}
            agreeing: set[str] = set()
            for message_id, gmail_ids in labels_by_message.items():
                row = self._conn.execute(
                    "SELECT thread_id FROM messages WHERE message_id = ? AND account = ? AND source = 'gmail'",
                    (message_id, account),
                ).fetchone()
                if row is None:
                    continue
                want = {mapping[g] for g in gmail_ids if g in mapping}
                have = owned & {
                    int(r["label_id"])
                    for r in self._conn.execute(
                        "SELECT label_id FROM message_labels WHERE message_id = ?", (message_id,)
                    )
                }
                if want == have:
                    agreeing.add(message_id)
                else:
                    differing[message_id] = (str(row["thread_id"]), want, have)
            self._confirm_labels_locked(began, agreeing)
            held = self._held_locked(began, *LABELLING)
            for message_id, (thread_id, want, have) in differing.items():
                if thread_id in held:
                    continue
                self._conn.because("label read")
                self._conn.executemany(
                    "INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)",
                    [(message_id, label_id) for label_id in want - have],
                )
                self._conn.executemany(
                    "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                    [(message_id, label_id) for label_id in have - want],
                )
                changed += len(want ^ have)
        return changed

    def _gmail_message_hexes(self, thread_hex: str) -> list[str]:
        """The Gmail message ids (legacy hex) Bento holds for one Gmail thread. Gmail applies a label
        change to the messages it names, so the extension sends every one of them."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT message_id FROM messages WHERE thread_id = ? AND message_id LIKE 'gmail:%'",
                (f"gmail:{thread_hex}",),
            ).fetchall()
        return sorted(str(row["message_id"])[len("gmail:") :] for row in rows)

    def record_label_mirror_dryrun(self, action_id: int, labels: list[str]) -> None:
        """Log what the Gmail @-label mirror WOULD have stripped for ``action_id`` (dry-run), so the
        Settings UI can show Scott recent cases before he turns it On. Resolves the account/thread from
        the action row; keeps only the most recent ~40 rows per account. No-op on an unknown id or no
        labels."""
        clean = [str(p) for p in labels if isinstance(p, str) and p]
        if not clean:
            return
        with self._tx() as now:
            act = self._conn.execute("SELECT account, thread_id FROM actions WHERE id = ?", (action_id,)).fetchone()
            if act is None:
                return
            account = str(act["account"])
            self._conn.execute(
                "INSERT INTO label_mirror_log (account, thread_id, labels, at) VALUES (?,?,?,?)",
                (account, str(act["thread_id"]), json.dumps(clean), now),
            )
            # Prune to the most recent 40 for this account.
            self._conn.execute(
                "DELETE FROM label_mirror_log WHERE account = ? AND id NOT IN ("
                " SELECT id FROM label_mirror_log WHERE account = ? ORDER BY id DESC LIMIT 40)",
                (account, account),
            )

    def recent_label_mirror(self, account: str, limit: int = 8) -> list[dict[str, Any]]:
        """The most recent dry-run @-label strip observations for ``account``, newest first, each
        with the thread's subject (for a readable "would strip @Read from <subject>" line)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT l.thread_id, l.labels, l.at,"
                " (SELECT subject FROM messages m WHERE m.thread_id = l.thread_id"
                "  AND m.subject != '' ORDER BY m.received_at DESC LIMIT 1) AS subject"
                " FROM label_mirror_log l WHERE l.account = ? ORDER BY l.id DESC LIMIT ?",
                (account, int(limit)),
            ).fetchall()
        return [
            {
                "thread_id": str(r["thread_id"]),
                "labels": json.loads(r["labels"] or "[]"),
                "at": str(r["at"]),
                "subject": str(r["subject"] or ""),
            }
            for r in rows
        ]

    #: The allow-listed verbs a Messages mirror probe may name -- the only controls the extension may ever
    #: actuate. A probe whose verb is anything else was REFUSED (an off-allow-list control, never clicked).
    _MESSAGES_MIRROR_VERBS: tuple[str, ...] = ("archive", "read", "unread")

    def _clean_mirror_probe(self, probe: dict[str, Any]) -> dict[str, Any]:
        """Keep only the content-free fields of a Messages mirror dry-run probe: the booleans the
        extension reported, the allow-listed verb its control's label matched (blank for a refused,
        off-allow-list control), the control's role, and a hash of the aria-label (never the label
        itself). A conversation name, number or message text is never stored."""
        verb = str(probe.get("verb") or "")
        return {
            "found": bool(probe.get("found")),
            "allowed": bool(probe.get("allowed")),
            "verb": verb if verb in self._MESSAGES_MIRROR_VERBS else "",
            "role": str(probe.get("role") or ""),
            "label_hash": str(probe.get("label_hash") or ""),
        }

    def record_messages_mirror_dryrun(self, action_id: int, probe: dict[str, Any]) -> None:
        """Log what the Messages archive/read mirror WOULD click for ``action_id`` (dry-run), so the
        Settings UI can show Scott (and Prime) what turning real clicks on would do. Resolves the
        account/thread from the action row; stores only the content-free probe (see _clean_mirror_probe);
        keeps the most recent ~40 rows per account. No-op on an unknown id."""
        clean = self._clean_mirror_probe(probe if isinstance(probe, dict) else {})
        with self._tx() as now:
            act = self._conn.execute("SELECT account, thread_id FROM actions WHERE id = ?", (action_id,)).fetchone()
            if act is None:
                return
            account = str(act["account"])
            self._conn.execute(
                "INSERT INTO messages_mirror_log (account, thread_id, probe, at) VALUES (?,?,?,?)",
                (account, str(act["thread_id"]), json.dumps(clean), now),
            )
            self._conn.execute(
                "DELETE FROM messages_mirror_log WHERE account = ? AND id NOT IN ("
                " SELECT id FROM messages_mirror_log WHERE account = ? ORDER BY id DESC LIMIT 40)",
                (account, account),
            )

    def note_messages_mirror_dryrun(
        self, action_id: int, probe: dict[str, Any], turn: int | None = None
    ) -> dict[str, Any] | None:
        """Record a Messages mirror dry-run probe AND keep its action queued, in one step. A dry-run
        probe is not an outcome: the extension found (or failed to find) the control it would click but
        did NOT click, so the action neither completes nor rolls back -- it goes back to 'queued' so the
        proof refreshes each cycle and, once Prime turns dry_run off, the same action is clicked for real.
        Attempts are NOT bumped, so a later real refusal still has its full retry budget. ``turn`` as in
        ``complete_action``. Returns a small summary, or None for an unknown id."""
        self.record_messages_mirror_dryrun(action_id, probe)
        with self._tx() as now:
            row = self._conn.execute(
                "SELECT action, thread_id, state, turn FROM actions WHERE id = ?", (action_id,)
            ).fetchone()
            if row is None:
                return None
            if not failure_counts(row, turn, "sent"):
                return self._late_report_locked(action_id, row, _DRY_RUN)
            # The probe repeats every cycle for as long as dry_run is on, so only the first of a run is logged.
            last = self._conn.execute(
                "SELECT error FROM action_attempts WHERE action_id = ? ORDER BY id DESC LIMIT 1", (action_id,)
            ).fetchone()
            if last is None or str(last["error"]) != _DRY_RUN:
                self._record_attempt_locked(action_id, "held", _DRY_RUN)
            self._conn.execute(
                "UPDATE actions SET state = 'queued', retry_after = '', updated_at = ? WHERE id = ?",
                (now, action_id),
            )
        return {"id": action_id, "state": "queued", "action": str(row["action"]), "thread_id": str(row["thread_id"])}

    def recent_messages_mirror(self, account: str, limit: int = 8) -> list[dict[str, Any]]:
        """The most recent Messages mirror dry-run probes for ``account``, newest first, each with the
        conversation's subject (for a readable "would archive <subject> via a menuitem" line in Settings)
        and the content-free probe. Local Settings only; the coarse /api/diag proof carries no subject."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT l.thread_id, l.probe, l.at,"
                " (SELECT subject FROM messages m WHERE m.thread_id = l.thread_id"
                "  AND m.subject != '' ORDER BY m.received_at DESC LIMIT 1) AS subject"
                " FROM messages_mirror_log l WHERE l.account = ? ORDER BY l.id DESC LIMIT ?",
                (account, int(limit)),
            ).fetchall()
        return [
            {
                "thread_id": str(r["thread_id"]),
                "probe": json.loads(r["probe"] or "{}"),
                "at": str(r["at"]),
                "subject": str(r["subject"] or ""),
            }
            for r in rows
        ]

    def backfill_local_mirror(self, source: str) -> int:
        """Replay to the platform every archive (and other mirror action) ``source`` recorded 'local' because
        its mirror was off or missing, once that mirror exists (a2893; generalizes backfill_messages_mirror off
        ``SourceDescriptor.mirror_actions``, naming no source). A 'local' row is one Bento applied locally but
        queued nothing -- the archive never reached the platform, so ``bring_back_places`` leaves it alone and
        this is what sends it. For each local action of ``source`` whose verb is mirrorable and whose
        conversation is still locatable, flip it to 'queued' so the extension mirrors it on the next long-poll.

        A one-shot migration with an idempotent guard: only state='local' rows are touched, so re-enabling the
        mirror (or running it again) never re-queues one already queued, sent or done, and there is nothing for
        Scott to see or confirm. Returns how many were re-queued; 0 for a source with no mirror actions."""
        descriptor = SOURCES.get(source)
        if descriptor is None or not descriptor.mirror_actions:
            return 0  # no native mirror (Slack, Gmail-chat): a local action has nothing to replay to
        mirror_actions = set(descriptor.mirror_actions)
        # The per-source conversation locator: only a row whose conversation is still findable can be mirrored;
        # a derived/stale id stays local. Any source without one has nothing locatable to replay.
        locators = {
            "messages": self._messages_thread_id,
            "messenger": self._messenger_thread_id,
            "linkedin": self._linkedin_thread_id,
        }
        locate = locators.get(source)
        if locate is None:
            return 0
        with self._tx() as now:
            # All local rows of this source; the mirrorable-verb filter is applied in Python so the SQL stays a
            # constant string (no dynamic IN list), and the id-locatable check reuses the locator. thread_id is
            # a trusted "<source>:…" fragment, bound as a parameter.
            rows = self._conn.execute(
                "SELECT id, action, thread_id FROM actions WHERE state = 'local' AND thread_id LIKE ?",
                (f"{source}:%",),
            ).fetchall()
            requeued = 0
            for row in rows:
                if str(row["action"]) not in mirror_actions:
                    continue  # a non-mirrored verb (star/relabel): leave it local
                if locate(str(row["thread_id"])) is None:
                    continue  # not a locatable conversation (a derived id); leave it local
                self._conn.execute(
                    "UPDATE actions SET state = 'queued', updated_at = ? WHERE id = ?",
                    (now, int(row["id"])),
                )
                requeued += 1
        return requeued

    def backfill_messages_mirror(self) -> int:
        """Messages' entry to the generalized local-mirror replay (a2893; see ``backfill_local_mirror``)."""
        return self.backfill_local_mirror("messages")

    def _late_report_locked(
        self, action_id: int, row: sqlite3.Row, said: str, labels: dict[str, dict[str, list[str]]] | None = None
    ) -> dict[str, Any]:
        """Log a report that came too late to change anything. Returns the action's summary as it stands. The caller
        holds the lock and commits."""
        self._record_attempt_locked(action_id, "late", said, labels)
        return {
            "id": action_id,
            "state": str(row["state"]),
            "action": str(row["action"]),
            "thread_id": str(row["thread_id"]),
        }

    def complete_action(
        self,
        action_id: int,
        ok: bool,
        error: str = "",
        labels: dict[str, dict[str, list[str]]] | None = None,
        turn: int | None = None,
    ) -> dict[str, Any] | None:
        """Record a mirrored action's outcome FROM Gmail. ``ok`` means it landed -> done; with an ``error`` too, it
        is settled though nothing changed there, and the result says so (a2916). Otherwise
        Gmail refused: put it back in the queue up to ACTION_MAX_ATTEMPTS tries, then roll Bento back
        from its undo snapshot and mark it failed, so Gmail's state wins. (For a tab that was never
        ready, so nothing was attempted, use ``hold_action_not_ready`` -- that is not a refusal.)
        ``labels`` is what Gmail showed before and after the try (see clean_label_ids).

        ``turn`` is the try the report is for (None from an extension too old to say). A try Bento stopped waiting
        for can still report: that it landed counts, however late, unless Bento has already rolled back or the action
        has since been given more to do. That it didn't land counts only from the try now out, or the second try,
        finding nothing left to do, would undo what the first one did (a2828).
        Returns a small summary, or None for an unknown id."""
        with self._tx() as now:
            row = self._conn.execute(
                "SELECT action, thread_id, undo, attempts, state, turn FROM actions WHERE id = ?", (action_id,)
            ).fetchone()
            if row is None:
                return None
            undo = json.loads(row["undo"] or "{}")
            did = int(row["turn"]) if turn is None else turn
            landed = str(row["state"]) not in ("done", "failed") and did > undo.get("merged_at_turn", -1)
            if not (landed if ok else failure_counts(row, turn, "sent")):
                return self._late_report_locked(action_id, row, error or "it landed" if ok else error, labels)
            landed_as = "not applied" if error else "done"
            outcome = landed_as if ok else "no report" if error == _NO_REPORT else "refused"
            gave_way = None if ok else self._gave_way_locked(action_id, row, now)
            if gave_way is not None:
                self._record_attempt_locked(action_id, outcome, error, labels)
                return gave_way
            attempts = int(row["attempts"]) + 1
            if ok:
                state, result = "done", error[:500]
            elif attempts < ACTION_MAX_ATTEMPTS:
                state, result = "queued", error[:500]
            else:
                state, result = "failed", error[:500]
                outcome = "rolled back"
            self._record_attempt_locked(action_id, outcome, error, labels)
            if state == "failed":
                self._conn.because(f"rollback of action {action_id}")
                self._rollback_locked(undo)
            # What the site hasn't applied, or can't show, leaves no read to wait for.
            waits = ok and not error and site_can_confirm(str(row["action"]), str(row["thread_id"]))
            # A refusal (or success) clears any transient backoff: the action is acted on now.
            self._conn.execute(
                "UPDATE actions SET state = ?, result = ?, attempts = ?, retry_after = '', updated_at = ?,"
                " landed_at = ?, settled_at = ? WHERE id = ?",
                (state, result, attempts, now, now if ok else "", now if ok and not waits else "", action_id),
            )
            if ok:
                self._settle_replaced_locked(action_id, row, now)
        return {
            "id": action_id,
            "state": state,
            "action": str(row["action"]),
            "thread_id": str(row["thread_id"]),
            "due": "",
        }

    def _settle_replaced_locked(self, action_id: int, row: sqlite3.Row, now: str) -> None:
        """Settle the older actions on the same matter now that this one has landed: what the site shows from here on
        is about this one. The caller holds the lock."""
        matter = next((verbs for verbs in self._MATTERS if str(row["action"]) in verbs), ())
        self._conn.execute(
            "UPDATE actions SET settled_at = ? WHERE thread_id = ? AND id < ? AND state = 'done' AND settled_at = ''"
            " AND action IN (SELECT value FROM json_each(?))",
            (now, str(row["thread_id"]), action_id, json.dumps(matter)),
        )

    def hold_action_not_ready(
        self,
        action_id: int,
        why: str = "",
        labels: dict[str, dict[str, list[str]]] | None = None,
        reported: bool = True,
        turn: int | None = None,
    ) -> dict[str, Any] | None:
        """Record that the account's tab was not ready, so the action's batch was never even
        attempted. Hold it pending with a backoff that grows each time, instead of spending one of
        its (terminal) refusal tries -- so a tab that is briefly not ready never bounces the mail
        back into the inbox. Give up only after ACTION_MAX_RETRIES holds, or once it has waited
        ACTION_RETRY_WINDOW -- measured from the FIRST hold (``held_since``), not from ``created_at``:
        an action can sit queued for hours behind a Messages-mirror transport hold (the mirror on
        dry_run, or no Messages tab open) without ever being attempted, and must not age-fail the
        moment it finally waits on a tab for the first time. Then roll Bento back and fail it with a
        reason the UI can show. ``why`` is what the page said it is waiting for, kept in place of the
        general reason when given, ``labels`` what Gmail showed (see clean_label_ids), and ``reported`` is false
        when the extension never answered at all. ``turn`` as in ``complete_action``. Returns a small summary, or
        None for an unknown id."""
        with self._tx() as now:
            now_dt = datetime.fromisoformat(now)
            row = self._conn.execute(
                "SELECT action, thread_id, undo, retries, held_since, state, turn FROM actions WHERE id = ?",
                (action_id,),
            ).fetchone()
            if row is None:
                return None
            if not failure_counts(row, turn, "sent"):
                return self._late_report_locked(action_id, row, why, labels)
            outcome = "held" if reported else "no report"
            gave_way = self._gave_way_locked(action_id, row, now)
            if gave_way is not None:
                self._record_attempt_locked(action_id, outcome, why, labels)
                return gave_way
            retries = int(row["retries"]) + 1
            # The window ages from the first hold. On the first hold held_since is '', so waiting
            # began now -- aged_out is False and an old action survives it.
            held_since = str(row["held_since"] or "") or now
            try:
                aged_out = (now_dt - datetime.fromisoformat(held_since)) > ACTION_RETRY_WINDOW
            except ValueError:
                aged_out = False
            # Name the tab for the action's own source: the hold handler is shared by every mirror, so a
            # Messenger (or Messages/Slack/LinkedIn) hold must not say "Gmail tab" (a2795 live-QE #12, a2888).
            # The source rides on the thread_id prefix ("messenger:<id>", etc.); plain Gmail thread ids have none.
            tid = str(row["thread_id"])
            tab = "Gmail"
            for prefix, label in (
                ("messenger:", "Messenger"),
                ("messages:", "Messages"),
                ("slack:", "Slack"),
                ("linkedin:", "LinkedIn"),
            ):
                if tid.startswith(prefix):
                    tab = label
                    break
            if retries >= ACTION_MAX_RETRIES or aged_out:
                state = "failed"
                result = f"gave up {why}" if why else f"{tab} tab wasn't ready after {retries} tries"
                retry_after = ""
                outcome = "rolled back"
            else:
                state = "queued"
                result = why or f"waiting for the {tab} tab to be ready"
                retry_after = (now_dt + _action_retry_backoff(retries)).isoformat()
            self._record_attempt_locked(action_id, outcome, result, labels)
            if state == "failed":
                self._conn.because(f"rollback of action {action_id}")
                self._rollback_locked(json.loads(row["undo"] or "{}"))
            self._conn.execute(
                "UPDATE actions SET state = ?, result = ?, retries = ?, retry_after = ?,"
                " held_since = ?, updated_at = ? WHERE id = ?",
                (state, result, retries, retry_after, held_since, now, action_id),
            )
        return {
            "id": action_id,
            "state": state,
            "action": str(row["action"]),
            "thread_id": str(row["thread_id"]),
            "due": retry_after,
        }

    def _delete_removed_labels_locked(self, undo: dict[str, Any], keys: tuple[tuple[str, str], ...]) -> None:
        """Rollback helper: take back the reserved folder labels an action had added. Each
        (path, undo-key) names a reserved label (Trash, Spam) and the undo list of the message ids it
        was placed on. The caller holds the lock."""
        for path, key in keys:
            label_id = self._label_id_locked(path)
            if label_id is None:
                continue
            for mid in undo.get(key, []):
                self._conn.execute(
                    "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                    (mid, label_id),
                )

    def _rollback_locked(self, undo: dict[str, Any]) -> None:  # noqa: C901 -- _rollback_locked inverts each action verb
        """Reverse a locally-applied action from its undo snapshot. The caller holds the lock."""
        now = datetime.now(UTC).isoformat()
        # A refused snooze/unsnooze: put the thread's snooze back exactly as it was before.
        restore = undo.get("snooze_restore")
        if restore:
            self._conn.execute("DELETE FROM snoozes WHERE thread_id = ?", (restore["thread_id"],))
            self._conn.executemany(
                "INSERT INTO snoozes (thread_id, until, created_at) VALUES (?,?,?)",
                [(restore["thread_id"], until, created) for until, created in restore["prior"]],
            )
        reasons = undo.get("inbox_reason") or {}  # only Undo has them: a refusal is a reason of its own
        for mid, val in (undo.get("in_inbox") or {}).items():
            self._conn.execute(
                "UPDATE messages SET in_inbox = ?, inbox_reason = ?, inbox_changed_at = ? WHERE message_id = ?",
                (int(val), reasons.get(mid, "rollback"), now, mid),
            )
        for mid, val in (undo.get("unread") or {}).items():
            self._conn.execute("UPDATE messages SET unread = ? WHERE message_id = ?", (int(val), mid))
        # A refused react/unreact: put the stored reaction pill back to its pre-queue value (batch 11).
        for mid, val in (undo.get("reactions_restore") or {}).items():
            self._conn.execute("UPDATE messages SET reactions = ? WHERE message_id = ?", (str(val), mid))
        # Restore the Slack Bento-local archive stamp a rolled-back archive had set.
        for mid, val in (undo.get("archived_at") or {}).items():
            self._conn.execute("UPDATE messages SET archived_at = ? WHERE message_id = ?", (str(val), mid))
        trash_id = self._label_id_locked("Trash")
        for mid, val in (undo.get("in_trash") or {}).items():
            self._conn.execute(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)"
                if val
                else "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                (mid, trash_id),
            )
        # Reserved folder labels a spam report (or a trash stored before ``in_trash``) had added come back off.
        self._delete_removed_labels_locked(undo, (("Trash", "removed_trash"), ("Spam", "removed_spam")))
        star_id = self._label_id_locked("Starred")
        if star_id is not None:
            for mid in undo.get("removed_star", []):
                self._conn.execute(
                    "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                    (mid, star_id),
                )
            for mid in undo.get("added_star", []):
                self._conn.execute(
                    "INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)",
                    (mid, star_id),
                )
        # Label paths per message: a failed relabel takes back the labels it added and gives back
        # the ones it removed; archiving (or the customer-label rule) re-adds the action labels it
        # stripped.
        add_back = "INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)"
        take_back = "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?"
        for key, sql in (
            ("added_labels", take_back),
            ("removed_labels", add_back),
            ("removed_action_labels", add_back),
        ):
            for path, mids in (undo.get(key) or {}).items():
                lid = self._label_id_locked(path)
                if lid is not None:
                    self._conn.executemany(sql, [(mid, lid) for mid in mids])

    def failed_actions_since(self, since: str) -> list[dict[str, Any]]:
        """Actions rolled back after a refusal at or after ``since`` (an ISO time), so the UI polls for new
        failures to toast without re-reporting old ones. By time, not id: an action fails long after a newer
        one was queued, and an id cursor stepped past it, so Scott was never told and his row stayed gone."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, action, thread_id, result FROM actions WHERE state = 'failed' AND updated_at >= ?"
                " ORDER BY updated_at ASC",
                (since,),
            ).fetchall()
        return [
            {
                "id": int(r["id"]),
                "action": str(r["action"]),
                "thread_id": str(r["thread_id"]),
                "result": str(r["result"]),
            }
            for r in rows
        ]

    def held_actions(self) -> list[dict[str, Any]]:
        """Actions the site should have by now and hasn't, oldest first, for the conversation each is on to say so.
        Those that were tried carry the reason, and one being tried again right now is still held. Those nobody
        came for in ACTION_PICKUP (no tab is open for the account, say) have none."""
        late = (datetime.now(UTC) - ACTION_PICKUP).isoformat()
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, action, thread_id, result, undo FROM actions WHERE state IN ('queued', 'sent')"
                " AND (held_since != '' OR (turn = 0 AND created_at < ?1 AND retry_after < ?1)) ORDER BY id ASC",
                (late,),
            ).fetchall()
        return [
            {
                "id": int(r["id"]),
                "action": str(r["action"]),
                "thread_id": str(r["thread_id"]),
                "reason": str(r["result"]),
                "emoji": str((json.loads(r["undo"] or "{}").get("react") or {}).get("emoji") or ""),
            }
            for r in rows
        ]

    def slack_accounts_with_reacts(self) -> list[str]:
        """The Slack workspaces with a reaction that may go out now."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT DISTINCT account FROM actions WHERE state = 'queued' AND action = 'react'"
                " AND thread_id LIKE 'slack:%' AND (retry_after = '' OR retry_after <= ?)",
                (datetime.now(UTC).isoformat(),),
            ).fetchall()
        return [str(r["account"]) for r in rows]

    def accounts_with_pending_actions(self) -> list[str]:
        """The distinct accounts that have at least one queued (not yet handed out) action, so
        the extension opens a background tab only where there is work to mirror. First, an action
        handed out longer than ACTION_REPORT_TIMEOUT ago with no report counts as a failed try,
        which requeues it (or, on the last try, rolls Bento back)."""
        cutoff = (datetime.now(UTC) - ACTION_REPORT_TIMEOUT).isoformat()
        with self._lock:
            unreported = self._conn.execute(
                "SELECT id, account, thread_id, turn FROM actions WHERE state = 'sent' AND updated_at < ?", (cutoff,)
            ).fetchall()
        for row in unreported:
            # A Messages mirror action handed out but never reported is a transport/timing miss (a dropped
            # tab reply, a probe that never finished), not a refusal: hold it back to 'queued' with a
            # backoff so it retries, rather than spending a terminal try toward failed-and-rolled-back.
            # A Slack mark or reaction is the same: the extension looks before it clicks, so twice is harmless.
            if str(row["account"]) == "messages" or str(row["thread_id"]).startswith("slack:"):
                self.hold_action_not_ready(int(row["id"]), reported=False, turn=int(row["turn"]))
            else:
                self.note_react_maybe_sent(int(row["id"]), True)
                self.complete_action(int(row["id"]), ok=False, error=_NO_REPORT, turn=int(row["turn"]))
        now = datetime.now(UTC).isoformat()
        with self._lock:
            rows = self._conn.execute(
                "SELECT DISTINCT account FROM actions WHERE state = 'queued' AND account != ''"
                " AND (retry_after = '' OR retry_after <= ?)",
                (now,),
            ).fetchall()
        return [str(r["account"]) for r in rows]
