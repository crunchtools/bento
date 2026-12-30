# SPDX-License-Identifier: AGPL-3.0-or-later
"""GmailDraftsMixin: the copy of an unsent Bento reply kept in Gmail's Drafts.

Bento writes the copy when Scott closes the editor and touches only copies it made itself, by the id it
gave them. Gmail stamps a draft with a new time on every edit, so a copy whose stamp is not one Bento set was
changed in Gmail: Gmail wins, and Bento leaves it alone from then on. Nothing here can send mail."""

from __future__ import annotations

import json
import secrets
import sqlite3
import time
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object


#: How many unconfirmed time stamps to remember for one copy.
_STAMPS_KEPT = 20
#: Gmail's own draft ids are random numbers of about this size.
_DRAFT_ID_BITS = 62
_NS_PER_MS = 1_000_000


def copied_words(draft: sqlite3.Row) -> str:
    """What a draft's Gmail copy carries, as stored with the copy: a copy is the draft's own only while this
    is the same for both, recipients included."""
    return json.dumps([str(draft[key]) for key in ("to_addr", "cc_addr", "subject", "body")])


class GmailDraftsMixin(_Base):
    """Which Bento drafts have a copy in Gmail, and what is still to be done to it."""

    def copy_draft_to_gmail(self, draft_id: int) -> bool:
        """Scott closed the editor on a draft: queue its text for Gmail's Drafts, or take the copy out when
        he emptied it. Only a reply to a real Gmail conversation is copied. A forward would need the
        original mail inside it, and a new message has no conversation to go in. Returns whether there is
        something for the extension to do."""
        with self._lock:
            draft = self._conn.execute(
                "SELECT account, gmail_thread_id, to_addr, cc_addr, subject, body FROM drafts WHERE id = ?"
                " AND source = 'gmail' AND kind IN ('reply', 'reply_all') AND state = 'draft'"
                " AND gmail_thread_id != ''",
                (draft_id,),
            ).fetchone()
            if draft is None:
                return False
            copy = self._conn.execute(
                "SELECT state, content FROM gmail_drafts WHERE draft_id = ?", (draft_id,)
            ).fetchone()
            if not str(draft["body"]).strip():
                self._drop_gmail_copy_locked(draft_id)
                self._conn.commit()
                return copy is not None
            content = copied_words(draft)
            if copy is None:
                # Gmail's own web client makes up a draft's id in this form, so Bento knows it before it writes.
                gmail_id = f"msg-a:r{secrets.randbits(_DRAFT_ID_BITS) + 1}"
                self._conn.execute(
                    "INSERT INTO gmail_drafts (draft_id, account, gmail_thread_id, gmail_id, content)"
                    " VALUES (?, ?, ?, ?, ?)",
                    (draft_id, str(draft["account"]), str(draft["gmail_thread_id"]), gmail_id, content),
                )
            elif str(copy["state"]) == "left" or (str(copy["state"]) == "saved" and str(copy["content"]) == content):
                return False
            else:
                self._conn.execute(
                    "UPDATE gmail_drafts SET state = 'save', content = ?, turn = turn + 1 WHERE draft_id = ?",
                    (content, draft_id),
                )
            self._conn.commit()
        return True

    def _drop_gmail_copy_locked(self, draft_id: int) -> None:
        """Bento's draft is gone (discarded, emptied or sent): queue its Gmail copy for discarding, unless
        Gmail's version won, which Bento no longer touches. The caller holds the lock and commits."""
        self._conn.execute("DELETE FROM gmail_drafts WHERE draft_id = ? AND state = 'left'", (draft_id,))
        self._conn.execute(
            "UPDATE gmail_drafts SET draft_id = NULL, state = 'discard', turn = turn + 1 WHERE draft_id = ?",
            (draft_id,),
        )

    def forget_gmail_copy(self, draft_id: int) -> None:
        """A send took the draft's Gmail copy out to make way for itself, and was then refused: closing the
        draft again makes a new copy."""
        with self._lock:
            self._drop_gmail_copy_locked(draft_id)
            self._conn.commit()

    def accounts_with_pending_gmail_drafts(self) -> list[str]:
        """Accounts with a copy to write or discard. A draft being sent is left alone."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT DISTINCT g.account FROM gmail_drafts g LEFT JOIN drafts d ON d.id = g.draft_id"
                " WHERE g.state = 'discard' OR (g.state = 'save' AND d.state = 'draft')"
            ).fetchall()
        return [str(row["account"]) for row in rows]

    def pending_gmail_drafts(self, account: str) -> list[dict[str, Any]]:
        """This account's copies to write or discard. ``stamp_ms`` is the time stamp to give the copy now, and
        ``known_ms`` every one Bento may have given it before: each is stored as it is handed out, so a write
        whose report got lost is still recognised as Bento's own. ``saved_ms`` is the last one confirmed."""
        stamp = time.time_ns() // _NS_PER_MS
        name = self.self_identity().get("name", "")
        pending = []
        with self._lock:
            rows = self._conn.execute(
                "SELECT g.* FROM gmail_drafts g LEFT JOIN drafts d ON d.id = g.draft_id WHERE g.account = ?"
                " AND (g.state = 'discard' OR (g.state = 'save' AND d.state = 'draft')) ORDER BY g.id",
                (account,),
            ).fetchall()
            for row in rows:
                tried = json.loads(row["tried_ms"])
                self._conn.execute(
                    "UPDATE gmail_drafts SET tried_ms = ? WHERE id = ?",
                    (json.dumps([*tried, stamp][-_STAMPS_KEPT:]), int(row["id"])),
                )
                to_addr, cc_addr, subject, body = json.loads(row["content"])
                pending.append(
                    {
                        "id": int(row["id"]),
                        "turn": int(row["turn"]),
                        "discard": str(row["state"]) == "discard",
                        "account": account,
                        "from_name": name,
                        "gmail_thread_id": str(row["gmail_thread_id"]),
                        "gmail_id": str(row["gmail_id"]),
                        "saved_ms": int(row["saved_ms"]),
                        "known_ms": [int(row["saved_ms"]), *tried],
                        "stamp_ms": stamp,
                        "to": to_addr,
                        "cc": cc_addr,
                        "subject": subject,
                        "body": body,
                    }
                )
            self._conn.commit()
        return pending

    def settle_gmail_draft(self, copy_id: int, turn: int, outcome: str, stamp_ms: int = 0) -> bool:
        """Record what became of one copy. ``saved``: Gmail holds it with ``stamp_ms``. ``discarded``: it is
        gone. ``left``: it was changed or removed in Gmail, so Bento never touches it again. ``failed``:
        Gmail's answer wasn't understood, so Bento stops until Scott next closes the draft. ``turn`` is the
        one handed out: an edit made since then stays queued. False for an unknown copy or outcome."""
        with self._lock:
            row = self._conn.execute("SELECT draft_id, turn FROM gmail_drafts WHERE id = ?", (copy_id,)).fetchone()
            if row is None or outcome not in ("saved", "discarded", "left", "failed"):
                return False
            if outcome == "saved":
                self._conn.execute(
                    "UPDATE gmail_drafts SET saved_ms = ?, tried_ms = '[]',"
                    " state = CASE WHEN turn = ? THEN 'saved' ELSE state END WHERE id = ?",
                    (stamp_ms, turn, copy_id),
                )
            elif outcome == "discarded" or row["draft_id"] is None:
                self._conn.execute("DELETE FROM gmail_drafts WHERE id = ?", (copy_id,))
            elif outcome == "left" or int(row["turn"]) == turn:
                self._conn.execute("UPDATE gmail_drafts SET state = ? WHERE id = ?", (outcome, copy_id))
            self._conn.commit()
        return True

    def gmail_copies(self, account: str) -> set[str]:
        """Gmail's ids of the drafts that are copies of Bento's own, which Bento lists already, so the
        drafts read must not bring them in a second time."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT gmail_id FROM gmail_drafts WHERE account = ? AND state IN ('save', 'saved', 'discard')",
                (account,),
            ).fetchall()
        return {str(row["gmail_id"]) for row in rows}
