# SPDX-License-Identifier: AGPL-3.0-or-later
"""An action is saved at the press, held back while Undo is on offer, and taken back by Undo (a2834)."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from bento.eml import IngestMessage
from bento.store import Store
from bento.sync import SyncCoordinator
from bento.webserver import BentoApp, _actions

_ME = "you@example.com"
_THREADS = {source: f"{source}:77" for source in ("gmail", "slack", "messages", "messenger", "linkedin")}
_THREADS["slack"] = "slack:D77"
_VERBS = {
    "gmail": ("archive", "unarchive", "trash", "spam", "read", "unread", "star", "unstar"),
    "slack": ("archive", "unarchive", "trash", "read", "unread", "star", "unstar"),
    "messages": ("archive", "unarchive", "trash", "read", "unread", "star", "unstar"),
    "messenger": ("archive", "unarchive", "delete", "spam", "read", "unread", "mute", "unmute", "star"),
    "linkedin": ("archive", "unarchive", "delete", "read", "unread", "mute", "unmute", "star"),
}
_CASES = [(_THREADS[source], verb) for source, verbs in _VERBS.items() for verb in verbs]


def _message(thread: str, name: str) -> IngestMessage:
    source, _, tid = thread.partition(":")
    return IngestMessage(
        source=source,
        subject="hey",
        from_name="Tom",
        from_address="tom@example.com",
        source_message_id=name,
        source_thread_id=tid,
        e2ee=source == "messenger",
        ts=1_700_000_000.0,
    )


@pytest.fixture
def app(tmp_path: Path) -> Iterator[BentoApp]:
    store = Store(":memory:")
    store.update_settings({f"{site}_mirror": {"enabled": True, "dry_run": False} for site in ("messages", "messenger")})
    yield BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="9.9.9")
    store.close()


def _seed(app: BentoApp, thread: str, *, names: tuple[str, ...] = ("a1", "a2")) -> str:
    """A conversation in the inbox, its first message unread and starred, with a triage label and a category."""
    store = app._store
    account = _ME if thread.startswith("gmail:") else thread.partition(":")[0]
    store.upsert_messages(account, [_message(thread, name) for name in names])
    _set(store, "UPDATE messages SET in_inbox = 1, inbox_reason = 'inbox-truth' WHERE thread_id = ?", thread)
    first = _one(store, "SELECT MIN(message_id) FROM messages WHERE thread_id = ?", thread)
    _set(store, "UPDATE messages SET unread = 1 WHERE message_id = ?", first)
    for path in ("@Action", "Starred", "Category/Updates"):
        if store.label_id_by_path(path) is None:
            store.create_label(path)
        _set(store, "INSERT INTO message_labels VALUES (?, ?)", first, store.label_id_by_path(path))
    return thread


def _set(store: Store, sql: str, *params: object) -> None:
    """Change a row behind the store's back, as time passing or another device would."""
    store._conn.execute(sql, params)
    store._conn.commit()


def _one(store: Store, sql: str, *params: object) -> Any:
    return store._conn.execute(sql, params).fetchone()[0]


def _window_passes(store: Store) -> None:
    _set(store, "UPDATE actions SET retry_after = '2001-01-01T00:00:00+00:00' WHERE retry_after != ''")


def _state(store: Store, thread: str) -> tuple[list[tuple[Any, ...]], list[tuple[Any, ...]]]:
    """Everything an action can change about a conversation."""
    rows = store._conn.execute(
        "SELECT message_id, in_inbox, unread, archived_at, inbox_reason FROM messages WHERE thread_id = ? ORDER BY 1",
        (thread,),
    )
    labels = store._conn.execute(
        "SELECT ml.message_id, l.path FROM message_labels ml JOIN labels l ON l.id = ml.label_id"
        " JOIN messages m ON m.message_id = ml.message_id WHERE m.thread_id = ? ORDER BY 1, 2",
        (thread,),
    )
    return [tuple(r) for r in rows], [tuple(r) for r in labels]


def _handed_out(store: Store) -> list[dict[str, Any]]:
    """What the extension gets when it asks now."""
    return [action for account in store.accounts_with_pending_actions() for action in store.pending_actions(account)]


def _post(app: BentoApp, path: str, **payload: object) -> dict[str, Any]:
    response = app.handle("POST", path, None, json.dumps(payload).encode())
    assert response.status == 200, response.body
    return json.loads(response.body)


def _press(app: BentoApp, action: str, *threads: str, **more: object) -> list[int]:
    """What the web app sends the moment an action is pressed; the ids it gets back."""
    confirmed = action in ("delete", "spam") and len(threads) == 1
    sent = {"action": action, "thread_ids": threads, "hold": True, "confirm_live": confirmed, **more}
    answer = _post(app, "/api/actions", **sent)
    assert answer["applied"] == len(threads)
    return [a["id"] for a in answer["actions"]]


def _undo(app: BentoApp, *ids: int) -> dict[str, Any]:
    return _post(app, "/api/actions/undo", ids=ids)


# --- Saved at the press, handed out when the hold ends ---


def test_a_press_is_saved_at_once_and_goes_out_when_the_window_has_passed(app: BentoApp) -> None:
    thread = _seed(app, _THREADS["gmail"])
    [action] = _press(app, "archive", thread)  # and the page is closed: nothing else ever comes from it
    assert all(row[1] == 0 for row in _state(app._store, thread)[0])
    assert _handed_out(app._store) == []
    _window_passes(app._store)
    assert [a["id"] for a in _handed_out(app._store)] == [action]


def test_the_extension_is_woken_when_the_hold_ends_not_at_the_press(
    app: BentoApp, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(_actions, "ACTION_UNDO_WINDOW", timedelta(seconds=0.4))
    _seed(app, _THREADS["gmail"])
    woken: list[tuple[float, int]] = []

    def extension() -> None:
        assert app._sync.wait_for_request(timeout=10)
        woken.append((time.monotonic(), len(_handed_out(app._store))))

    parked = threading.Thread(target=extension)
    parked.start()
    while not app._sync.status().connected:
        time.sleep(0.005)
    pressed = time.monotonic()
    _press(app, "archive", _THREADS["gmail"])
    parked.join()
    [(at, got)] = woken
    assert at - pressed >= 0.4
    assert at - pressed < 3
    assert got == 1


def test_a_wake_that_falls_between_two_polls_is_not_lost() -> None:
    sync = SyncCoordinator()
    for _ in range(3):
        sync.poke_in(0.0)
    assert sync.wait_for_request(timeout=5)
    assert not sync.wait_for_request(timeout=0.01)  # one wake, not three


def test_an_action_held_through_a_restart_still_goes_out_on_time(
    app: BentoApp, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(_actions, "ACTION_UNDO_WINDOW", timedelta(seconds=0.3))
    _seed(app, _THREADS["gmail"])
    _press(app, "archive", _THREADS["gmail"])
    restarted = BentoApp(app._store, web_dir=tmp_path, extension_dir=tmp_path, version="9.9.9")
    assert not restarted._drain_on_connect
    assert restarted._sync.wait_for_request(timeout=10)
    assert len(_handed_out(app._store)) == 1


def test_a_restart_wakes_for_every_hold_not_just_the_last(
    app: BentoApp, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for seconds, thread in ((0.3, _THREADS["gmail"]), (60, _THREADS["slack"])):
        monkeypatch.setattr(_actions, "ACTION_UNDO_WINDOW", timedelta(seconds=seconds))
        _press(app, "read", _seed(app, thread))
    restarted = BentoApp(app._store, web_dir=tmp_path, extension_dir=tmp_path, version="9.9.9")
    assert restarted._sync.wait_for_request(timeout=5)


def test_actions_due_together_share_a_wake(app: BentoApp) -> None:
    now = datetime.now(UTC)
    app._wake_for([(now + timedelta(seconds=s)).isoformat() for s in (3.4, 3.5, 3.6, 9.5)])
    assert [round(at - time.monotonic(), 1) for at in app._sync._alarms] == [3.6, 9.5]


def test_a_bulk_press_that_breaks_partway_keeps_and_reports_what_was_saved(
    app: BentoApp, monkeypatch: pytest.MonkeyPatch
) -> None:
    threads = [_seed(app, f"gmail:{n}", names=(f"b{n}",)) for n in range(3)]
    whole = app._store.perform_action

    def busy_at_the_second(action: str, thread: str, **how: Any) -> dict[str, Any] | None:
        if thread == threads[1]:
            raise sqlite3.OperationalError("database is locked")
        return whole(action, thread, **how)

    monkeypatch.setattr(app._store, "perform_action", busy_at_the_second)
    answer = _post(app, "/api/actions", action="archive", thread_ids=threads, hold=True)
    assert (answer["applied"], [a["thread_id"] for a in answer["actions"]]) == (1, threads[:1])
    assert len(app._sync._alarms) == 1  # the one that was saved still gets its wake
    assert _undo(app, answer["actions"][0]["id"])["refused"] == []


def test_an_action_nobody_can_undo_goes_out_at_once(app: BentoApp) -> None:
    _seed(app, _THREADS["gmail"])
    _post(app, "/api/actions", action="read", thread_ids=[_THREADS["gmail"]])  # opening a conversation
    assert [a["action"] for a in _handed_out(app._store)] == ["read"]


def test_a_read_on_opening_does_not_overtake_a_held_mark_unread(app: BentoApp) -> None:
    thread = _seed(app, _THREADS["gmail"])
    _press(app, "unread", thread)
    _post(app, "/api/actions", action="read", thread_ids=[thread])
    assert _handed_out(app._store) == []
    _window_passes(app._store)
    assert [a["action"] for a in _handed_out(app._store)] == ["unread", "read"]


# --- Undo in time ---


@pytest.mark.parametrize("archived", [False, True], ids=["in the inbox", "archived"])
@pytest.mark.parametrize(("thread", "verb"), _CASES)
def test_undo_restores_every_field_and_nothing_goes_out(app: BentoApp, thread: str, verb: str, archived: bool) -> None:
    _seed(app, thread)
    if archived:
        app._store.perform_action("archive", thread)
        _set(app._store, "UPDATE actions SET state = 'done', updated_at = '2001-01-01'")
    before = _state(app._store, thread)
    ids = _press(app, verb, thread)
    assert _undo(app, *ids) == {"undone": ids, "refused": []}
    assert _state(app._store, thread) == before
    _window_passes(app._store)
    assert _handed_out(app._store) == []
    assert _undo(app, *ids) == {"undone": ids, "refused": []}  # asked again: already so


def test_undo_of_an_action_that_stays_in_bento(app: BentoApp) -> None:
    app._store.update_settings({"messenger_mirror": {"enabled": False}})
    thread = _seed(app, _THREADS["messenger"])
    before = _state(app._store, thread)
    ids = _press(app, "archive", thread)
    assert _one(app._store, "SELECT state FROM actions") == "local"
    assert _undo(app, *ids)["undone"] == ids
    assert _state(app._store, thread) == before


def test_undo_reaches_the_other_devices(app: BentoApp) -> None:
    thread = _seed(app, _THREADS["gmail"])
    ids = _press(app, "archive", thread)
    _, gone, cursor = app._store.sync_delta("2001", [_ME])
    assert gone == [thread]
    _undo(app, *ids)
    back, gone, _ = app._store.sync_delta(cursor, [_ME])
    assert ([row.thread_id for row in back], gone) == ([thread], [])


def test_the_history_says_undo_did_it(app: BentoApp) -> None:
    thread = _seed(app, _THREADS["gmail"])
    [action] = _press(app, "archive", thread)
    mark = _one(app._store, "SELECT MAX(id) FROM message_history")
    _undo(app, action)
    causes = app._store._conn.execute("SELECT DISTINCT cause FROM message_history WHERE id > ?", (mark,)).fetchall()
    assert [c[0] for c in causes] == [f"undo of action {action}"]


def test_an_inbox_read_while_undo_is_on_offer_leaves_the_tab_alone(app: BentoApp) -> None:
    thread = _seed(app, _THREADS["gmail"])
    before = _state(app._store, thread)
    ids = _press(app, "archive", thread)
    app._store.set_inbox_truth(_ME, "gmail", {"gmail:elsewhere"}, floor="2001-01-01")
    _undo(app, *ids)
    assert _state(app._store, thread) == before
    _press(app, "archive", thread)
    _window_passes(app._store)
    app._store.set_inbox_truth(_ME, "gmail", {"gmail:elsewhere"}, floor="2001-01-01")
    assert "Category/Updates" not in [path for _, path in _state(app._store, thread)[1]]


def test_bulk_undo_and_bulk_hold(app: BentoApp) -> None:
    threads = [_seed(app, f"gmail:{n}", names=(f"b{n}",)) for n in range(3)]
    before = [_state(app._store, t) for t in threads]
    ids = _press(app, "trash", *threads)
    assert len(ids) == 3
    assert sorted(_undo(app, *ids)["undone"]) == ids
    assert [_state(app._store, t) for t in threads] == before
    _window_passes(app._store)
    assert _handed_out(app._store) == []


def test_undo_of_move_to_takes_the_label_off_too(app: BentoApp) -> None:
    store, thread = app._store, _seed(app, _THREADS["gmail"])
    label = store.create_label("Receipts").id
    messages = [row[0] for row in _state(store, thread)[0]]
    before = _state(store, thread)
    for message in messages:
        store.set_message_labels(message, [label], [])
    ids = _press(app, "archive", thread)
    assert _undo(app, *ids)["undone"] == ids
    for message in messages:
        store.set_message_labels(message, [], [label])
    assert _state(store, thread) == before


# --- Undo too late, or over something newer ---


def test_undo_after_the_extension_has_it_is_refused_and_changes_nothing(app: BentoApp) -> None:
    store, thread = app._store, _seed(app, _THREADS["gmail"])
    [action] = _press(app, "archive", thread)
    _window_passes(store)
    [handed] = _handed_out(store)
    archived = _state(store, thread)
    refused = {"undone": [], "refused": [{"id": action, "reason": "sent"}]}
    assert _undo(app, action) == refused
    # Gmail wasn't ready, so it waits in the queue again. It may still have landed.
    store.hold_action_not_ready(action, turn=handed["turn"])
    assert _undo(app, action) == refused
    store.complete_action(action, ok=True)
    assert _undo(app, action) == refused
    assert _state(store, thread) == archived


def test_a_refusal_by_gmail_still_puts_a_held_action_back(app: BentoApp) -> None:
    store, thread = app._store, _seed(app, _THREADS["gmail"])
    [action] = _press(app, "archive", thread)
    for _ in range(3):
        _window_passes(store)
        assert _handed_out(store)
        store.complete_action(action, ok=False, error="no")
    assert [(row[1], row[4]) for row in _state(store, thread)[0]] == [(1, "rollback")] * 2


def test_part_of_a_bulk_undo_can_be_too_late(app: BentoApp) -> None:
    gmail, slack = _seed(app, _THREADS["gmail"]), _seed(app, _THREADS["slack"])
    before = _state(app._store, slack)
    first, second = _press(app, "archive", gmail, slack)
    _window_passes(app._store)
    _handed_out(app._store)
    assert _undo(app, first, second) == {"undone": [second], "refused": [{"id": first, "reason": "sent"}]}
    assert _state(app._store, slack) == before


@pytest.mark.parametrize("thread", _THREADS.values())
def test_undo_leaves_a_newer_action_on_the_same_matter_alone(app: BentoApp, thread: str) -> None:
    _seed(app, thread)
    [mine] = _press(app, "unread", thread)
    [other] = _press(app, "read", thread)  # another device
    now = _state(app._store, thread)
    assert _undo(app, mine)["refused"] == [{"id": mine, "reason": "changed"}]
    assert _state(app._store, thread) == now
    # With the newer one undone as well, mine can be.
    assert _undo(app, other)["undone"] == [other]
    assert _undo(app, mine)["undone"] == [mine]


def test_undo_leaves_other_newer_changes_as_they_are(app: BentoApp) -> None:
    store, thread = app._store, _seed(app, _THREADS["gmail"])
    [archived] = _press(app, "archive", thread)
    _press(app, "read", thread)  # another matter: Undo of the archive goes ahead, and this stands
    store.upsert_messages(_ME, [_message(thread, "a3")])
    _set(store, "UPDATE messages SET in_inbox = 1, inbox_reason = 'ingest' WHERE message_id LIKE '%a3'")
    # A later read of Gmail put one message somewhere itself.
    _set(store, "UPDATE messages SET in_inbox = 0, inbox_reason = 'inbox-truth' WHERE message_id LIKE '%a1'")
    assert _undo(app, archived)["undone"] == [archived]
    rows = {row[0][-2:]: row for row in _state(store, thread)[0]}
    assert {name: (row[1], row[4]) for name, row in rows.items()} == {
        "a1": (0, "inbox-truth"),
        "a2": (1, "inbox-truth"),
        "a3": (1, "ingest"),
    }
    assert rows["a1"][2] == 0  # still read


def test_undo_wants_a_list_of_ids(app: BentoApp) -> None:
    for ids in (None, "1", ["1"], [True]):
        response = app.handle("POST", "/api/actions/undo", None, json.dumps({"ids": ids}).encode())
        assert response.status == 400
    assert _undo(app, 99) == {"undone": [], "refused": [{"id": 99, "reason": "unknown"}]}


# --- Two quick actions on one conversation ---


@pytest.mark.parametrize(
    ("thread", "first", "second"),
    [
        (_THREADS["messenger"], "archive", "unarchive"),
        (_THREADS["linkedin"], "archive", "unarchive"),
        (_THREADS["messages"], "archive", "trash"),
        (_THREADS["messages"], "unread", "read"),
        (_THREADS["slack"], "read", "unread"),
        (_THREADS["messenger"], "read", "unread"),
        (_THREADS["messenger"], "archive", "archive"),
        (_THREADS["linkedin"], "mute", "mute"),
        (_THREADS["gmail"], "archive", "unarchive"),
        (_THREADS["gmail"], "star", "unstar"),
    ],
)
def test_undo_of_the_second_action_leaves_the_first_on_its_way(
    app: BentoApp, thread: str, first: str, second: str
) -> None:
    _seed(app, thread)
    [one] = _press(app, first, thread)
    between = _state(app._store, thread)
    [two] = _press(app, second, thread)
    assert _undo(app, two)["undone"] == [two]
    assert _state(app._store, thread) == between
    _window_passes(app._store)
    assert [(a["id"], a["action"]) for a in _handed_out(app._store)] == [(one, first)]


def test_undo_of_the_second_action_revives_a_first_that_gave_way_to_it(app: BentoApp) -> None:
    store, thread = app._store, _seed(app, _THREADS["messenger"])
    [one] = _press(app, "archive", thread)
    _window_passes(store)
    [handed] = _handed_out(store)
    archived = _state(store, thread)
    [two] = _press(app, "unarchive", thread)
    store.hold_action_not_ready(one, turn=handed["turn"])  # it never landed, and the newer one is to go instead
    assert _undo(app, two)["undone"] == [two]
    assert _state(store, thread) == archived
    assert [(a["id"], a["action"]) for a in _handed_out(store)] == [(one, "archive")]


def test_the_first_action_goes_out_promptly_when_its_own_wake_has_passed(app: BentoApp) -> None:
    thread = _seed(app, _THREADS["slack"])
    _press(app, "read", thread)
    _window_passes(app._store)
    [two] = _press(app, "unread", thread)
    app._sync._alarms.clear()  # both went by while the second held the first back
    _undo(app, two)
    assert app._sync.wait_for_request(timeout=1)
    assert [a["action"] for a in _handed_out(app._store)] == ["read"]


def test_a_revived_action_does_not_wait_for_another_conversation(app: BentoApp) -> None:
    thread = _seed(app, _THREADS["slack"])
    _press(app, "read", thread)
    _window_passes(app._store)
    [two] = _press(app, "unread", thread)
    _press(app, "archive", _seed(app, _THREADS["gmail"]))  # held for a while yet
    _undo(app, two)
    assert app._sync.wait_for_request(timeout=1)
    assert [a["action"] for a in _handed_out(app._store)] == ["read"]


def test_a_repeat_of_an_action_already_out_there_can_be_undone_by_itself(app: BentoApp) -> None:
    store, thread = app._store, _seed(app, _THREADS["messenger"])
    [first] = _press(app, "archive", thread)
    _window_passes(store)
    assert _handed_out(store)
    _set(store, "UPDATE messages SET in_inbox = 1, archived_at = '', inbox_reason = 'ingest'")  # a new message
    before = _state(store, thread)
    [again] = _press(app, "archive", thread)
    assert again != first
    _window_passes(store)
    assert _handed_out(store) == []  # the site gets it once
    assert _undo(app, again)["undone"] == [again]
    assert _state(store, thread) == before


def test_undo_of_a_confirmed_delete_disarms_it(app: BentoApp) -> None:
    store, thread = app._store, _seed(app, _THREADS["messenger"])
    store.update_settings({"messenger_mirror": {"enabled": True, "dry_run": True}})
    [dry] = _press(app, "delete", thread, confirm_live=False)
    [live] = _press(app, "delete", thread)
    assert _handed_out(store) == []  # the confirm doesn't cut the window short
    _undo(app, live)
    _window_passes(store)
    assert [(a["id"], a["dry_run"]) for a in _handed_out(store)] == [(dry, True)]


def test_a_confirmed_delete_goes_out_live_after_a_dry_run(app: BentoApp) -> None:
    store, thread = app._store, _seed(app, _THREADS["messenger"])
    store.update_settings({"messenger_mirror": {"enabled": True, "dry_run": True}})
    _press(app, "delete", thread, confirm_live=False)
    _window_passes(store)
    assert [a["dry_run"] for a in _handed_out(store)] == [True]
    [live] = _press(app, "delete", thread)
    _window_passes(store)
    assert [(a["id"], a["dry_run"]) for a in _handed_out(store)] == [(live, False)]


# --- The same press sent twice ---


def test_the_same_press_applies_once(app: BentoApp) -> None:
    threads = [_seed(app, _THREADS["gmail"]), _seed(app, _THREADS["messenger"])]
    ids = _press(app, "archive", *threads, client_key="k1")
    assert _press(app, "archive", *threads, client_key="k1") == ids
    assert _one(app._store, "SELECT COUNT(*) FROM actions") == 2
    _undo(app, *ids)
    before = [_state(app._store, t) for t in threads]
    assert _press(app, "archive", *threads, client_key="k1") == ids  # a copy that arrives after the Undo
    assert [_state(app._store, t) for t in threads] == before
    assert _press(app, "archive", *threads, client_key="k2") != ids


def test_the_same_press_sent_twice_at_once_applies_once(app: BentoApp) -> None:
    thread = _seed(app, _THREADS["gmail"])
    got: list[list[int]] = []
    senders = [
        threading.Thread(target=lambda: got.append(_press(app, "star", thread, client_key="k"))) for _ in range(8)
    ]
    for sender in senders:
        sender.start()
    for sender in senders:
        sender.join()
    assert len(got) == 8
    assert all(ids == got[0] for ids in got)
    assert _one(app._store, "SELECT COUNT(*) FROM actions") == 1


def test_an_older_database_gains_the_new_columns(tmp_path: Path) -> None:
    db = tmp_path / "bento.db"
    store = Store(db)
    store.upsert_messages(_ME, [_message(_THREADS["gmail"], "a1")])
    store.perform_action("star", _THREADS["gmail"])
    for column in ("client_key", "prior"):
        _set(store, f"ALTER TABLE actions DROP COLUMN {column}")
    store.close()
    store = Store(db)
    [waiting] = _handed_out(store)
    assert waiting["action"] == "star"
    assert store.undo_actions([waiting["id"]]) == [{"id": waiting["id"], "outcome": "sent"}]
    store.close()
