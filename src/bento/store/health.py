# SPDX-License-Identifier: AGPL-3.0-or-later
"""HealthMixin: the ``source_health`` table -- per-source tab state, read/store times, and the
work waiting on each account (spec 003 §3.3, lane C S7-srv).

A row is keyed by (driver, url_key): the source id and the account URL the tab reduced to. The
extension reports tab state through :meth:`record_source_health`; the sync endpoints stamp the
read/store times through :meth:`stamp_source_read`. :meth:`source_health_view` folds in whether a
source has gone quiet (no read within its ``health_cadence_s``) and the queued/held/failed work
waiting on its account. Nothing here holds message content -- only state words, counts and times."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from bento.sources import SOURCES

if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object


@dataclass(frozen=True)
class SourceHealthReport:
    """One tab's health report, as :meth:`HealthMixin.record_source_health` stores it. The caller
    (the webserver) validates a request body into this; every field is a state word, count or the
    account's own URL -- never message content (spec 003 §5)."""

    driver: str
    url_key: str
    account: str = ""
    tab_state: str = ""
    answering: bool = False
    signed_in: str = ""
    duplicates: int = 0
    last_error: str = ""
    open_attempts: int = 0
    open_state: str = ""
    next_open_at: str = ""


def _age_seconds(ts: str, now: datetime) -> float | None:
    """Seconds between ``ts`` (ISO-8601, UTC assumed when naive) and ``now``; None when ``ts`` is
    empty or unparseable, so a missing read is handled by the caller rather than guessed."""
    if not ts:
        return None
    try:
        when = datetime.fromisoformat(ts)
    except ValueError:
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=UTC)
    return (now - when).total_seconds()


class HealthMixin(_Base):
    """The ``source_health`` table: record a tab report, stamp a read, and serve the view."""

    def record_source_health(self, report: SourceHealthReport) -> None:
        """Record one tab's health report, UPSERTing the (driver, url_key) row and stamping
        ``reported_at`` now. Leaves ``last_read_at`` / ``last_stored_at`` alone -- those belong to
        :meth:`stamp_source_read`, so a report never masquerades as a read."""
        # The server stamps last_answer_at whenever a report says the tab is answering, so the view carries
        # how long a tab has been quiet without the extension having to track it. A report that is not
        # answering leaves the previous answer time alone (spec 003 §3.3, a2976).
        with self._tx() as now:
            answered_at = now if report.answering else ""
            self._conn.execute(
                "INSERT INTO source_health"
                " (driver, url_key, account, tab_state, answering, signed_in, duplicates, reported_at,"
                " last_answer_at, last_error, open_attempts, open_state, next_open_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)"
                " ON CONFLICT(driver, url_key) DO UPDATE SET"
                " account = excluded.account, tab_state = excluded.tab_state, answering = excluded.answering,"
                " signed_in = excluded.signed_in, duplicates = excluded.duplicates,"
                " reported_at = excluded.reported_at, last_error = excluded.last_error,"
                " last_answer_at = CASE WHEN excluded.answering THEN excluded.last_answer_at"
                " ELSE source_health.last_answer_at END,"
                " open_attempts = excluded.open_attempts, open_state = excluded.open_state,"
                " next_open_at = excluded.next_open_at",
                (
                    report.driver,
                    report.url_key,
                    report.account,
                    report.tab_state,
                    int(report.answering),
                    report.signed_in,
                    int(report.duplicates),
                    now,
                    answered_at,
                    report.last_error,
                    int(report.open_attempts),
                    report.open_state,
                    report.next_open_at,
                ),
            )

    def stamp_source_read(self, account_address: str, *, stored: bool) -> None:
        """Stamp that a read for ``account_address`` just finished: ``last_read_at`` now, and
        ``last_stored_at`` too when ``stored`` (a batch stored >= 1 row). The row is keyed on the
        account's current ``url`` (the url_key, '' allowed so an early read is not lost) and its
        ``kind`` (the driver), UPSERTed if the tab has not reported yet. Does nothing for an
        account Bento does not know."""
        address = (account_address or "").strip()
        if not address:
            return
        with self._tx() as now:
            row = self._conn.execute("SELECT kind, url FROM accounts WHERE address = ?", (address,)).fetchone()
            if row is None:
                return
            driver = str(row["kind"])
            url_key = str(row["url"] or "")
            # ``stored`` stamps last_stored_at alongside last_read_at; a bare read leaves it untouched.
            stored_at = now if stored else ""
            self._conn.execute(
                "INSERT INTO source_health (driver, url_key, account, last_read_at, last_stored_at)"
                " VALUES (?, ?, ?, ?, ?)"
                " ON CONFLICT(driver, url_key) DO UPDATE SET account = excluded.account,"
                " last_read_at = excluded.last_read_at,"
                " last_stored_at = CASE WHEN ? != '' THEN excluded.last_stored_at"
                " ELSE source_health.last_stored_at END",
                (driver, url_key, address, now, stored_at, stored_at),
            )

    def reset_source_open(self, driver: str, url_key: str) -> None:
        """Clear a source's auto-open backoff -- a human pressed "Open a tab", so a "gave up" source is
        tried again from idle (spec 003 §3.6). A no-op when no row exists yet."""
        with self._tx():
            self._conn.execute(
                "UPDATE source_health SET open_attempts = 0, open_state = 'idle', next_open_at = ''"
                " WHERE driver = ? AND url_key = ?",
                (driver, url_key),
            )

    def source_health_view(self) -> list[dict[str, object]]:
        """Every ``source_health`` row as a dict of all its columns plus ``quiet`` (no read within
        the driver's ``health_cadence_s`` -- True when there has been no read at all, False for an
        unknown driver whose cadence is unknowable) and the ``queued`` / ``held`` / ``failed`` work
        waiting on the row's account (0 when the account is still '')."""
        now = datetime.now(UTC)
        with self._lock:
            rows = self._conn.execute("SELECT * FROM source_health").fetchall()
            action_rows = self._conn.execute(
                "SELECT account,"
                " SUM(CASE WHEN state IN ('queued','sent') THEN 1 ELSE 0 END) AS queued,"
                " SUM(CASE WHEN state = 'queued' AND held_since != '' THEN 1 ELSE 0 END) AS held,"
                " SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) AS failed"
                " FROM actions GROUP BY account"
            ).fetchall()
            draft_rows = self._conn.execute(
                "SELECT account, COUNT(*) AS failed FROM drafts WHERE state = 'failed' GROUP BY account"
            ).fetchall()
        actions_by = {str(r["account"]): r for r in action_rows}
        drafts_failed_by = {str(r["account"]): int(r["failed"]) for r in draft_rows}
        view: list[dict[str, object]] = []
        for row in rows:
            driver = str(row["driver"])
            account = str(row["account"])
            entry: dict[str, object] = dict(row)
            entry["answering"] = bool(row["answering"])
            entry["quiet"] = self._is_quiet(driver, str(row["last_read_at"]), now)
            action = actions_by.get(account)
            entry["queued"] = int(action["queued"]) if account and action else 0
            entry["held"] = int(action["held"]) if account and action else 0
            failed_actions = int(action["failed"]) if account and action else 0
            entry["failed"] = failed_actions + (drafts_failed_by.get(account, 0) if account else 0)
            view.append(entry)
        return view

    @staticmethod
    def _is_quiet(driver: str, last_read_at: str, now: datetime) -> bool:
        """Whether a source has gone quiet: no read within its cadence. An unknown driver has no
        cadence to judge against, so it is never quiet; no read at all is always quiet."""
        descriptor = SOURCES.get(driver)
        if descriptor is None:
            return False
        age = _age_seconds(last_read_at, now)
        return age is None or age > descriptor.health_cadence_s
