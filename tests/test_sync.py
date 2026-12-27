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
