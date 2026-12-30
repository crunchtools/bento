# SPDX-License-Identifier: AGPL-3.0-or-later
"""The message history (a2826): every change to a message is logged with its cause, and can be traced and undone."""

from __future__ import annotations

import io
import json
import logging
import sqlite3
import time
from collections.abc import Callable, Iterator
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from bento import cli
from bento.eml import IngestMessage
from bento.store import SourceLabel, Store
from bento.store.history import HistoryError, _label_moves, clean_label_ids, open_history, restore, timeline
from bento.webserver import BentoApp

_ME = "me@example.com"
_TRACKED = (
    "in_inbox",
    "unread",
    "archived_at",
    "inbox_reason",
    "reactions",
    "subject",
    "from_name",
    "from_address",
    "ts_utc",
    "body_text",
    "body_html",
)
State = dict[str, dict[str, Any]]


@pytest.fixture
def store() -> Iterator[Store]:
    s = Store(":memory:")
    yield s
    s.close()


def _history(store: Store, after: int = 0) -> list[sqlite3.Row]:
    return store._conn.execute("SELECT * FROM message_history WHERE id > ? ORDER BY id", (after,)).fetchall()


def _mark(store: Store) -> int:
    return store._conn.execute("SELECT COALESCE(MAX(id), 0) FROM message_history").fetchone()[0]


def _attempts(store: Store) -> list[tuple[str, str]]:
    return [tuple(r) for r in store._conn.execute("SELECT outcome, error FROM action_attempts ORDER BY id")]


def _state(store: Store) -> State:
    """Every tracked field and label of every message, as stored."""
    state: State = {r["message_id"]: {"labels": set(), **{field: r[field] for field in _TRACKED}} for r in _rows(store)}
    for r in store._conn.execute("SELECT message_id, path FROM message_labels JOIN labels ON id = label_id"):
        state[r["message_id"]]["labels"].add(r["path"])
    return state


def _rebuilt(store: Store, mark: int) -> State:
    """What the history says every message looked like when ``mark`` was its newest row."""
    state = _state(store)
    for row in reversed(_history(store, mark)):
        message = state[row["message_id"]]
        if row["field"] == "label":
            message["labels"] ^= {row["old"] or row["new"]}
        else:
            assert message[row["field"]] == row["new"]  # the trail has no gap
            message[row["field"]] = row["old"]
    return state


# --- every verb, its undo and its rollback -------------------------------------------------------------------


def _conversation(store: Store, source: str) -> str:
    """One conversation whose messages differ in every way an action could flatten."""
    prefix = {"messenger": "M77_", "messages": "M77_", "linkedin": "M77_"}.get(source, "")
    ids = {"gmail": ["a1", "a2", "a3"], "slack": ["1700000001.000100", "1700000002.000100", "1700000003.000100"]}
    messages = [
        IngestMessage(
            source=source,
            source_message_id=prefix + mid,
            source_thread_id="D77" if source == "slack" else "77",
            subject="Plans",
            from_name="Ann Sample",
            from_address="ann@example.com",
            body_text=f"text {mid}",
            unread=mid.endswith("2") or mid.startswith("1700000002"),
            permalink=f"https://example.slack.com/archives/D77/p{mid}" if source == "slack" else "",
            e2ee=source == "messenger",
            ts=1_700_000_000.0 + n,
        )
        for n, mid in enumerate(ids.get(source, ["b1", "b2", "b3"]))
    ]
    store.upsert_messages(_ME, messages)
    first, second, _third = [m["message_id"] for m in _rows(store)]
    store._conn.execute("UPDATE messages SET in_inbox = 1 WHERE message_id <> ?", (first,))
    store._conn.commit()
    for path in ("@Action", "@Read", "organizations/Customers/Acme", "Projects/X"):
        store.find_or_create_source_label(SourceLabel("gmail", path, path.rsplit("/", 1)[-1], path), _ME)
    for message_id, path in ((first, "Starred"), (second, "@Action"), (second, "@Read"), (first, "Projects/X")):
        store._conn.execute(
            "INSERT INTO message_labels (message_id, label_id) SELECT ?, id FROM labels WHERE path = ?",
            (message_id, path),
        )
        store._conn.commit()
    store._conn.commit()
    store.update_settings(
        {"messenger_mirror": {"enabled": True}, "messages_mirror": {"enabled": True, "dry_run": False}}
    )
    return f"{source}:{messages[0].source_thread_id}"


def _rows(store: Store) -> list[sqlite3.Row]:
    return store._conn.execute("SELECT * FROM messages ORDER BY message_id").fetchall()


def _label_id(store: Store, path: str) -> int:
    return store._conn.execute("SELECT id FROM labels WHERE path = ?", (path,)).fetchone()[0]


def _relabel(store: Store, message_id: str, add: str, remove: str = "") -> object:
    return store.set_message_labels(message_id, [_label_id(store, add)], [_label_id(store, remove)] if remove else [])


#: The verbs that are not a plain perform_action, as Bento's own web client applies them.
_SPECIAL: dict[str, Callable[[Store, str], object]] = {
    "snooze": lambda store, thread: store.snooze_thread(thread, "2099-01-01T00:00:00Z"),
    "unsnooze": lambda store, thread: store.unsnooze_thread(thread),
    "react": lambda store, thread: store.queue_messenger_react(thread, _first_source_id(store), "👍"),
    "unreact": lambda store, thread: store.queue_messenger_react(thread, _first_source_id(store), "👍", remove=True),
    "relabel": lambda store, _thread: _relabel(store, "gmail:a1", "@Read", "Projects/X"),
    "unrelabel": lambda store, _thread: _relabel(store, "gmail:a1", "Projects/X", "@Read"),
    # Files the mail under a customer, which also strips its triage labels (a 'delabel').
    "customer": lambda store, _thread: _relabel(store, "gmail:a2", "organizations/Customers/Acme"),
}


def _first_source_id(store: Store) -> str:
    return _rows(store)[0]["message_id"].split(":", 1)[1]


def _do(store: Store, verb: str, thread: str) -> None:
    if verb in _SPECIAL:
        assert _SPECIAL[verb](store, thread)
    else:  # LinkedIn refuses to delete a conversation unless Scott confirmed it
        assert store.perform_action(verb, thread, confirm_live=thread.startswith("linkedin:"))


def _hand_out(store: Store) -> None:
    """The extension takes what is waiting, a held action's wait being over."""
    store._conn.execute("UPDATE actions SET retry_after = ''")
    store._conn.commit()
    store.pending_actions(_ME)


def _as_before_the_history(store: Store) -> None:
    """Take the history back out, as a database an earlier version made is."""
    triggers = [f"history_{field}" for field in (*_TRACKED, "deleted", "label_added", "label_removed", "label_changed")]
    tables = ["message_history", "action_attempts", "history_cause"]
    drops = [f"DROP TRIGGER {name};" for name in triggers] + [f"DROP TABLE {name};" for name in tables]
    store._conn.executescript("".join(drops))


_GMAIL = ["archive", "unarchive", "trash", "read", "unread", "star", "unstar", "spam", "snooze", "relabel", "customer"]
_VERBS = [
    *(("gmail", verb) for verb in _GMAIL),
    *(("messages", verb) for verb in ("archive", "unarchive", "trash", "read", "unread", "star", "react", "spam")),
    *(
        ("messenger", verb)
        for verb in ("archive", "unarchive", "read", "unread", "mute", "unmute", "delete", "spam", "react")
    ),
    *(("slack", verb) for verb in ("archive", "unarchive", "trash", "read", "unread", "star", "react")),
    *(("linkedin", verb) for verb in ("archive", "unarchive", "read", "unread", "mute", "unmute", "delete", "react")),
]
_UNDO = {
    "archive": "unarchive",
    "unarchive": "archive",
    "trash": "unarchive",
    "read": "unread",
    "unread": "read",
    "star": "unstar",
    "unstar": "star",
    "spam": "unarchive",
    "delete": "unarchive",
    "snooze": "unsnooze",
    "relabel": "unrelabel",
    "customer": "relabel",
    "react": "unreact",
    "mute": "unmute",
    "unmute": "mute",
}


@pytest.mark.parametrize(("source", "verb"), _VERBS)
def test_a_verb_and_its_undo_leave_a_trail_back_to_each_earlier_state(store: Store, source: str, verb: str) -> None:
    thread = _conversation(store, source)
    before, start = _state(store), _mark(store)
    _do(store, verb, thread)
    between, middle = _state(store), _mark(store)
    assert _rebuilt(store, start) == before
    _do(store, _UNDO[verb], thread)
    assert _rebuilt(store, middle) == between
    assert _rebuilt(store, start) == before
    known = {f"action {r['id']}" for r in store._conn.execute("SELECT id FROM actions")}
    assert {r["cause"] for r in _history(store, start)} <= known


@pytest.mark.parametrize(("source", "verb"), _VERBS)
def test_a_rolled_back_verb_leaves_a_trail_back_to_the_state_before_it(store: Store, source: str, verb: str) -> None:
    thread = _conversation(store, source)
    before, start = _state(store), _mark(store)
    _do(store, verb, thread)
    after, middle = _state(store), _mark(store)
    ids = [r["id"] for r in store._conn.execute("SELECT id FROM actions WHERE state <> 'local'")]
    for action_id in ids:
        for _ in range(3):
            _hand_out(store)
            store.complete_action(action_id, ok=False, error="refused")
    assert _rebuilt(store, middle) == after
    assert _rebuilt(store, start) == before
    assert {r["cause"] for r in _history(store, middle)} <= {f"rollback of action {i}" for i in ids}
    if ids:  # and Bento itself went back to where it was, but for the reason it notes
        for state in (now := _state(store), before):
            for message in state.values():
                del message["inbox_reason"]
        assert now == before


def test_a_change_names_the_action_that_made_it(store: Store) -> None:
    thread = _conversation(store, "gmail")
    start = _mark(store)
    summary = store.perform_action("archive", thread)
    assert summary is not None
    rows = _history(store, start)
    assert {r["cause"] for r in rows} == {f"action {summary['id']}"}
    assert {r["field"] for r in rows} == {"in_inbox", "inbox_reason", "label"}
    assert {(r["thread_id"], r["account"]) for r in rows} == {(thread, _ME)}


def test_a_second_click_on_a_waiting_messenger_action_is_credited_to_the_first(store: Store) -> None:
    thread = _conversation(store, "messenger")
    first = store.perform_action("archive", thread)
    start = _mark(store)
    again = store.perform_action("archive", thread)
    assert first is not None
    assert again is not None
    assert again["id"] == first["id"]
    assert {r["cause"] for r in _history(store, start)} == {f"action {first['id']}"}  # the later archive stamp


def test_filing_under_a_customer_tells_the_strip_from_the_label(store: Store) -> None:
    _conversation(store, "gmail")
    start = _mark(store)
    store.set_message_labels("gmail:a2", [_label_id(store, "organizations/Customers/Acme")], [])
    ids = {r["action"]: r["id"] for r in store._conn.execute("SELECT id, action FROM actions")}
    causes = {(r["old"] or r["new"]): r["cause"] for r in _history(store, start)}
    assert causes == {
        "organizations/Customers/Acme": f"action {ids['relabel']}",
        "@Action": f"action {ids['delabel']}",
        "@Read": f"action {ids['delabel']}",
    }


# --- what is logged, and what is not -------------------------------------------------------------------------


def test_an_update_that_changes_nothing_writes_nothing(store: Store) -> None:
    _conversation(store, "gmail")
    start = _mark(store)
    store._conn.execute(
        "UPDATE messages SET in_inbox = in_inbox, unread = unread, archived_at = archived_at, reactions = reactions,"
        " inbox_reason = inbox_reason, subject = subject, from_name = from_name, from_address = from_address,"
        " ts_utc = ts_utc, body_text = body_text, body_html = body_html"
    )
    store._conn.execute("INSERT OR IGNORE INTO message_labels SELECT * FROM message_labels")
    store._conn.commit()
    assert _history(store, start) == []


def test_a_first_body_is_not_logged_but_a_replaced_or_emptied_one_keeps_the_old_copy(store: Store) -> None:
    store.upsert_messages(_ME, [IngestMessage(source="gmail", source_message_id="b1", source_thread_id="b1")])
    store._conn.execute("UPDATE messages SET body_text = 'one', body_html = '<p>one</p>'")
    store._conn.commit()
    assert _history(store) == []
    store._conn.execute("UPDATE messages SET body_text = 'two'")
    store._conn.execute("UPDATE messages SET body_text = '', body_html = ''")
    store._conn.commit()
    kept = {(r["field"], r["old"], r["new"]) for r in _history(store)}
    assert kept == {("body_text", "one", "two"), ("body_text", "two", ""), ("body_html", "<p>one</p>", "")}


def test_a_hand_edit_from_another_program_is_logged_with_no_cause(tmp_path: Path) -> None:
    path = tmp_path / "bento.db"
    store = Store(path)
    thread = _conversation(store, "gmail")
    start = _mark(store)
    with closing(sqlite3.connect(path)) as by_hand:  # what the sqlite3 shell has: no Bento functions
        by_hand.execute("UPDATE messages SET in_inbox = 0 WHERE message_id = 'gmail:a2'")
        by_hand.execute("DELETE FROM messages WHERE message_id = 'gmail:a1'")
        by_hand.execute("DELETE FROM message_labels WHERE message_id = 'gmail:a1'")
        by_hand.commit()
    rows = _history(store, start)
    assert [(r["field"], r["cause"]) for r in rows] == [("in_inbox", ""), ("deleted", ""), ("label", ""), ("label", "")]
    assert {r["thread_id"] for r in rows} == {thread}  # though the message was gone before its labels
    store.close()


def test_the_cause_never_outlives_its_transaction(tmp_path: Path) -> None:
    path = tmp_path / "bento.db"
    store = Store(path)
    thread = _conversation(store, "gmail")
    store.perform_action("archive", thread)
    with closing(sqlite3.connect(path)) as other:
        assert other.execute("SELECT cause FROM history_cause").fetchall() == [("",)]
    store._conn.because("half done")
    store._conn.rollback()
    store._conn.execute("UPDATE messages SET unread = 1 - unread")
    store._conn.commit()
    assert _history(store)[-1]["cause"] == ""
    store.close()


def test_every_background_read_names_itself(store: Store) -> None:
    _conversation(store, "gmail")
    floor = "2000-01-01T00:00:00+00:00"
    label = _label_id(store, "Projects/X")
    store.record_account_gmail_label_ids(_ME, {"Projects/X": "^x_1"})
    reads: list[tuple[str, Callable[[], object]]] = [
        ("inbox read", lambda: store.set_inbox_truth(_ME, "gmail", {"gmail:a2"}, floor=floor)),
        ("category read", lambda: store.set_category_truth(_ME, "gmail", "Category/Social", {"gmail:a2"}, floor=floor)),
        ("label read", lambda: store.set_label_truth(_ME, "gmail", "Projects/X", {"gmail:a3"}, floor=floor)),
        ("label read", lambda: store.apply_gmail_user_labels(_ME, {"gmail:a3": []})),
        ("drafts read", lambda: store.set_drafts_truth(_ME, "gmail", {"gmail:a3"}, floor=floor)),
        ("folder read", lambda: store.set_gmail_folders(_ME, {"a2": ["Spam"]})),
        ("ingest", lambda: store.sync_message_source_labels("gmail:a1", "gmail", ["Projects/X"])),
        ("label deleted", lambda: store.delete_label(label)),
    ]
    for cause, read in reads:
        start = _mark(store)
        read()
        assert {r["cause"] for r in _history(store, start)} == {cause}


# --- a read of an inbox nothing happened in ------------------------------------------------------------------


def _inbox(source: str, count: int) -> bytes:
    prefix = "M9_" if source in ("messages", "messenger", "linkedin") else ""
    return json.dumps(
        {
            "source": source,
            "account": _ME,
            "view": "inbox",
            "gmail_label_truth": source == "gmail",
            "labels": [{"id": "Work", "name": "Work", "path": "Work"}],
            "messages": [
                {
                    "source": source,
                    "source_message_id": f"{prefix}{n:x}" if source != "slack" else f"17000{n:05d}.000100",
                    "source_thread_id": f"{n // 2:x}",
                    "from_name": "Ann Sample",
                    "from_address": _ME if n % 7 == 0 else "ann@example.com",
                    "subject": f"Note {n}",
                    "snippet": "hello",
                    "body_text": f"hello {n} " * 200,
                    "body_html": f"<p>hello {n}</p>" * 200,
                    "unread": n % 3 == 0,
                    "ts": 1_700_000_000 + n,
                    "source_labels": ["Work"] if n % 2 else [],
                    "reactions": [{"emoji": "👍", "count": 1}] if n % 5 == 0 else [],
                }
                for n in range(count)
            ],
        }
    ).encode()


def _app(store: Store, tmp_path: Path) -> BentoApp:
    return BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="0")


@pytest.mark.parametrize("source", ["gmail", "slack", "messages", "messenger", "linkedin"])
def test_reading_an_unchanged_inbox_writes_no_history(store: Store, tmp_path: Path, source: str) -> None:
    app = _app(store, tmp_path)
    store.upsert_account(source, _ME)
    account = store.get_account(_ME)
    assert account is not None
    store.update_account(account.id, status="approved", enabled=True)

    def read() -> None:
        reply = app.handle("POST", "/api/ingest", None, _inbox(source, 40))
        assert json.loads(reply.body)["stored"] == 40
        seen = [m["message_id"].split(":", 1)[1] for m in _rows(store)]
        body = json.dumps({"source": source, "account": _ME, "ids": seen, "complete": True, "confirmed": True})
        assert app.handle("POST", "/api/inbox-truth", None, body.encode()).status == 200

    read()
    start = _mark(store)
    read()
    assert [tuple(r) for r in _history(store, start)] == []


def test_a_full_read_of_500_messages_is_not_slowed_by_the_history(tmp_path: Path) -> None:
    messages = [IngestMessage(**_ingest_fields(n)) for n in range(500)]
    logged, plain = Store(tmp_path / "logged.db"), Store(tmp_path / "plain.db")
    _as_before_the_history(plain)
    plain._conn.execute("CREATE TABLE history_cause AS SELECT '' AS cause")  # which the store itself fills
    best = {}
    for _ in range(3):  # the fastest of several, taken in turns, so a busy machine slows both alike
        for store in (logged, plain):
            began = time.perf_counter()
            store.upsert_messages(_ME, messages)
            best[store] = min(best.get(store, 9e9), time.perf_counter() - began)
    assert best[logged] < best[plain] * 1.5
    logged.close()
    plain.close()


def _ingest_fields(n: int) -> dict[str, Any]:
    return {
        "source": "gmail",
        "source_message_id": f"{n:x}",
        "source_thread_id": f"{n:x}",
        "from_address": "ann@example.com",
        "subject": f"Note {n}",
        "body_text": f"hello {n} " * 300,
        "body_html": f"<p>hello {n}</p>" * 200,
        "ts": 1_700_000_000.0 + n,
    }


# --- the tries of an action ----------------------------------------------------------------------------------


def test_each_try_of_an_action_is_kept_with_its_outcome(store: Store) -> None:
    thread = _conversation(store, "gmail")
    summary = store.perform_action("archive", thread)
    assert summary is not None
    _hand_out(store)
    store.hold_action_not_ready(summary["id"])
    for _ in range(3):
        _hand_out(store)
        store.complete_action(summary["id"], ok=False, error="Gmail answered 500")
    done = store.perform_action("star", thread)
    assert done is not None
    store.complete_action(done["id"], ok=True)
    store.complete_action(done["id"], ok=False, error="already starred")
    assert _attempts(store) == [
        ("held", "waiting for the Gmail tab to be ready"),
        ("refused", "Gmail answered 500"),
        ("refused", "Gmail answered 500"),
        ("rolled back", "Gmail answered 500"),
        ("done", ""),
        ("late", "already starred"),
    ]


@pytest.mark.parametrize("source", ["gmail", "slack", "messages", "messenger"])
def test_a_try_nobody_reported_on_is_kept_too(store: Store, source: str) -> None:
    thread = _conversation(store, source)
    assert store.perform_action("unread", thread)
    assert store.pending_actions(_ME)
    store._conn.execute("UPDATE actions SET updated_at = '2020-01-01T00:00:00+00:00'")
    store._conn.commit()
    store.accounts_with_pending_actions()
    assert [outcome for outcome, _error in _attempts(store)] == ["no report"]


def test_a_try_a_newer_action_replaced_is_kept(store: Store) -> None:
    thread = _conversation(store, "messages")
    archived = store.perform_action("archive", thread)
    store.pending_actions(_ME)
    store.perform_action("unarchive", thread)
    assert archived is not None
    store.complete_action(archived["id"], ok=False, error="no such row")
    assert _attempts(store) == [("refused", "no such row")]


def test_a_repeating_dry_run_is_logged_once(store: Store) -> None:
    thread = _conversation(store, "messages")
    summary = store.perform_action("archive", thread)
    assert summary is not None
    for _ in range(3):
        _hand_out(store)
        store.note_messages_mirror_dryrun(summary["id"], {"found": True})
    assert _attempts(store) == [("held", "dry run: nothing was clicked")]


@pytest.mark.parametrize("result", [{"ok": True}, {"ok": False, "error": "no"}, {"ok": False, "retry": True}])
def test_gmails_labels_before_and_after_are_kept_whatever_the_outcome(
    store: Store, tmp_path: Path, result: dict[str, object]
) -> None:
    summary = store.perform_action("archive", _conversation(store, "gmail"))
    assert summary is not None
    _hand_out(store)
    labels = {"before": {"a1": ["^i", "^x_3"]}, "after": {"a1": ["^x_3"]}}
    body = json.dumps({"results": [{"id": summary["id"], "gmail_labels": labels, **result}]}).encode()
    assert _app(store, tmp_path).handle("POST", "/api/actions/report", None, body).status == 200
    [row] = store._conn.execute("SELECT labels_before, labels_after FROM action_attempts").fetchall()
    assert [json.loads(row["labels_before"]), json.loads(row["labels_after"])] == [labels["before"], labels["after"]]


def test_a_message_missing_from_one_of_gmails_reads_is_not_shown_as_stripped() -> None:
    before, after = json.dumps({"a1": ["^i"], "a2": ["^i"]}), json.dumps({"a1": ["^x_3"], "a3": []})
    assert _label_moves(before, after) == "; Gmail: a1 -^i +^x_3, a2 only seen before, a3 only seen after"
    assert _label_moves(before, "") == "; Gmail's labels were not read afterwards"
    assert _label_moves("", "") == ""


def test_only_label_ids_are_kept_from_a_report() -> None:
    raw = {"before": {"a1": ["^i", "Lunch with Ann", 7, "^" + "x" * 99], "Subject": ["^i"], "a2": "^i"}, "during": {}}
    assert clean_label_ids(raw) == {"before": {"a1": ["^i"]}}
    assert clean_label_ids("^i") == clean_label_ids(None) == {}


# --- an existing database, old rows, a removed account --------------------------------------------------------


def test_a_database_from_before_the_history_gains_it_in_place(tmp_path: Path) -> None:
    path = tmp_path / "bento.db"
    store = Store(path)
    _conversation(store, "gmail")
    _as_before_the_history(store)
    before = [tuple(r) for r in _rows(store)]
    store.close()

    writes: list[str] = []
    upgraded = Store(path)
    assert [tuple(r) for r in _rows(upgraded)] == before
    assert _history(upgraded) == []
    upgraded._conn.set_trace_callback(writes.append)
    with upgraded._lock:
        upgraded._install_history_locked()  # and a second start changes nothing either
    upgraded._conn.set_trace_callback(None)
    assert not [sql for sql in writes if sql.lstrip().startswith(("UPDATE", "DELETE", "INSERT INTO messages"))]
    assert upgraded.perform_action("archive", "gmail:77")
    assert _history(upgraded)
    upgraded.close()


def test_old_rows_and_old_copies_are_pruned(store: Store, caplog: pytest.LogCaptureFixture) -> None:
    thread = _conversation(store, "gmail")
    store._conn.execute("UPDATE messages SET body_text = 'secret words', unread = 1 WHERE message_id = 'gmail:a1'")
    store._conn.execute("DELETE FROM messages WHERE message_id = 'gmail:a3'")
    store._conn.commit()
    action = store.perform_action("star", thread)
    assert action is not None
    store.complete_action(action["id"], ok=True)

    def age(days: int) -> None:
        at = (datetime.now(UTC) - timedelta(days=days)).isoformat()
        store._conn.execute("UPDATE message_history SET at = ?", (at,))
        store._conn.execute("UPDATE action_attempts SET at = ?", (at,))
        store._conn.commit()

    age(59)
    assert store.prune_history() == (0, 0)
    count = len(_history(store))
    age(61)
    with caplog.at_level(logging.INFO):
        assert store.prune_history() == (0, 2)
    assert "secret" not in caplog.text
    rows = _history(store)
    assert len(rows) == count
    assert {r["field"] for r in rows if r["old"] is None} == {"body_text", "deleted"}
    age(181)
    assert store.prune_history() == (count + 1, 0)
    assert _history(store) == []


def test_pruning_runs_daily_and_sooner_after_a_busy_database(
    store: Store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pauses: list[float] = []

    def busy() -> tuple[int, int]:
        raise sqlite3.OperationalError("database is locked")

    def pause(seconds: float) -> None:
        pauses.append(seconds)
        monkeypatch.setattr(store, "prune_history", busy)
        if len(pauses) == 2:
            raise KeyboardInterrupt

    monkeypatch.setattr(time, "sleep", pause)
    with pytest.raises(KeyboardInterrupt):
        _app(store, tmp_path).run_history_pruner()
    assert pauses == [24 * 60 * 60, 60 * 60]


def test_deleting_an_account_takes_its_history_with_it(store: Store) -> None:
    thread = _conversation(store, "gmail")
    action = store.perform_action("archive", thread)
    assert action is not None
    store.complete_action(action["id"], ok=True)
    store.upsert_account("gmail", _ME)
    account = store.get_account(_ME)
    assert account is not None
    removed = store.delete_account(account.id)
    assert removed is not None
    assert removed["message_history"] > 0
    assert _history(store) == []
    assert _attempts(store) == []


# --- bento history -------------------------------------------------------------------------------------------


@pytest.fixture
def db(tmp_path: Path) -> Path:
    """A closed database: an archived conversation whose archive Gmail refused, one deleted message, one new body."""
    path = tmp_path / "bento.db"
    store = Store(path)
    thread = _conversation(store, "gmail")
    action = store.perform_action("archive", thread)
    assert action is not None
    labels = {"before": {"a1": ["^i"]}, "after": {"a1": ["^i"]}}
    for _ in range(3):
        _hand_out(store)
        store.complete_action(action["id"], ok=False, error="no", labels=labels)
    store._conn.execute("UPDATE messages SET body_text = 'other', subject = 'Changed' WHERE message_id = 'gmail:a2'")
    store._conn.commit()
    with store._lock:
        store._delete_message_rows_locked("gmail:a3")
    store._conn.commit()
    store.close()
    return path


def _change(path: Path, field: str, message_id: str = "gmail:a2") -> int:
    with closing(sqlite3.connect(path)) as conn:
        return conn.execute(
            "SELECT MAX(id) FROM message_history WHERE field = ? AND message_id = ?", (field, message_id)
        ).fetchone()[0]


def _message(path: Path) -> dict[str, Any]:
    """The conversation's second message, as stored."""
    with closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row
        return dict(conn.execute("SELECT * FROM messages WHERE message_id = 'gmail:a2'").fetchone())


def _bento(monkeypatch: pytest.MonkeyPatch, *argv: object, answer: str = "") -> int:
    monkeypatch.setattr("sys.stdin", io.StringIO(answer))
    return cli.main([str(a) for a in argv])


@pytest.mark.parametrize("same_instant", [False, True])
def test_history_prints_actions_tries_and_changes_in_order(
    db: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], same_instant: bool
) -> None:
    if same_instant:
        with closing(sqlite3.connect(db)) as conn:
            at = ("2026-01-02T03:04:05.678901+00:00",)
            conn.execute("UPDATE actions SET created_at = ?", at)
            conn.execute("UPDATE action_attempts SET at = ?", at)
            conn.execute("UPDATE message_history SET at = ?", at)
            conn.commit()
    assert _bento(monkeypatch, "history", "gmail:77", "--db", db) == 0
    out = capsys.readouterr().out
    lines = out.splitlines()
    assert [line[:23] for line in lines] == sorted(line[:23] for line in lines)

    def at(text: str) -> int:
        return next(n for n, line in enumerate(lines) if text in line)

    archive = at("action 1  archive by web, now failed (no)")
    assert (
        archive
        < at("inbox_reason: inbox-scrape -> user:archive")
        < at("try of action 1  refused: no; Gmail: a1 unchanged")
    )
    assert at("try of action 1  rolled back") < at("[rollback of action 1]") < at("message deleted")
    assert "label removed: @Action" in out
    assert "body_text: (7 characters) -> (5 characters)  [by hand]" in out
    assert "Changed" not in out  # a subject is message content: its length only
    assert "ann@example.com" not in out

    assert _bento(monkeypatch, "history", "gmail:a2", "--db", db) == 0
    one = capsys.readouterr().out
    assert "action 1  archive" in one
    assert "gmail:a1  " not in one


@pytest.mark.parametrize("answer", ["", "\n", "n\n"])
def test_restore_asks_first_and_takes_silence_for_no(
    db: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], answer: str
) -> None:
    change = _change(db, "body_text")
    assert _bento(monkeypatch, "history", "--restore", change, "--db", db, answer=answer) == 1
    assert "Set body_text of gmail:a2 back to (7 characters)?" in capsys.readouterr().out
    assert _message(db)["body_text"] == "other"


def test_restore_puts_one_value_back_and_logs_that(db: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    change = _change(db, "body_text")
    assert _bento(monkeypatch, "history", "--restore", change, "--db", db, answer="y\n") == 0
    assert _message(db)["body_text"] == "text a2"
    assert _message(db)["subject"] == "Changed"  # one value, not the rest
    with closing(sqlite3.connect(db)) as conn:
        logged = conn.execute("SELECT field, old, new, cause FROM message_history ORDER BY id DESC LIMIT 1").fetchone()
        assert logged == ("body_text", "other", "text a2", f"restore {change}")
        found = conn.execute("SELECT message_id FROM messages_fts WHERE messages_fts MATCH 'body_text: a2'").fetchall()
        assert found == [("gmail:a2",)]  # search finds it again
    assert _bento(monkeypatch, "history", "--restore", change, "--db", db, answer="y\n") == 1  # nothing left to do


def test_restoring_an_emptied_body_is_logged_like_any_other(db: Path) -> None:
    with closing(sqlite3.connect(db)) as conn:
        conn.execute("UPDATE messages SET body_text = '' WHERE message_id = 'gmail:a2'")
        conn.commit()
    with closing(open_history(db)) as conn:
        assert restore(conn, change := _change(db, "body_text"))
        assert timeline(conn, "gmail:a2")[-1].text.endswith(f"(0 characters) -> (5 characters)  [restore {change}]")


def test_a_deleted_message_and_its_labels_come_back_whole(tmp_path: Path) -> None:
    path = tmp_path / "bento.db"
    store = Store(path)
    _conversation(store, "gmail")
    whole = tuple(_rows(store)[0])
    with store._lock:
        store._delete_message_rows_locked("gmail:a1")
        store._conn.commit()
    with closing(open_history(path)) as conn:
        label = _change(path, "label", "gmail:a1")
        with pytest.raises(HistoryError, match="put back its deletion first"):
            restore(conn, label)
        assert restore(conn, _change(path, "deleted", "gmail:a1"))
        assert restore(conn, label)
        assert "message restored" in "".join(event.text for event in timeline(conn, "gmail:a1"))
        with pytest.raises(HistoryError, match="in Bento again"):
            restore(conn, _change(path, "deleted", "gmail:a1"))
        with pytest.raises(HistoryError, match="no older value"):
            restore(conn, _change(path, "restored", "gmail:a1"))
    assert tuple(_rows(store)[0]) == whole
    assert len(store.labels_for_message("gmail:a1")) == 1
    store.close()


def test_restoring_a_label_change_works_both_ways(db: Path) -> None:
    with closing(open_history(db)) as conn:
        first = "SELECT MIN(id) FROM message_history WHERE field = 'label' AND message_id = 'gmail:a2' AND cause LIKE ?"
        back = conn.execute(first, ("rollback %",)).fetchone()[0]
        stripped = conn.execute(first, ("action %",)).fetchone()[0]
        carried = "SELECT COUNT(*) FROM message_labels WHERE message_id = 'gmail:a2'"
        assert conn.execute(carried).fetchone()[0] == 2
        assert restore(conn, back)  # undo the rollback's adding
        assert conn.execute(carried).fetchone()[0] == 1
        assert [restore(conn, stripped), restore(conn, stripped + 1)].count(True) == 1  # one was still on
        assert conn.execute(carried).fetchone()[0] == 2


def test_a_restored_inbox_place_reaches_the_phone(db: Path) -> None:
    with closing(open_history(db)) as conn:
        before = _message(db)
        assert restore(conn, _change(db, "in_inbox"))
    after = _message(db)
    assert after["in_inbox"] == 0
    assert after["inbox_changed_at"] > before["inbox_changed_at"]


def test_what_cannot_be_restored_says_why(db: Path) -> None:
    with closing(open_history(db)) as conn:
        with pytest.raises(HistoryError, match="no change 9999"):
            restore(conn, 9999)
        conn.execute("UPDATE message_history SET old = NULL WHERE field = 'body_text'")
        conn.execute("DELETE FROM labels WHERE path = '@Action'")
        conn.commit()
        with pytest.raises(HistoryError, match="older than 60 days"):
            restore(conn, _change(db, "body_text"))
        gone = conn.execute("SELECT id FROM message_history WHERE old = '@Action'").fetchone()[0]
        with pytest.raises(HistoryError, match="no longer has a label"):
            restore(conn, gone)
        assert not conn.in_transaction


def test_history_exit_codes(db: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    empty = tmp_path / "empty.db"
    sqlite3.connect(empty).close()
    assert _bento(monkeypatch, "history", "gmail:nope", "--db", db) == 1
    assert _bento(monkeypatch, "history", "--db", db) == 2
    assert _bento(monkeypatch, "history", "gmail:77", "--restore", 1, "--db", db) == 2
    assert _bento(monkeypatch, "history", "--restore", 9999, "--db", db) == 2
    assert _bento(monkeypatch, "history", "gmail:77", "--db", empty) == 2
    assert _bento(monkeypatch, "history", "gmail:77", "--db", tmp_path / "missing.db") == 2
    assert not (tmp_path / "missing.db").exists()


def test_history_reads_beside_a_running_server(db: Path) -> None:
    store = Store(db)
    with closing(open_history(db)) as conn:
        assert timeline(conn, "gmail:77")
        assert store.perform_action("read", "gmail:77")  # the reader left no lock behind
    store.close()


def test_nothing_of_a_message_reaches_the_log(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level(logging.DEBUG):
        store = Store(tmp_path / "bento.db")
        thread = _conversation(store, "gmail")
        action = store.perform_action("trash", thread)
        assert action is not None
        for _ in range(3):
            _hand_out(store)
            store.complete_action(action["id"], ok=False, error="no")
        store._conn.execute("UPDATE messages SET subject = 'Changed', body_text = 'other'")
        store._conn.commit()
        store.prune_history()
        store.close()
    assert not [word for word in ("Plans", "Changed", "other", "Ann", "example.com") if word in caplog.text]
