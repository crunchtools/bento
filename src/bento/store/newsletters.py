# SPDX-License-Identifier: AGPL-3.0-or-later
"""NewslettersMixin: per-account newsletter mode, digests, and nuggets."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object


class NewslettersMixin(_Base):
    """Per-account newsletter sender mode, digests, and nugget bookkeeping."""

    # ---- newsletter nuggets --------------------------------------------------

    def newsletter_sender_mode(self, account: str, sender: str) -> str:
        """Scott's override for this sender on this account: 'on', 'off', or '' (auto-detect)."""
        with self._lock:
            row = self._conn.execute(
                "SELECT mode FROM newsletter_senders WHERE account = ? AND sender = ?",
                (account, sender.strip().lower()),
            ).fetchone()
        return "" if row is None else str(row["mode"])

    def set_newsletter_sender_mode(self, account: str, sender: str, mode: str) -> None:
        """Force this sender's mail on this account to be ('on') or not be ('off') a newsletter, or
        '' to go back to auto-detection. A changed answer drops a 'not a newsletter' mark so the
        message is looked at again."""
        sender = sender.strip().lower()
        with self._tx():
            self._conn.execute("DELETE FROM newsletter_senders WHERE account = ? AND sender = ?", (account, sender))
            if mode in ("on", "off"):
                self._conn.execute(
                    "INSERT INTO newsletter_senders (account, sender, mode) VALUES (?, ?, ?)", (account, sender, mode)
                )
            self._conn.execute(
                "DELETE FROM newsletter_digests WHERE status = 'not_newsletter' AND message_id IN"
                " (SELECT message_id FROM messages WHERE account = ? AND LOWER(from_address) = ?)",
                (account, sender),
            )

    def newsletter_digest(self, message_id: str) -> dict[str, Any] | None:
        """A message's cached newsletter digest with its nuggets, or None when there is none yet."""
        with self._lock:
            row = self._conn.execute("SELECT * FROM newsletter_digests WHERE message_id = ?", (message_id,)).fetchone()
            if row is None:
                return None
            nuggets = self._conn.execute(
                "SELECT * FROM newsletter_nuggets WHERE message_id = ? ORDER BY id", (message_id,)
            ).fetchall()
        return {
            "status": str(row["status"]),
            "summary": str(row["summary"]),
            "note": str(row["note"]),
            "created_at": str(row["created_at"]),
            "nuggets": [
                {
                    "id": int(n["id"]),
                    "text": str(n["text"]),
                    "why": str(n["why"]),
                    "memory_ref": str(n["memory_ref"]),
                    "saved_at": str(n["saved_at"]),
                    "undone_at": str(n["undone_at"]),
                    "error": str(n["error"]),
                    "url": str(n["url"]),
                }
                for n in nuggets
            ],
        }

    def save_newsletter_digest(self, message_id: str, account: str, digest: dict[str, Any]) -> None:
        """Cache a newsletter digest (replacing any earlier one): ``digest`` carries status ('done' or
        'not_newsletter'), summary, note and nuggets, each nugget with what became of it -- its
        memory_ref and saved_at, or the error it wasn't saved for."""
        status = str(digest.get("status", "done"))
        summary = str(digest.get("summary", ""))
        note = str(digest.get("note", ""))
        nuggets = digest.get("nuggets") or []
        with self._tx() as now:
            self._conn.execute("DELETE FROM newsletter_nuggets WHERE message_id = ?", (message_id,))
            self._conn.execute(
                "INSERT OR REPLACE INTO newsletter_digests (message_id, account, status, summary, note, created_at)"
                " VALUES (?,?,?,?,?,?)",
                (message_id, account, status, summary, note, now),
            )
            self._conn.executemany(
                "INSERT INTO newsletter_nuggets"
                " (message_id, account, text, why, memory_ref, saved_at, error, url, memory_text, tags)"
                " VALUES (?,?,?,?,?,?,?,?,?,?)",
                [
                    (
                        message_id,
                        account,
                        n["text"],
                        n.get("why", ""),
                        n.get("memory_ref", ""),
                        n.get("saved_at", ""),
                        n.get("error", ""),
                        n.get("url", ""),
                        n.get("memory_text", ""),
                        json.dumps(n.get("tags", [])),
                    )
                    for n in nuggets
                ],
            )

    def newsletter_nugget(self, nugget_id: int) -> dict[str, Any] | None:
        """One nugget's account, save state and what a save stores, or None if there is no such nugget.
        It is saved when it has saved_at and no later undone_at."""
        fields = ("account", "text", "why", "memory_ref", "saved_at", "undone_at", "url", "memory_text")
        with self._lock:
            rows = self._conn.execute(
                "SELECT account, text, why, memory_ref, saved_at, undone_at, url, memory_text, tags"
                " FROM newsletter_nuggets WHERE id = ?",
                (nugget_id,),
            ).fetchall()
        return next(({**{k: str(r[k]) for k in fields}, "tags": json.loads(r["tags"] or "[]")} for r in rows), None)

    def mark_nugget_saved(self, nugget_id: int, saved: dict[str, Any]) -> None:
        """Record that a nugget was saved to its memory server (again, if it had been unsaved), with
        the article URL and text it was saved with."""
        with self._tx():
            self._conn.execute(
                "UPDATE newsletter_nuggets SET memory_ref = ?, saved_at = ?, url = ?, memory_text = ?,"
                " undone_at = '', error = '' WHERE id = ?",
                (saved["memory_ref"], saved["saved_at"], saved["url"], saved["memory_text"], nugget_id),
            )

    def mark_nugget_undone(self, nugget_id: int) -> None:
        """Record that a nugget was deleted from its memory server."""
        with self._tx() as now:
            self._conn.execute("UPDATE newsletter_nuggets SET undone_at = ? WHERE id = ?", (now, nugget_id))

    def newsletter_candidates(self, limit: int = 4) -> list[dict[str, str]]:
        """Gmail messages that may be newsletters to digest in the background: dated after their
        account turned nuggets on, with real source (not Bento's composed shell) and a body, and not
        yet digested or checked. Never older mail -- that is digested only when Scott opens it."""
        with self._lock:
            rows = self._conn.execute(
                # Dates and ids first, off the index: the bodies and source are read only for what is left.
                "WITH fresh AS MATERIALIZED (SELECT m.message_id FROM accounts a CROSS JOIN messages m"
                " ON m.account = a.address WHERE a.newsletter_enabled_at != ''"
                " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= a.newsletter_enabled_at"
                " AND m.message_id NOT IN (SELECT message_id FROM newsletter_digests))"
                " SELECT m.message_id, m.account, m.from_address, m.subject, m.date_raw, m.body_text, m.body_html,"
                " m.eml FROM fresh CROSS JOIN messages m ON m.message_id = fresh.message_id"
                " WHERE m.source = 'gmail' AND TRIM(m.body_text) != '' AND m.eml NOT LIKE '%X-Bento-Source:%'"
                " ORDER BY COALESCE(NULLIF(m.ts_utc, ''), m.received_at) DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [{k: str(v) for k, v in dict(row).items()} for row in rows]
