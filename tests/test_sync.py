# SPDX-License-Identifier: AGPL-3.0-or-later
"""The sync coordinator: phone Refresh rendezvous with the extension long-poll."""

from __future__ import annotations

import threading
import time

from bento.sync import SyncCoordinator


def test_request_sync_reports_no_browser_when_none_parked() -> None:
    coordinator = SyncCoordinator()
    result = coordinator.request_sync(timeout=0.1)
    assert result.connected is False
    assert result.synced is False


def test_wait_for_request_times_out_to_false() -> None:
    assert SyncCoordinator().wait_for_request(timeout=0.05) is False


def test_status_tracks_last_sync() -> None:
    coordinator = SyncCoordinator()
    assert coordinator.status().last_sync is None
    coordinator.note_ingest()
    assert coordinator.status().last_sync is not None


def test_refresh_round_trip_wakes_extension_and_waits_for_ingest() -> None:
    coordinator = SyncCoordinator()

    def extension() -> None:
        if coordinator.wait_for_request(timeout=2.0):
            coordinator.note_ingest()  # the extension scraped and ingested

    worker = threading.Thread(target=extension)
    worker.start()
    # Wait until the extension's long-poll is actually parked (connected).
    deadline = time.monotonic() + 2.0
    while not coordinator.status().connected and time.monotonic() < deadline:
        time.sleep(0.01)
    assert coordinator.status().connected is True

    result = coordinator.request_sync(timeout=2.0)
    worker.join(timeout=2.0)
    assert result.connected is True
    assert result.synced is True
    assert result.last_sync is not None


def _await_connected(coordinator: SyncCoordinator, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while not coordinator.status().connected and time.monotonic() < deadline:
        time.sleep(0.01)
    assert coordinator.status().connected is True


def test_note_sync_handled_releases_waiter_without_new_mail() -> None:
    """The extension acks a refresh-triggered scrape that found nothing new: note_sync_handled must
    release the waiting Refresh so it reports responded=True but synced=False (up-to-date, not
    "didn't respond")."""
    coordinator = SyncCoordinator()

    def extension() -> None:
        if coordinator.wait_for_request(timeout=2.0):
            coordinator.note_sync_handled()  # scraped, nothing new to ingest

    worker = threading.Thread(target=extension)
    worker.start()
    _await_connected(coordinator)

    result = coordinator.request_sync(timeout=2.0)
    worker.join(timeout=2.0)
    assert result.connected is True
    assert result.responded is True  # the waiter was released by note_sync_handled
    assert result.synced is False  # but no fresh mail landed


def test_note_sync_handled_increments_handled_count_and_notifies() -> None:
    """A waiter blocked on the handled-count is released as soon as note_sync_handled bumps it."""
    coordinator = SyncCoordinator()
    before = coordinator._handled_count
    released = threading.Event()

    def waiter() -> None:
        with coordinator._cond:
            start = coordinator._handled_count
            if coordinator._cond.wait_for(
                lambda: coordinator._handled_count > start,
                timeout=2.0,
            ):
                released.set()

    worker = threading.Thread(target=waiter)
    worker.start()
    time.sleep(0.05)  # let the waiter park on the condition
    coordinator.note_sync_handled()
    worker.join(timeout=2.0)
    assert released.is_set()  # the notify woke the waiter
    assert coordinator._handled_count == before + 1
