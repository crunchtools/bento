# SPDX-License-Identifier: AGPL-3.0-or-later
"""DraftsMixin: drafts and the outgoing-send queue."""

from __future__ import annotations

import json
import re
import secrets
import sqlite3
from collections.abc import Callable
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from bento.sources import SOURCES
from bento.sources._contract import new_people_ids, new_phone_number

from ._constants import _SEND_TOKEN_BYTES, SEND_REPORT_TIMEOUT
from ._rows import failure_counts
from .gmail_drafts import copied_words

if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object

# The "where to check" clause for a send that failed without a confirmation, keyed by source: each tells
# Scott where that client's Sent/history lives. Any other source falls back to Gmail's.
_RESEND_HINT: dict[str, str] = {
    "gmail": "check Gmail's Sent folder before retrying",
    "slack": "check Slack before retrying",
    "messages": "check Google Messages before retrying",
    "messenger": "check Messenger before retrying",
    "linkedin": "check LinkedIn before retrying",
}
# Matches the trailing "check … before retrying" hint on any no-confirmation failure, so it can be
# re-derived for the draft's actual source. Genuine send errors (a guard miss, "composer not cleared")
# never end this way, so they are left untouched.
_RESEND_HINT_RE = re.compile(r"check .*before retrying\.?$")
# How an extension too old to report ``maybe_sent`` ends the reason when a send may have gone out.
_MAYBE_SENT_RE = re.compile(r"check .*before (retrying|sending again|trying again)\.?$")


def _resend_result(result: str, source: str) -> str:
    """Re-derive a failed draft's "where to check" hint from its source, so a Slack draft never shows a
    Gmail hint left over from before the text was source-aware (Prime live-QE). The reason that precedes
    the hint is kept verbatim; only the trailing hint clause is corrected."""
    m = _RESEND_HINT_RE.search(result)
    if m is None:
        return result
    return result[: m.start()] + _RESEND_HINT.get(source, _RESEND_HINT["gmail"])


class DraftsMixin(_Base):
    """Draft records and the outgoing-send queue."""

    # --- Drafts (outbound; sent only by Scott's button) -------------------------------
    # send_draft is the SINGLE path that can mark a draft for sending, and it requires a one-time
    # token armed by the user's Send click. No other method flips a draft to 'queued'. "Draft with
    # AI" only writes body/subject via update_draft; it can never send.

    _DRAFT_KINDS: tuple[str, ...] = ("reply", "reply_all", "forward", "compose")
    #: The sources a draft can carry. Stored as-is so the sender routes by it (the extension's
    #: drainSends picks the Gmail/Slack/Messages path from the draft's source); an unknown source
    #: falls back to gmail. Coercing every non-slack source to gmail stamped Messages drafts 'gmail'
    #: and sent them down the wrong path (a2807).
    _DRAFT_SOURCES: tuple[str, ...] = ("gmail", "slack", "messages", "messenger", "linkedin")
    _DRAFT_FIELDS: tuple[str, ...] = (
        "account",
        "source",
        "thread_id",
        "to_addr",
        "cc_addr",
        "subject",
        "body",
        "slack_channel",
        "slack_conv_id",
        "reply_to_message_id",
    )

    def create_draft(  # noqa: PLR0913, PLR0917 -- create_draft carries the full compose/reply field set
        self,
        account: str,
        source: str,
        kind: str,
        thread_id: str = "",
        gmail_thread_id: str = "",
        slack_channel: str = "",
        slack_conv_id: str = "",
        to_addr: str = "",
        cc_addr: str = "",
        subject: str = "",
        body: str = "",
        reply_to_message_id: str = "",
    ) -> dict[str, Any]:
        """Create a draft and return it. ``kind`` and ``source`` are each coerced to a known value
        (an unknown ``source`` falls back to gmail), so a Messages/Messenger draft keeps its own
        source and is routed to the right sender rather than down the Gmail path. Opening a Gmail
        reply/reply all/forward on a conversation that already has an unsent draft of that same kind
        resumes that draft rather than minting a duplicate (a2821): every reply control opens a draft
        the instant it is clicked, so without this a conversation opened more than once would leave
        orphan drafts behind. A new message (no thread) is always its own draft, and so is every chat
        reply: it is created only as it is sent, so two quick replies sharing a draft would lose the
        first's words."""
        kind = kind if kind in self._DRAFT_KINDS else "compose"
        source = source if source in self._DRAFT_SOURCES else "gmail"
        if source == "gmail" and thread_id and kind in ("reply", "reply_all", "forward"):
            with self._lock:
                # Resume only a CLEAN draft. A failed send is also state='draft' but carries a result (its error),
                # and one that may have gone out says so: each must keep its own row, or the next reply would
                # overwrite its words and Retry would send the new ones. An armed draft is excluded too.
                row = self._conn.execute(
                    "SELECT id FROM drafts WHERE thread_id = ? AND kind = ? AND state = 'draft'"
                    " AND result = '' AND maybe_sent = 0 AND send_token = '' ORDER BY updated_at DESC, id DESC LIMIT 1",
                    (thread_id, kind),
                ).fetchone()
            if row is not None:
                existing = self.get_draft(row["id"])
                if existing is not None:
                    return existing
        with self._tx() as now:
            taken = self._conn.execute("INSERT INTO draft_ids DEFAULT VALUES").lastrowid
            self._conn.execute("DELETE FROM draft_ids")
            cur = self._conn.execute(
                "INSERT INTO drafts (id, account, source, kind, thread_id, gmail_thread_id,"
                " slack_channel, slack_conv_id, to_addr, cc_addr, subject, body, reply_to_message_id,"
                " state, created_at, updated_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'draft', ?, ?)",
                (
                    taken,
                    account,
                    source,
                    kind,
                    thread_id,
                    gmail_thread_id,
                    slack_channel,
                    slack_conv_id,
                    to_addr,
                    cc_addr,
                    subject,
                    body,
                    reply_to_message_id,
                    now,
                    now,
                ),
            )
            draft_id = cur.lastrowid
            if draft_id is None:  # INSERT always sets lastrowid
                raise RuntimeError("inserting the draft did not set a rowid")
        result = self.get_draft(draft_id)
        if result is None:  # unreachable: just inserted
            raise RuntimeError("draft vanished after insert")
        return result

    def get_draft(self, draft_id: int) -> dict[str, Any] | None:
        """The draft as a dict (see ``_draft_dict`` for its shape), or None when ``draft_id`` is unknown."""
        with self._lock:
            row = self._conn.execute("SELECT * FROM drafts WHERE id = ?", (draft_id,)).fetchone()
        return self._draft_dict(row) if row is not None else None

    def update_draft(self, draft_id: int, **fields: object) -> dict[str, Any] | None:
        """Autosave editable fields (account/to/cc/subject/body/slack_channel). Never touches
        state or the send token, so a save can never send. Returns the updated draft, None for an unknown
        one, or {"refused": ...} once it is on its way: what goes out is what he pressed Send on."""
        sets = {k: v for k, v in fields.items() if k in self._DRAFT_FIELDS and v is not None}
        with self._tx() as now:
            row = self._conn.execute("SELECT state FROM drafts WHERE id = ?", (draft_id,)).fetchone()
            if row is None:
                return None
            if row["state"] != "draft":
                return {"refused": f"draft is {row['state']}, not editable"}
            if sets:
                assignments = ", ".join(f"{k} = ?" for k in sets)
                # Editing clears any prior send-failure note, so it stops being reported as a failure.
                self._conn.execute(
                    f"UPDATE drafts SET {assignments}, result = '', updated_at = ?"  # noqa: S608
                    " WHERE id = ?",
                    [*[str(v) for v in sets.values()], now, draft_id],
                )
        return self.get_draft(draft_id)

    def failed_sends_since(self, since: str) -> list[dict[str, Any]]:
        """Drafts whose send failed (back to 'draft' with a reason) and were touched after
        ``since`` -- so the UI polls for new send failures to toast, without re-reporting old ones
        or ones Scott has since edited (editing clears the reason)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM drafts WHERE state = 'draft' AND result != '' AND updated_at > ?"
                " ORDER BY updated_at ASC",
                (since,),
            ).fetchall()
        return [self._draft_dict(r) for r in rows]

    def list_drafts(self) -> list[dict[str, Any]]:
        """Drafts that need Scott, newest first: a send waiting to go out or being sent, one that
        failed back to a draft, or an unsent draft with text in it. A reply opened and closed without
        a word typed is left out, as are sent ones."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM drafts WHERE state != 'sent'"
                " AND (TRIM(body) != '' OR state != 'draft' OR result != '')"
                " ORDER BY updated_at DESC LIMIT 50"
            ).fetchall()
        return [self._draft_dict(r) for r in rows]

    def unqueue_draft(self, draft_id: int) -> dict[str, Any] | None:
        """Stop a send that is still waiting to go out: it goes back to an editable draft. A send the
        extension has already taken ('sending') can't be stopped. Returns the draft, or None."""
        with self._tx() as now:
            self._conn.execute(
                "UPDATE drafts SET state = 'draft', result = '', updated_at = ? WHERE id = ? AND state = 'queued'",
                (now, draft_id),
            )
        return self.get_draft(draft_id)

    def delete_draft(self, draft_id: int) -> bool:
        """Delete the draft; True if a row was removed, False if ``draft_id`` was already gone or is being sent
        right now, when deleting it would only lose the record of a message that still goes out."""
        with self._tx():
            cur = self._conn.execute("DELETE FROM drafts WHERE id = ? AND state != 'sending'", (draft_id,))
            if cur.rowcount:
                self._drop_gmail_copy_locked(draft_id)
        return cur.rowcount > 0

    def arm_draft(self, draft_id: int, confirm_resend: bool = False) -> str | None:
        """Issue a one-time send token for a draft (the Send button calls this on click, then
        calls send_draft with it). Returns the token, or None if the draft is gone or not a
        draft, or may have gone out already and Scott hasn't said to send it anyway (``confirm_resend``).
        Re-arming replaces any prior unused token."""
        token = secrets.token_urlsafe(_SEND_TOKEN_BYTES)
        with self._tx() as now:
            cur = self._conn.execute(
                "UPDATE drafts SET send_token = ?, updated_at = ? WHERE id = ? AND state = 'draft'"
                " AND (maybe_sent = 0 OR ?)",
                (token, now, draft_id, confirm_resend),
            )
        return token if cur.rowcount > 0 else None

    def send_draft(
        self,
        draft_id: int,
        token: str,
        *,
        verify_new_people: Callable[[str, str, list[str]], bool] | None = None,
    ) -> dict[str, Any] | None:
        """THE SINGLE SEND PATH. Queue a draft for the extension to send, but ONLY when ``token``
        matches the one armed by the user's Send click (and is non-empty, and the draft is still a
        draft). Consumes the token so it can't be replayed. Returns the queued draft, None if the
        draft doesn't exist, or {"refused": ...} when the token is missing/wrong. No other method
        sets state to 'queued'.

        ``verify_new_people(account, source_id, ids)`` -> True only when every picked new-person id was
        returned by that account's own people search for the source; the webserver passes it so a send
        to a people-search pick is authorised against the server-side results, not the id's syntax alone
        (gatehouse). Without it, an unverified new-person pick falls through to the requires_picker guard
        and is refused."""
        with self._tx() as now:
            row = self._conn.execute(
                "SELECT state, send_token, source, thread_id, slack_channel, kind, account FROM drafts WHERE id = ?",
                (draft_id,),
            ).fetchone()
            if row is None:
                return None
            if row["state"] != "draft":
                return {"refused": f"draft is {row['state']}, not sendable"}
            stored = str(row["send_token"])
            if not stored or not token or not secrets.compare_digest(stored, token):
                return {"refused": "missing or invalid send token"}
            # Each source's send guard, declared in its descriptor and run here on the single
            # send path: LinkedIn and Slack must name an existing conversation, and (new in S3)
            # a Google Messages send must name one too -- the server making the check the
            # extension already makes. Same strings, same refusals; no guard is loosened (A2/A4).
            descriptor = SOURCES.get(str(row["source"]))
            guard = descriptor.send_refusal if descriptor is not None else None
            refusal = guard(row) if guard is not None else None
            if refusal:
                return {"refused": refusal}
            # A picker-source compose or forward chose its conversation from the ones Bento already holds, so
            # beyond the descriptor's format guard its thread id must name a real stored conversation: a
            # well-formed but stale or forged picked id names nothing here, so refuse rather than send into the
            # void or the wrong conversation (S3b, gatehouse). A chat forward is a compose into the picked
            # target, so it is guarded the same way -- and here, not only at create, because a draft is
            # PATCHable (a2850 S20, gatehouse #137). A reply is already anchored to the thread it answers, and
            # the empty-id / channel-only cases stay with the descriptor's own guard above.
            tid = str(row["thread_id"])
            # People picked from the service's own people search have no conversation here yet: the extension
            # writes only to the people with those ids, shown under the names Scott picked (a2869, a2937). Nor has
            # a phone number he typed: the extension sends only once the service shows that number back (a2911).
            people = new_people_ids(tid, descriptor.id) if descriptor is not None else None
            # A people-search pick is authorised only when the service's own search for this account and
            # source actually returned those ids: a well-formed <source>:new:<id> that the id's syntax alone
            # would pass is refused unless ``verify_new_people`` confirms it, so a forged or guessed profile
            # id can't send (gatehouse).
            picked = (
                descriptor is not None
                and row["kind"] == "compose"
                and (
                    (
                        descriptor.picker_people_search
                        and people is not None
                        and (descriptor.picker_people_group or len(people) == 1)
                        and verify_new_people is not None
                        and verify_new_people(str(row["account"]), descriptor.id, people)
                    )
                    or (descriptor.picker_new_from_number and new_phone_number(tid, descriptor.id) is not None)
                )
            )
            if (
                not picked
                and descriptor is not None
                and descriptor.requires_picker
                and row["kind"] in ("compose", "forward")
                and tid
            ):
                known = self._conn.execute(
                    "SELECT 1 FROM messages WHERE thread_id = ? AND source = ? LIMIT 1",
                    (tid, str(row["source"])),
                ).fetchone()
                if known is None:
                    return {"refused": "pick a conversation Bento already knows"}
            self._conn.execute(
                "UPDATE drafts SET state = 'queued', send_token = '', result = '', updated_at = ? WHERE id = ?",
                (now, draft_id),
            )
        return self.get_draft(draft_id)

    def pending_sends(self, account: str) -> list[dict[str, Any]]:
        """Queued drafts for one account, marked 'sending' as handed to the extension so the same
        draft isn't sent twice. ``gmail_copy``: Gmail holds a copy of this draft exactly as it is now.
        ``gmail_copy_held``: the copy as Bento last saved it, so the extension can tell it from anything else.
        ``turn``: which hand-out this is, for the report to name. A Google Messages one also says how that
        conversation was last listed, to find it by once it is archived or deleted there (a2916)."""
        with self._tx() as now:
            rows = self._conn.execute(
                "SELECT * FROM drafts WHERE state = 'queued' AND account = ? ORDER BY id ASC",
                (account,),
            ).fetchall()
            ids = [int(r["id"]) for r in rows]
            self._conn.executemany(
                "UPDATE drafts SET state = 'sending', turn = turn + 1, updated_at = ? WHERE id = ?",
                [(now, i) for i in ids],
            )
            copies = {
                int(r["draft_id"]): r
                for r in self._conn.execute(
                    "SELECT draft_id, gmail_id, content, saved_ms FROM gmail_drafts"
                    " WHERE state = 'saved' AND draft_id IS NOT NULL"
                )
            }
        sends = []
        for row in rows:
            copy = copies.get(int(row["id"]))
            held = None
            if copy is not None:
                words = zip(("to", "cc", "subject", "body"), json.loads(copy["content"]), strict=True)
                held = {"id": str(copy["gmail_id"]), "saved_ms": int(copy["saved_ms"]), **dict(words)}
            same = copy is not None and str(copy["content"]) == copied_words(row)
            send = {**self._draft_dict(row), "turn": int(row["turn"]) + 1, "gmail_copy": same, "gmail_copy_held": held}
            if self._messages_thread_id(send["thread_id"]) is not None:
                send.update(self._messages_list_line(send["thread_id"]))
            sends.append(send)
        return sends

    def complete_send(
        self, draft_id: int, ok: bool | None, error: str = "", turn: int | None = None
    ) -> dict[str, Any] | None:
        """Record a send outcome: 'sent' on success, or back to 'draft' with the error on failure
        so Scott can retry. ``turn`` is the try the report is for (None from an extension too old to say). It
        went out, however late the report: that also stops a retry still waiting. A failure counts only from
        the try now out. ``ok`` is None when nobody could tell: it may have gone out, so the draft can't be sent
        again until Scott says so. Returns the draft, or None for an unknown id."""
        with self._tx() as now:
            row = self._conn.execute("SELECT state, turn FROM drafts WHERE id = ?", (draft_id,)).fetchone()
            if row is None:
                return None
            if ok:
                self._conn.execute(
                    "UPDATE drafts SET state = 'sent', result = '', maybe_sent = 0, updated_at = ? WHERE id = ?",
                    (now, draft_id),
                )
                self._drop_gmail_copy_locked(draft_id)
            elif failure_counts(row, turn, "sending"):
                self._conn.execute(
                    "UPDATE drafts SET state = 'draft', result = ?, maybe_sent = ?, updated_at = ? WHERE id = ?",
                    (
                        error[:500] or ("no confirmation" if ok is None else ""),
                        ok is None or bool(_MAYBE_SENT_RE.search(error)),
                        now,
                        draft_id,
                    ),
                )
        return self.get_draft(draft_id)

    def requeue_send(self, draft_id: int, waiting_on: str = "", turn: int | None = None) -> dict[str, Any] | None:
        """Put a draft the extension took but did not try to send back in the queue, with no failure
        recorded: the Gmail tab was in Scott's view or had his own compose open, so it waits for a
        better moment, kept in ``result`` so Scott can see what it waits on. Only a draft still
        'sending' in that same ``turn`` moves. Returns the draft, or None if unknown."""
        with self._tx() as now:
            self._conn.execute(
                "UPDATE drafts SET state = 'queued', result = ?, updated_at = ? WHERE id = ? AND state = 'sending'"
                " AND turn = COALESCE(?, turn)",
                (waiting_on, now, draft_id, turn),
            )
        return self.get_draft(draft_id)

    def accounts_with_pending_sends(self) -> list[str]:
        """Accounts with a queued send, so the extension opens a tab only where there's a send. First,
        a send handed out longer than SEND_REPORT_TIMEOUT ago with no report fails back to a draft,
        telling Scott where to check before retrying."""
        cutoff = (datetime.now(UTC) - SEND_REPORT_TIMEOUT).isoformat()
        default_hint = "no report from the extension; check whether it was sent before retrying"
        with self._tx() as now:
            # Fail each stale send back to a draft with its own source's retry hint, read from the
            # registry so no source is named here (S11). Grouped by the sources present among the stale
            # sends -- one write per source at most, not one per row. An unknown source gets the generic hint.
            stale_sources = self._conn.execute(
                "SELECT DISTINCT source FROM drafts WHERE state = 'sending' AND updated_at < ?",
                (cutoff,),
            ).fetchall()
            for row in stale_sources:
                source = str(row["source"])
                descriptor = SOURCES.get(source)
                hint = descriptor.send_retry_hint if descriptor is not None else default_hint
                self._conn.execute(
                    "UPDATE drafts SET state = 'draft', maybe_sent = 1, updated_at = ?, result = ? "
                    "WHERE state = 'sending' AND updated_at < ? AND source = ?",
                    (now, hint, cutoff, source),
                )
            rows = self._conn.execute(
                "SELECT DISTINCT account FROM drafts WHERE state = 'queued' AND account != ''"
            ).fetchall()
        return [str(r["account"]) for r in rows]

    @staticmethod
    def _draft_dict(row: sqlite3.Row) -> dict[str, Any]:
        """A draft row as an API dict. The send token is NEVER included in output."""
        return {
            "id": int(row["id"]),
            "account": str(row["account"]),
            "source": str(row["source"]),
            "kind": str(row["kind"]),
            "thread_id": str(row["thread_id"]),
            "gmail_thread_id": str(row["gmail_thread_id"]),
            "slack_channel": str(row["slack_channel"]),
            "slack_conv_id": str(row["slack_conv_id"]),
            "to": str(row["to_addr"]),
            "cc": str(row["cc_addr"]),
            "subject": str(row["subject"]),
            "body": str(row["body"]),
            "reply_to_message_id": str(row["reply_to_message_id"]),
            "state": str(row["state"]),
            "result": _resend_result(str(row["result"]), str(row["source"])),
            "maybe_sent": bool(row["maybe_sent"]),
            "updated_at": str(row["updated_at"]),
        }
