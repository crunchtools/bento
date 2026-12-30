# SPDX-License-Identifier: AGPL-3.0-or-later
"""The store's lock names whatever holds it for long, and the background jobs that take it often don't."""

from __future__ import annotations

import logging

import pytest

from bento.store import Store, _lock
from bento.store._constants import _UNSUMMARISED_SQL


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
