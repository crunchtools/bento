# SPDX-License-Identifier: AGPL-3.0-or-later
"""Two things at once (a2828): a late report, a failed write, a read that began before a change."""

from __future__ import annotations

import sqlite3
import threading
import time
from collections.abc import Callable, Iterator
from datetime import UTC, datetime
from pathlib import Path

import pytest

from bento.store import Store

from .test_store import _RH, _msg


@pytest.fixture
def store() -> Iterator[Store]:
    s = Store(":memory:")
    yield s
    s.close()


def _one(store: Store, sql: str, *params: object) -> object:
    return store._conn.execute(sql, params).fetchone()[0]


# --- A write lands whole, or not at all ---


def test_a_send_that_failed_to_save_is_not_sent_by_the_next_call(tmp_path: Path) -> None:
    db = tmp_path / "bento.db"
    store = Store(db)
    store._conn.execute("PRAGMA busy_timeout = 50")
    draft = store.create_draft(_RH, "gmail", "compose", to_addr="someone@example.com", subject="hi", body="words")
    token = store.arm_draft(draft["id"])
    # Another program reading the file keeps the commit from landing.
    other = sqlite3.connect(db, isolation_level=None)
    other.execute("BEGIN")
    other.execute("SELECT COUNT(*) FROM messages").fetchall()
    with pytest.raises(sqlite3.OperationalError):
        store.send_draft(draft["id"], token or "")
    other.execute("COMMIT")
    other.close()
    assert not store._conn.in_transaction
    store.update_settings({"sync_window_days": 7})
    assert store.get_draft(draft["id"])["state"] == "draft"  # he was told it failed, so it must not go out
    store.close()


def test_a_batch_that_breaks_halfway_leaves_nothing_behind(store: Store, monkeypatch: pytest.MonkeyPatch) -> None:
    def broken(threads: set[str]) -> None:
        raise KeyError(len(threads))

    monkeypatch.setattr(store, "_wake_snoozes_locked", broken)
    with pytest.raises(KeyError):
        store.upsert_messages(_RH, [_msg("half", source_thread_id="t1")])
    store.update_settings({"sync_window_days": 7})
    assert _one(store, "SELECT COUNT(*) FROM messages") == 0


# --- A change is never older than a cursor already handed out ---


def _archive(store: Store) -> None:
    vars(store)["get_settings"] = dict  # its own wait for the lock would hide this one
    store.perform_action("archive", "gmail:t0")


def _ingest(store: Store) -> None:
    store.upsert_messages(_RH, [_msg("new", source_thread_id="t0")])


def _inbox_read(store: Store) -> None:
    store.set_inbox_truth(_RH, "gmail", {"gmail:elsewhere"}, floor="2000-01-01")


@pytest.mark.parametrize("change", [_archive, _ingest, _inbox_read])
def test_a_change_that_waited_its_turn_still_reaches_the_other_device(
    store: Store, change: Callable[[Store], None]
) -> None:
    store.upsert_messages(_RH, [_msg("seed", source_thread_id="t0")])
    store._conn.execute("UPDATE messages SET in_inbox = 1")
    store._conn.commit()
    with store._lock:  # a long write has its turn
        waiting = threading.Thread(target=change, args=(store,))
        waiting.start()
        time.sleep(0.05)
        cursor = datetime.now(UTC).isoformat()  # what that write stamps, and so the other device's cursor
        time.sleep(0.001)
    waiting.join()
    upserts, gone, _ = store.sync_delta(cursor, [_RH])
    assert "gmail:t0" in {u.thread_id for u in upserts} | set(gone)
