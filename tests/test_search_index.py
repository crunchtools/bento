# SPDX-License-Identifier: AGPL-3.0-or-later
"""The search index stays in step with the messages, and storing a message goes straight to its row."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest

from bento.eml import IngestMessage
from bento.store import Store

_ACCOUNT = "you@example.com"


def _message(number: int, body: str = "first words") -> IngestMessage:
    return IngestMessage(
        source="gmail",
        source_message_id=f"m{number}",
        source_thread_id=f"t{number}",
        subject=f"Subject {number}",
        from_address="sender@example.com",
        body_text=body,
    )


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    yield s
    s.close()


def _found(store: Store, word: str) -> list[str]:
    rows = store._conn.execute("SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?", (word,))
    return [str(row["message_id"]) for row in rows]


def _in_step(store: Store) -> bool:
    keyed = store._conn.execute("SELECT message_id, fts_rowid FROM search_rows ORDER BY message_id").fetchall()
    indexed = store._conn.execute("SELECT message_id, rowid FROM messages_fts ORDER BY message_id").fetchall()
    stored = store._conn.execute("SELECT message_id FROM messages ORDER BY message_id").fetchall()
    return [tuple(row) for row in keyed] == [tuple(row) for row in indexed] and [row[0] for row in keyed] == [
        row[0] for row in stored
    ]


def test_a_changed_message_is_found_by_its_new_words_only(store: Store) -> None:
    store.upsert_messages(_ACCOUNT, [_message(1, "apricot"), _message(2, "banana")])
    store.upsert_messages(_ACCOUNT, [_message(1, "cherry")])
    assert _found(store, "apricot") == []
    assert len(_found(store, "cherry")) == 1
    assert len(_found(store, "banana")) == 1
    assert _in_step(store)


def test_an_unchanged_message_leaves_the_index_alone(store: Store) -> None:
    messages = [_message(n) for n in range(5)]
    store.upsert_messages(_ACCOUNT, messages)
    ran: list[str] = []
    store._conn.set_trace_callback(ran.append)
    store.upsert_messages(_ACCOUNT, messages)
    store._conn.set_trace_callback(None)
    assert not [sql for sql in ran if "messages_fts" in sql]


def test_a_message_missing_from_the_index_is_put_back(store: Store) -> None:
    store.upsert_messages(_ACCOUNT, [_message(1, "apricot")])
    store._conn.execute("DELETE FROM messages_fts")
    store._conn.execute("DELETE FROM search_rows")
    store._conn.commit()
    store.upsert_messages(_ACCOUNT, [_message(1, "apricot")])
    assert len(_found(store, "apricot")) == 1
    assert _in_step(store)


def test_storing_costs_the_same_however_many_messages_there_are(store: Store) -> None:
    def steps(body: str) -> int:
        ticks: list[int] = []
        store._conn.set_progress_handler(lambda: ticks.append(1), 20)
        store.upsert_messages(_ACCOUNT, [_message(n, body) for n in range(20)])
        store._conn.set_progress_handler(None, 0)
        return len(ticks)

    store.upsert_messages(_ACCOUNT, [_message(n) for n in range(100)])
    few = steps("second words")
    # Twins too: rows stored before Gmail gave them an id are looked up for every message.
    twins = [replace(_message(n), source_message_id=None, source_thread_id=None) for n in range(100, 110)]
    store.upsert_messages(_ACCOUNT, [_message(n) for n in range(200, 1200)] + twins)
    assert steps("third words") < few * 2
    assert _in_step(store)


@pytest.mark.parametrize(
    "damage",
    [
        "DELETE FROM search_rows",
        "DROP TABLE search_rows",
        "UPDATE search_rows SET fts_rowid = fts_rowid + 100",
        "INSERT INTO messages_fts (message_id, body_text) SELECT message_id, 'apricot' FROM messages",
    ],
)
def test_opening_repairs_row_numbers_that_do_not_match_the_index(tmp_path: Path, damage: str) -> None:
    path = str(tmp_path / "bento.db")
    store = Store(path)
    store.upsert_messages(_ACCOUNT, [_message(1, "apricot"), _message(2, "apricot")])
    store._conn.execute(damage)
    store._conn.commit()
    store.close()
    store = Store(path)
    assert _in_step(store)
    assert len(_found(store, "apricot")) == 2
    store.close()


def test_a_wrong_row_number_never_takes_out_another_message(store: Store) -> None:
    store.upsert_messages(_ACCOUNT, [_message(1, "apricot"), _message(2, "banana")])
    first, second = _found(store, "apricot")[0], _found(store, "banana")[0]
    store._conn.execute(
        "UPDATE search_rows SET fts_rowid = (SELECT fts_rowid FROM search_rows WHERE message_id = ?)"
        " WHERE message_id = ?",
        (second, first),
    )
    store._conn.commit()
    store.upsert_messages(_ACCOUNT, [_message(1, "cherry")])
    assert _found(store, "banana") == [second]


def test_removing_an_account_leaves_no_row_numbers_behind(store: Store) -> None:
    store.upsert_messages(_ACCOUNT, [_message(1)])
    store.upsert_messages("other@example.com", [_message(2)])
    store.upsert_account("gmail", _ACCOUNT)
    account = store.get_account(_ACCOUNT)
    assert account is not None
    store.delete_account(account.id)
    assert _in_step(store)
    assert store._conn.execute("SELECT COUNT(*) FROM search_rows").fetchone()[0] == 1
