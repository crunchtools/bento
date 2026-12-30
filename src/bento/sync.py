# SPDX-License-Identifier: AGPL-3.0-or-later
"""Coordinates a phone-initiated sync with a browser extension, through the container.

The phone's web client cannot talk to the browser extension directly, so a Refresh on
the phone is routed through the container. The extension holds an open long-poll
(``wait_for_request``); a Refresh (``request_sync``) wakes it, the extension scrapes and
ingests, and ``note_ingest`` lets the waiting Refresh return as soon as fresh mail lands.
Everything is one ``threading.Condition`` shared by the HTTP worker threads.

The honesty the design asks for comes from reporting ``connected`` (is any extension
parked right now?) and ``synced`` (did a fresh ingest actually arrive?), so the web
client can say "updated just now" versus "no browser connected".
"""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from datetime import UTC, datetime

# How long an extension long-poll parks before returning "nothing to do" and re-polling.
WAIT_FOR_REQUEST_TIMEOUT = 25.0
# How long a phone Refresh waits for the extension to scrape and ingest before giving up.
REQUEST_SYNC_TIMEOUT = 8.0


@dataclass(frozen=True)
class SyncResult:
    """The outcome of a phone Refresh."""

    connected: bool
    synced: bool
    last_sync: str | None
    # The extension acknowledged the refresh (it woke and finished a scrape), whether or not
    # fresh mail landed. ``synced`` means new mail actually arrived; ``responded`` means the
    # browser answered -- so "nothing new" reads as up-to-date, not "didn't respond".
    responded: bool = False


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


class SyncCoordinator:
    """Rendezvous between the phone's Refresh and the browser extension's long-poll."""

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._waiters = 0  # extension long-polls parked right now
        self._request_gen = 0  # bumped on each Refresh, to wake parked long-polls
        self._alarms: list[float] = []  # monotonic times to wake a long-poll at (see poke_in)
        self._ingest_count = 0  # bumped on each ingest, to release a waiting Refresh
        self._handled_count = 0  # bumped when the extension acks a sync (even with no new mail)
        self._last_sync: str | None = None

    def note_ingest(self) -> None:
        """Record that messages just landed and release anyone waiting on a sync."""
        with self._cond:
            self._last_sync = _now_iso()
            self._ingest_count += 1
            self._cond.notify_all()

    def note_sync_handled(self) -> None:
        """The extension finished a refresh-triggered scrape, even if nothing new arrived.
        Releases a waiting Refresh so "nothing new" reads as up-to-date, not "didn't respond"."""
        with self._cond:
            self._handled_count += 1
            self._cond.notify_all()

    def poke(self) -> bool:
        """Wake any parked extension long-poll without waiting for a result. Used to nudge the
        extension to pull queued actions (archive/star/...) promptly rather than at its next
        poll. Returns whether any extension was parked to receive it."""
        with self._cond:
            connected = self._waiters > 0
            self._request_gen += 1
            self._cond.notify_all()
            return connected

    def poke_in(self, seconds: float) -> None:
        """Wake a parked long-poll in ``seconds``, for an action that may only go out then. When none is parked at
        that moment, the next one returns at once, so the wake is never lost between two polls."""
        with self._cond:
            now = time.monotonic()
            missed = [at for at in self._alarms if at <= now][:1]  # one wake is enough, however many went by
            self._alarms = [*missed, *(at for at in self._alarms if at > now), now + seconds]
            self._cond.notify_all()  # a parked poll may have to wake sooner than it planned

    def _ring_locked(self) -> None:
        """Wake every parked long-poll if an alarm has come due. The caller holds the condition."""
        now = time.monotonic()
        if any(at <= now for at in self._alarms):
            self._alarms = [at for at in self._alarms if at > now]
            self._request_gen += 1
            self._cond.notify_all()

    def wait_for_request(self, timeout: float = WAIT_FOR_REQUEST_TIMEOUT) -> bool:
        """The extension's long-poll: park until a Refresh is requested or ``timeout``
        elapses. Returns True if a sync was requested (the extension should scrape now)."""
        with self._cond:
            self._waiters += 1
            self._cond.notify_all()  # 'connected' just became true
            start_gen = self._request_gen
            give_up = time.monotonic() + timeout
            try:
                while True:
                    self._ring_locked()
                    left = give_up - time.monotonic()
                    if self._request_gen != start_gen or left <= 0:
                        return self._request_gen != start_gen
                    self._cond.wait(min([left, *(max(0.0, at - time.monotonic()) for at in self._alarms)]))
            finally:
                self._waiters -= 1
                self._cond.notify_all()  # 'connected' may have become false

    def request_sync(self, timeout: float = REQUEST_SYNC_TIMEOUT) -> SyncResult:
        """The phone's Refresh: wake the extension and wait for it to finish a scrape. Returns
        as soon as fresh mail lands OR the extension acks it handled the sync (nothing new)."""
        with self._cond:
            if self._waiters == 0:
                return SyncResult(connected=False, synced=False, last_sync=self._last_sync)
            before_ingest = self._ingest_count
            before_handled = self._handled_count
            self._request_gen += 1
            self._cond.notify_all()  # wake the parked long-poll(s)
            responded = self._cond.wait_for(
                lambda: self._ingest_count > before_ingest or self._handled_count > before_handled,
                timeout=timeout,
            )
            synced = self._ingest_count > before_ingest
            return SyncResult(connected=True, synced=synced, last_sync=self._last_sync, responded=responded)

    def status(self) -> SyncResult:
        """A non-blocking snapshot for the web client's freshness line."""
        with self._cond:
            return SyncResult(connected=self._waiters > 0, synced=False, last_sync=self._last_sync)
