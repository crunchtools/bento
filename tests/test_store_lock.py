# SPDX-License-Identifier: AGPL-3.0-or-later
"""The store's lock names whatever holds it for long, and the background jobs that take it often don't."""

from __future__ import annotations

import logging
from pathlib import Path

import pytest

from bento.store import Store, _lock
from bento.store._constants import _BODILESS_ACCOUNTS_SQL, _UNSUMMARISED_SQL


@pytest.fixture
def store() -> Store:
    return Store(":memory:")


def test_a_long_hold_is_logged_by_name(
    store: Store, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    with caplog.at_level(logging.WARNING, logger="bento.store"):
        store.accounts_needing_body()
        assert caplog.messages == []
        monkeypatch.setattr(_lock, "SLOW_HOLD", -1.0)
        store.accounts_needing_body()
    assert caplog.messages == ["slow: accounts_needing_body held the database for 0.0s"]


def test_the_lock_is_released_when_its_holder_fails(store: Store) -> None:
    with pytest.raises(ValueError, match="boom"), store._lock:
        raise ValueError("boom")
    assert store.accounts_needing_body() == []


def test_looking_for_messages_to_summarise_does_not_read_the_whole_table(store: Store) -> None:
    plan = " ".join(row["detail"] for row in store._conn.execute("EXPLAIN QUERY PLAN " + _UNSUMMARISED_SQL, (5,)))
    assert "idx_messages_unsummarised" in plan


def test_looking_for_accounts_missing_bodies_does_not_read_the_whole_table(store: Store) -> None:
    plan = " ".join(row["detail"] for row in store._conn.execute("EXPLAIN QUERY PLAN " + _BODILESS_ACCOUNTS_SQL))
    assert "idx_messages_bodiless" in plan


def test_the_account_label_tree_counts_every_label_in_one_pass(store: Store) -> None:
    ran: list[str] = []
    store._conn.set_trace_callback(ran.append)
    store.labels_for_account("me@example.com")
    store._conn.set_trace_callback(None)
    query = next(sql for sql in ran if "mirror_pending" in sql)
    plan = [row["detail"] for row in store._conn.execute("EXPLAIN QUERY PLAN " + query)]
    assert [step for step in plan if step.startswith("SEARCH m ")] == [
        "SEARCH m USING INDEX sqlite_autoindex_messages_1 (message_id=?)"
    ]
    assert not [step for step in plan if step.startswith("SCAN s")]
    assert any("idx_label_sources_label" in step for step in plan)


def test_the_gmail_repairs_run_on_the_first_start_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    ran: list[str] = []
    for name in ("repair_duplicated_gmail_bodies", "_resync_identity_from_eml"):
        monkeypatch.setattr(Store, name, lambda _self, name=name: ran.append(name))
    db = tmp_path / "bento.db"
    Store(db).close()
    assert ran == ["repair_duplicated_gmail_bodies", "_resync_identity_from_eml"]
    Store(db).close()
    assert len(ran) == 2
