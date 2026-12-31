# SPDX-License-Identifier: AGPL-3.0-or-later
"""AccountsMixin: settings and per-account records."""

from __future__ import annotations

import copy
import json
import logging
import sqlite3
from typing import TYPE_CHECKING, Any

from bento.eml import DEFAULT_SOURCE, KNOWN_SOURCES
from bento.sources import fixed_account_url

from ._constants import _UNSET, ACCOUNT_COLORS, DEFAULT_SETTINGS, SLACK_DEFAULT_LOOKBACK_DAYS
from ._rows import Account, _deep_merge
from ._search_index import forget_deleted
from .history import ACCOUNT_REMOVED

log = logging.getLogger("bento.store")
if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object


class AccountsMixin(_Base):
    """The settings blob and per-account records: CRUD, enablement, and counts."""

    def get_settings(self) -> dict[str, Any]:
        """The settings object, the stored overrides merged onto the current defaults so
        a row written before a key existed still reports that key's default."""
        with self._lock:
            row = self._conn.execute("SELECT data FROM settings WHERE id = 1").fetchone()
        if row is None:
            return copy.deepcopy(DEFAULT_SETTINGS)
        try:
            stored = json.loads(row["data"])
        except (ValueError, TypeError):
            return copy.deepcopy(DEFAULT_SETTINGS)
        if not isinstance(stored, dict):
            return copy.deepcopy(DEFAULT_SETTINGS)
        return _deep_merge(DEFAULT_SETTINGS, stored)

    def update_settings(self, partial: dict[str, Any]) -> dict[str, Any]:
        """Merge ``partial`` onto the current settings, persist, and return the full
        object. A nested partial (``{"model": {"project": "p"}}``) leaves siblings be."""
        merged = _deep_merge(self.get_settings(), partial)
        with self._tx():
            self._conn.execute(
                "INSERT INTO settings (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
                (json.dumps(merged),),
            )
        return merged

    # ---- accounts -----------------------------------------------------------

    def _row_to_account(self, row: sqlite3.Row) -> Account:
        keys = row.keys()
        lookback = row["lookback_days"] if "lookback_days" in keys else None
        default_tab = row["default_tab"] if "default_tab" in keys else ""
        summarizer_model = row["summarizer_model"] if "summarizer_model" in keys else ""
        drafter_model = row["drafter_model"] if "drafter_model" in keys else ""
        status = row["status"] if "status" in keys else "approved"
        memory_server = json.loads(row["memory_server"]) if "memory_server" in keys and row["memory_server"] else None
        newsletter_enabled_at = row["newsletter_enabled_at"] if "newsletter_enabled_at" in keys else ""
        url = row["url"] if "url" in keys else ""
        return Account(
            id=int(row["id"]),
            kind=str(row["kind"]),
            address=str(row["address"]),
            display_name=str(row["display_name"]),
            color=str(row["color"]),
            enabled=bool(row["enabled"]),
            lookback_days=None if lookback is None else int(lookback),
            default_tab=str(default_tab or ""),
            summarizer_model=str(summarizer_model or ""),
            drafter_model=str(drafter_model or ""),
            status=str(status or "approved"),
            memory_server=memory_server if isinstance(memory_server, dict) else None,
            newsletter_enabled_at=str(newsletter_enabled_at or ""),
            url=str(url or ""),
        )

    def upsert_account(self, kind: str, address: str, display_name: str = "") -> None:
        """Record that an account has been detected. Idempotent: a known address is left as
        is (keeping Scott's enabled/name/colour choices, and a dismissal, so a dismissed account is
        never re-prompted); a new one is inserted PENDING and disabled -- it stores nothing until
        Scott approves it -- with a colour assigned round-robin from the palette and a display
        name: the one the source supplied (Slack's workspace name), else the address local part.
        A blank address is ignored (e.g. a Slack scrape with no workspace yet)."""
        address = (address or "").strip()
        if not address:
            return
        with self._tx():
            existing = self._conn.execute("SELECT 1 FROM accounts WHERE address = ?", (address,)).fetchone()
            if existing is not None:
                return
            count = self._conn.execute("SELECT COUNT(*) AS n FROM accounts").fetchone()["n"]
            color = ACCOUNT_COLORS[int(count) % len(ACCOUNT_COLORS)]
            display = (display_name or "").strip() or (address.split("@")[0] if "@" in address else address)
            resolved_kind = kind if kind in KNOWN_SOURCES else DEFAULT_SOURCE
            # Slack workspaces and the Messages / Messenger / LinkedIn accounts default to a 14-day
            # lookback; Gmail inherits the global default (NULL).
            lookback = (
                SLACK_DEFAULT_LOOKBACK_DAYS if resolved_kind in ("slack", "messages", "messenger", "linkedin") else None
            )
            # Single-URL drivers know their page at once; gmail/slack learn it from the first tab ('').
            url = fixed_account_url(resolved_kind)
            self._conn.execute(
                "INSERT INTO accounts (kind, address, display_name, color, enabled, lookback_days, status, url)"
                " VALUES (?,?,?,?,0,?,'pending',?)",
                (resolved_kind, address, display, color, lookback, url),
            )

    def list_accounts(self, status: str = "approved") -> list[Account]:
        """The accounts in ``status`` -- by default the approved ones, the only accounts the nav,
        folders and Settings treat as real; 'pending' lists those awaiting Scott's approval --
        enabled first, then by display name."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, kind, address, display_name, color, enabled, lookback_days, default_tab,"
                " summarizer_model, drafter_model, status, memory_server, newsletter_enabled_at, url"
                " FROM accounts WHERE status = ?"
                " ORDER BY enabled DESC, display_name COLLATE NOCASE, address",
                (status,),
            ).fetchall()
        return [self._row_to_account(row) for row in rows]

    def get_account(self, address: str) -> Account | None:
        """The account for ``address``, or None if it isn't detected yet. Used to read the per-account
        model overrides when summarising/drafting."""
        with self._lock:
            row = self._conn.execute(
                "SELECT id, kind, address, display_name, color, enabled, lookback_days, default_tab,"
                " summarizer_model, drafter_model, status, memory_server, newsletter_enabled_at, url"
                " FROM accounts WHERE address = ?",
                ((address or "").strip(),),
            ).fetchone()
        return None if row is None else self._row_to_account(row)

    def get_account_by_id(self, account_id: int) -> Account | None:
        """The account with this primary-key id, or None if there is no such account. Used by the
        web-UI source controls, which address an account by its id."""
        with self._lock:
            row = self._conn.execute(
                "SELECT id, kind, address, display_name, color, enabled, lookback_days, default_tab,"
                " summarizer_model, drafter_model, status, memory_server, newsletter_enabled_at, url"
                " FROM accounts WHERE id = ?",
                (account_id,),
            ).fetchone()
        return None if row is None else self._row_to_account(row)

    def effective_lookback_days(self, address: str, default_days: int) -> int:
        """The window (in days) that governs an account: its own lookback_days override when set,
        else ``default_days`` (the global sync_window_days). 0 means all mail."""
        with self._lock:
            row = self._conn.execute(
                "SELECT lookback_days FROM accounts WHERE address = ?", ((address or "").strip(),)
            ).fetchone()
        if row is None or row["lookback_days"] is None:
            return default_days
        return int(row["lookback_days"])

    def is_account_enabled(self, address: str) -> bool:
        """Whether this account should be synced: only an approved, enabled account. An unknown,
        pending or dismissed address returns False, so nothing is stored for it."""
        with self._lock:
            row = self._conn.execute(
                "SELECT enabled, status FROM accounts WHERE address = ?", ((address or "").strip(),)
            ).fetchone()
        return row is not None and bool(row["enabled"]) and row["status"] == "approved"

    def enabled_account_addresses(self) -> list[str]:
        """The addresses of enabled accounts (for All inboxes and the nav filter)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT address FROM accounts WHERE enabled = 1 AND status = 'approved'"
            ).fetchall()
        return [str(row["address"]) for row in rows]

    def self_identity(self) -> dict[str, str]:
        """Scott's own name and address, read from his SENT Gmail: the most common ``from_name`` /
        ``from_address`` among Gmail messages he sent from one of his own Gmail account addresses.
        The web app uses this for the initial on his own-message avatars, because an account's
        ``display_name`` is an account LABEL ("Personal Gmail"), never a person's name. ``name`` is ""
        when he has no sent Gmail with a name yet; ``address`` then falls back to a Gmail account
        address so the "username" source and the name-fallback still resolve."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT from_name AS name, from_address AS addr, COUNT(*) AS n FROM messages"
                " WHERE source = 'gmail'"
                "   AND from_address IN (SELECT address FROM accounts WHERE kind = 'gmail')"
                " GROUP BY from_name, from_address ORDER BY n DESC, from_name DESC"
            ).fetchall()
        # Prefer the most common own-sent sender that actually carries a human name.
        for row in rows:
            name = str(row["name"] or "").strip()
            if name:
                return {"name": name, "address": str(row["addr"] or "").strip()}
        # No sent name anywhere: the most common own-sent address, else any Gmail account address.
        for row in rows:
            addr = str(row["addr"] or "").strip()
            if addr:
                return {"name": "", "address": addr}
        with self._lock:
            acct = self._conn.execute(
                "SELECT address FROM accounts WHERE kind = 'gmail' ORDER BY id LIMIT 1"
            ).fetchone()
        return {"name": "", "address": str(acct["address"]).strip() if acct else ""}

    def message_counts_by_account(self) -> dict[str, int]:
        """Messages Bento holds per account address, so deleting an account can say what it removes."""
        with self._lock:
            rows = self._conn.execute("SELECT account, COUNT(*) AS n FROM messages GROUP BY account").fetchall()
        return {str(row["account"]): int(row["n"]) for row in rows}

    def unread_counts_by_account(self) -> dict[str, int]:
        """Unread inbox conversations per account address: distinct threads in the inbox with at
        least one unread message. Drives the per-account count the nav shows next to each account.
        Accounts with none are absent from the map (the nav treats a miss as 0)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT account, COUNT(DISTINCT thread_id) AS n FROM messages"
                " WHERE in_inbox = 1 AND unread = 1 AND thread_id NOT IN"
                " (SELECT thread_id FROM snoozes WHERE until > strftime('%Y-%m-%dT%H:%M:%S', 'now'))"
                " GROUP BY account"
            ).fetchall()
        return {str(row["account"]): int(row["n"]) for row in rows}

    def update_account(  # noqa: PLR0913, PLR0917 -- update_account mirrors each settable account column as its own param
        self,
        account_id: int,
        enabled: bool | None = None,
        display_name: str | None = None,
        color: str | None = None,
        lookback_days: object = _UNSET,
        default_tab: str | None = None,
        summarizer_model: str | None = None,
        drafter_model: str | None = None,
        status: str | None = None,
        memory_server: object = _UNSET,
        newsletter_enabled_at: str | None = None,
        url: str | None = None,
    ) -> Account | None:
        """Update an account's enabled/name/colour/lookback/default_tab/model overrides (only the
        fields given), returning the updated row or None if there is no such account. ``lookback_days``
        uses a sentinel because None is a meaningful value there (inherit the global default); pass an
        int, or None to clear the override, or leave it unset to not touch it. ``default_tab`` is '' to
        inherit the per-source default, 'summary'/'original' to pin it, or None to leave it untouched.
        ``summarizer_model``/``drafter_model`` are '' to use the provider default, a model id to pin it,
        or None to leave untouched; the caller validates the id against the account's provider.
        ``status`` is 'approved'/'pending'/'dismissed' or None to leave it; the caller pairs approval
        with enabling the account. ``memory_server`` (sentinel, like lookback_days) is a validated
        config dict, or None to use the Bento default. ``newsletter_enabled_at`` is an ISO stamp to
        turn newsletter nuggets on from then, '' to turn them off, or None to leave it. ``url`` is the
        page the account syncs from (spec 003 §4.2), '' to clear it back to unlearned, or None to leave
        it; the caller validates it against the driver's pattern before passing it here."""
        changes: dict[str, object] = {
            column: value
            for column, value in (
                ("enabled", None if enabled is None else int(enabled)),
                ("display_name", display_name),
                ("color", color),
                ("default_tab", default_tab),
                ("summarizer_model", summarizer_model),
                ("drafter_model", drafter_model),
                ("status", status),
                ("newsletter_enabled_at", newsletter_enabled_at),
                ("url", url),
            )
            if value is not None
        }
        if lookback_days is not _UNSET:
            changes["lookback_days"] = lookback_days if isinstance(lookback_days, int) else None
        if memory_server is not _UNSET:
            changes["memory_server"] = None if memory_server is None else json.dumps(memory_server)
        sets = [f"{column} = ?" for column in changes]
        params = list(changes.values())
        with self._tx():
            if sets:
                params.append(account_id)
                self._conn.execute(
                    "UPDATE accounts SET " + ", ".join(sets) + " WHERE id = ?",  # noqa: S608
                    params,
                )
            row = self._conn.execute(
                "SELECT id, kind, address, display_name, color, enabled, lookback_days, default_tab,"
                " summarizer_model, drafter_model, status, memory_server, newsletter_enabled_at, url"
                " FROM accounts WHERE id = ?",
                (account_id,),
            ).fetchone()
        return None if row is None else self._row_to_account(row)

    def learn_account_url(self, address: str, url: str) -> bool:
        """Record the page a Gmail or Slack account syncs from, learned from the first tab that
        identifies as that account (spec 003 §3.5). Writes only onto an empty ``url`` -- so a value set
        at migration (the single-URL drivers) or already learned is never overwritten -- and ignores a
        blank ``url``. Returns True when it set the column. The caller has already matched the tab to
        this account, so the URL is trusted; the driver-pattern check guards the user-facing PATCH."""
        address = (address or "").strip()
        url = (url or "").strip()
        if not address or not url:
            return False
        with self._tx():
            cur = self._conn.execute("UPDATE accounts SET url = ? WHERE address = ? AND url = ''", (url, address))
        return cur.rowcount > 0

    def delete_account(self, account_id: int) -> dict[str, int] | None:
        """Delete an account and everything Bento holds for it, in one transaction: its messages
        (with their labels, full-text rows and history), actions and their tries, drafts, label-mirror log, source-label
        mappings, the snoozes and enumeration attempts of its threads, and the account row. Nothing
        outbound: Gmail and Slack are untouched. Bento-owned labels stay (other accounts may use
        them). A thread id another account also holds keeps its snooze. Returns the rows removed per
        table, or None if there is no such account."""
        with self._tx():
            row = self._conn.execute("SELECT address FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if row is None:
                return None
            address = str(row["address"])
            # Child rows first, keyed off messages, then the messages themselves. messages_fts is
            # kept in sync by hand (no triggers), so its rows are deleted explicitly here too. The
            # thread-keyed tables lose only threads this account alone holds (the EXCEPT).
            statements = (
                (
                    "message_labels",
                    "DELETE FROM message_labels WHERE message_id IN"
                    " (SELECT message_id FROM messages WHERE account = ?)",
                    (address,),
                ),
                (
                    "messages_fts",
                    "DELETE FROM messages_fts WHERE message_id IN (SELECT message_id FROM messages WHERE account = ?)",
                    (address,),
                ),
                (
                    "snoozes",
                    "DELETE FROM snoozes WHERE thread_id IN (SELECT thread_id FROM messages WHERE account = ?"
                    " EXCEPT SELECT thread_id FROM messages WHERE account != ?)",
                    (address, address),
                ),
                (
                    "enum_attempts",
                    "DELETE FROM enum_attempts WHERE thread_id IN (SELECT thread_id FROM messages WHERE account = ?"
                    " EXCEPT SELECT thread_id FROM messages WHERE account != ?)",
                    (address, address),
                ),
                ("messages", "DELETE FROM messages WHERE account = ?", (address,)),
                ("actions", "DELETE FROM actions WHERE account = ?", (address,)),
                ("message_history", "DELETE FROM message_history WHERE account = ?", (address,)),
                ("action_attempts", "DELETE FROM action_attempts WHERE account = ?", (address,)),
                ("drafts", "DELETE FROM drafts WHERE account = ?", (address,)),
                ("gmail_drafts", "DELETE FROM gmail_drafts WHERE account = ?", (address,)),
                ("label_mirror_log", "DELETE FROM label_mirror_log WHERE account = ?", (address,)),
                ("label_sources", "DELETE FROM label_sources WHERE account = ?", (address,)),
                ("newsletter_digests", "DELETE FROM newsletter_digests WHERE account = ?", (address,)),
                ("newsletter_nuggets", "DELETE FROM newsletter_nuggets WHERE account = ?", (address,)),
                ("newsletter_senders", "DELETE FROM newsletter_senders WHERE account = ?", (address,)),
                ("accounts", "DELETE FROM accounts WHERE id = ?", (account_id,)),
            )
            removed: dict[str, int] = {}
            self._conn.because(ACCOUNT_REMOVED)
            for table, sql, params in statements:
                removed[table] = self._conn.execute(sql, params).rowcount
            if self._fts:
                forget_deleted(self._conn)
        log.info("store: deleted account %s (%d messages)", address, removed["messages"])
        return removed
