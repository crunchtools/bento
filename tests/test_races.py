# SPDX-License-Identifier: AGPL-3.0-or-later
"""Two things at once (a2828): a late report, a failed write, a read that began before a change."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from bento.eml import IngestMessage
from bento.store import SourceLabel, Store
from bento.store._constants import CUSTOMER_LABEL_PREFIX
from bento.webserver import BentoApp

from .test_store import _RH, _label_truth_setup, _msg, _relabel_setup


@pytest.fixture
def store() -> Iterator[Store]:
    s = Store(":memory:")
    yield s
    s.close()


def _set(store: Store, sql: str, *params: object) -> None:
    """Change a row behind the store's back, as time passing or another device would."""
    store._conn.execute(sql, params)
    store._conn.commit()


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
    _set(store, "UPDATE messages SET in_inbox = 1")
    with store._lock:  # a long write has its turn
        waiting = threading.Thread(target=change, args=(store,))
        waiting.start()
        time.sleep(0.05)
        cursor = datetime.now(UTC).isoformat()  # what that write stamps, and so the other device's cursor
        time.sleep(0.001)
    waiting.join()
    upserts, gone, _ = store.sync_delta(cursor, [_RH])
    assert "gmail:t0" in {u.thread_id for u in upserts} | set(gone)


# --- A report is about the try it names ---

_LONG_AGO = "2000-01-01T00:00:00+00:00"  # past every wait for a report
_STATE = "SELECT state FROM actions WHERE id = ?"


@pytest.fixture
def archived(store: Store) -> int:
    """An archive handed out twice, since the first try did not report in time. Returns its id."""
    store.upsert_messages(_RH, [_msg("m", source_thread_id="t1")])
    _set(store, "UPDATE messages SET in_inbox = 1")
    action = store.perform_action("archive", "gmail:t1")
    assert action is not None
    assert [a["turn"] for a in store.pending_actions(_RH)] == [1]
    _set(store, "UPDATE actions SET updated_at = ?", _LONG_AGO)
    assert store.accounts_with_pending_actions() == [_RH]
    assert [a["turn"] for a in store.pending_actions(_RH)] == [2]
    return int(action["id"])


@pytest.mark.parametrize("names_its_turn", [True, False])
def test_a_second_try_that_finds_nothing_to_do_does_not_undo_the_first(
    store: Store, archived: int, names_its_turn: bool
) -> None:
    first, second = (1, 2) if names_its_turn else (None, None)
    store.complete_action(archived, ok=True, turn=first)  # late, but it did land
    for _ in range(3):
        store.complete_action(archived, ok=False, error="not in the inbox", turn=second)
        store.hold_action_not_ready(archived, turn=second)
        store.note_messages_mirror_dryrun(archived, {}, turn=second)
    assert _one(store, _STATE, archived) == "done"
    assert _one(store, "SELECT in_inbox FROM messages") == 0


def test_the_first_try_failing_late_does_not_count_against_the_second(store: Store, archived: int) -> None:
    for _ in range(3):
        store.complete_action(archived, ok=False, error="no", turn=1)
        store.hold_action_not_ready(archived, turn=1)
        store.note_messages_mirror_dryrun(archived, {}, turn=1)
    assert _one(store, _STATE, archived) == "sent"
    assert _one(store, "SELECT attempts FROM actions") == 1  # the one that ran out of time
    store.complete_action(archived, ok=True, turn=2)
    assert _one(store, _STATE, archived) == "done"


def test_a_success_after_bento_gave_up_does_not_claim_the_change_is_still_there(store: Store, archived: int) -> None:
    for turn in (2, 3):
        store.complete_action(archived, ok=False, error="no", turn=turn)
        store.pending_actions(_RH)
    assert _one(store, _STATE, archived) == "failed"
    store.complete_action(archived, ok=True, turn=1)
    assert _one(store, _STATE, archived) == "failed"
    assert _one(store, "SELECT in_inbox FROM messages") == 1


@pytest.mark.parametrize("names_its_turn", [True, False])
def test_a_label_change_added_after_the_hand_out_still_goes_out(store: Store, names_its_turn: bool) -> None:
    _relabel_setup(store)
    triage = store.create_label("@Action").id
    path = CUSTOMER_LABEL_PREFIX + "Acme"
    customer = store.find_or_create_source_label(SourceLabel("gmail", path, "Acme", path), _RH).id
    for message_id in ("gmail:m1", "gmail:m3"):
        _set(store, "INSERT INTO message_labels (message_id, label_id) VALUES (?, ?)", message_id, triage)
    store.set_message_labels("gmail:m1", [customer], [])
    [first] = [a for a in store.pending_actions(_RH) if a["action"] == "delabel"]
    store.set_message_labels("gmail:m3", [customer], [])
    store.complete_action(first["id"], ok=True, turn=1 if names_its_turn else None)
    [again] = [a for a in store.pending_actions(_RH) if a["action"] == "delabel"]
    assert (again["id"], again["turn"]) == (first["id"], 2)
    store.complete_action(first["id"], ok=True, turn=2 if names_its_turn else None)
    assert _one(store, _STATE, first["id"]) == "done"


@pytest.fixture
def resent(store: Store) -> int:
    """A message that ran out of time and that he sent again. Returns the draft's id."""
    draft_id = int(store.create_draft(_RH, "gmail", "compose", to_addr="someone@example.com", body="words")["id"])
    for turn in (1, 2):
        store.send_draft(draft_id, store.arm_draft(draft_id, confirm_resend=turn == 2) or "")
        if turn == 1:
            assert [s["turn"] for s in store.pending_sends(_RH)] == [1]
            _set(store, "UPDATE drafts SET updated_at = ?", _LONG_AGO)
            store.accounts_with_pending_sends()
    return draft_id


def test_a_send_that_did_go_out_stops_the_retry_still_waiting(store: Store, resent: int) -> None:
    store.complete_send(resent, ok=True, turn=1)
    assert store.pending_sends(_RH) == []
    assert store.get_draft(resent)["state"] == "sent"


def test_a_late_failure_does_not_touch_the_retry(store: Store, resent: int) -> None:
    store.complete_send(resent, ok=False, error="no", turn=1)
    assert store.get_draft(resent)["state"] == "queued"
    assert [s["turn"] for s in store.pending_sends(_RH)] == [2]
    store.complete_send(resent, ok=False, error="no", turn=1)
    store.requeue_send(resent, "busy", turn=1)
    assert store.get_draft(resent)["state"] == "sending"
    store.complete_send(resent, ok=True, turn=1)
    store.complete_send(resent, ok=False, error="no", turn=2)
    assert store.get_draft(resent)["state"] == "sent"


def test_reports_over_http_name_their_turn(store: Store, app: BentoApp, archived: int, resent: int) -> None:
    store.pending_sends(_RH)
    for path, row_id in (("actions", archived), ("sends", resent)):
        for more in ({}, {"retry": True}, {"dry_run": path == "actions"}):
            result = {"id": row_id, "turn": 1, "ok": False, "error": "no", **more}
            _post(app, f"/api/{path}/report", {"results": [result]})
    assert _one(store, _STATE, archived) == "sent"
    assert store.get_draft(resent)["state"] == "sending"


def test_an_older_database_gains_the_new_columns_in_place(tmp_path: Path) -> None:
    db = tmp_path / "bento.db"
    store = Store(db)
    draft = store.create_draft(_RH, "gmail", "compose", to_addr="someone@example.com", body="words")
    _set(store, "ALTER TABLE actions DROP COLUMN turn")
    _set(store, "ALTER TABLE drafts DROP COLUMN turn")
    _set(store, "ALTER TABLE drafts DROP COLUMN maybe_sent")
    store.close()
    store = Store(db)
    store.send_draft(draft["id"], store.arm_draft(draft["id"]) or "")
    assert [s["turn"] for s in store.pending_sends(_RH)] == [1]
    store.close()


# --- A message that may have gone out is not sent again until he says so ---


@pytest.fixture
def app(store: Store, tmp_path: Path) -> BentoApp:
    return BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="0")


def _post(app: BentoApp, path: str, body: dict[str, object]) -> tuple[int, dict[str, Any]]:
    answer = app.handle("POST", path, None, json.dumps(body).encode())
    return answer.status, json.loads(answer.body)


@pytest.fixture
def taken(store: Store) -> int:
    """A message the extension has taken to send. Returns the draft's id."""
    draft_id = int(store.create_draft(_RH, "gmail", "reply", thread_id="gmail:t1", body="words")["id"])
    store.send_draft(draft_id, store.arm_draft(draft_id) or "")
    store.pending_sends(_RH)
    return draft_id


@pytest.mark.parametrize(
    "report",
    [
        None,  # none at all
        {"maybe_sent": True},
        {"maybe_sent": True, "error": "no answer from the tab", "retry": True},
        {"error": "Slack didn't confirm the send; check Slack before retrying"},  # an older extension
        {"error": "no answer from Messenger; check it before sending again"},
        {"error": "no answer from Google Messages; check it before trying again"},
    ],
)
def test_a_message_that_may_have_gone_out_needs_his_word_to_go_again(
    store: Store, app: BentoApp, taken: int, report: dict[str, object] | None
) -> None:
    if report is None:
        _set(store, "UPDATE drafts SET updated_at = ?", _LONG_AGO)
        store.accounts_with_pending_sends()
    else:
        _post(app, "/api/sends/report", {"results": [{"id": taken, "turn": 1, "ok": False, **report}]})
    assert store.pending_sends(_RH) == []
    assert [d["maybe_sent"] for d in store.failed_sends_since("")] == [True]
    store.update_draft(taken, body="better words")  # an edit does not make it safe
    [listed] = store.list_drafts()
    assert (listed["state"], listed["maybe_sent"]) == ("draft", True)
    assert store.create_draft(_RH, "gmail", "reply", thread_id="gmail:t1")["id"] != taken  # nor is it picked up again
    refused = _post(app, f"/api/drafts/{taken}/arm", {})
    assert refused == (409, {"error": "it may already have been sent", "maybe_sent": True})
    status, armed = _post(app, f"/api/drafts/{taken}/arm", {"confirm_resend": True})
    assert status == 200
    assert _post(app, f"/api/drafts/{taken}/send", armed)[1]["state"] == "queued"


def test_a_message_that_plainly_failed_goes_again_on_one_press(store: Store, app: BentoApp, taken: int) -> None:
    _post(app, "/api/sends/report", {"results": [{"id": taken, "turn": 1, "ok": False, "error": "no Slack tab"}]})
    assert store.get_draft(taken)["maybe_sent"] is False
    assert _post(app, f"/api/drafts/{taken}/arm", {})[0] == 200


def test_stopping_a_second_send_still_leaves_the_warning(store: Store, taken: int) -> None:
    store.complete_send(taken, ok=None)
    store.send_draft(taken, store.arm_draft(taken, confirm_resend=True) or "")
    store.unqueue_draft(taken)
    assert store.arm_draft(taken) is None


# --- A read that began before a change does not undo it ---


def _landed_long_ago(store: Store) -> None:
    _set(store, "UPDATE actions SET state = 'done', created_at = ?, updated_at = ?", _LONG_AGO, _LONG_AGO)


def _labels(store: Store) -> object:
    return _one(store, "SELECT COUNT(*) FROM message_labels WHERE message_id = 'gmail:m3'")


@pytest.mark.parametrize("read", ["a page-through of the label", "the drawn row", "Gmail's own label ids"])
def test_a_read_from_before_a_label_change_does_not_undo_it(store: Store, read: str) -> None:
    ids = _label_truth_setup(store)

    def stale(on: bool) -> None:
        if read == "a page-through of the label":
            store.set_label_truth(_RH, "gmail", "Customers/Acme", {"gmail:m3"} if on else set(), floor="2000-01-01")
        elif read == "the drawn row":
            store.sync_message_source_labels("gmail:m3", "gmail", ["Customers/Acme"] if on else [])
        else:
            store.apply_gmail_user_labels(_RH, {"gmail:m3": ["^x_1"] if on else []})

    store.set_message_labels("gmail:m3", [ids["Customers/Acme"]], [])
    stale(on=False)
    assert _labels(store) == 1
    [action] = store.pending_actions(_RH)
    store.complete_action(action["id"], ok=True)
    stale(on=False)  # it has only just landed
    assert _labels(store) == 1
    _landed_long_ago(store)
    stale(on=False)  # by now this is Gmail's word
    assert _labels(store) == 0
    store.set_message_labels("gmail:m3", [ids["Customers/Acme"]], [])
    _landed_long_ago(store)
    store.set_message_labels("gmail:m3", [], [ids["Customers/Acme"]])
    stale(on=True)
    assert _labels(store) == 0


@pytest.mark.parametrize("asks", ["the drawn row's labels", "a Messenger chat shown read"])
def test_what_is_asked_row_by_row_costs_the_same_however_much_is_on_its_way(store: Store, asks: str) -> None:
    store.upsert_messages(_RH, [_seen("gmail", unread=False)])
    store.upsert_messages("messenger", [_seen("messenger", unread=True)])

    def steps() -> int:
        """How much work SQLite does for one row."""
        _set(store, "UPDATE messages SET unread = 1 WHERE source = 'messenger'")
        count = [0]
        store._conn.set_progress_handler(lambda: count.__setitem__(0, count[0] + 1), 1)
        if asks == "the drawn row's labels":
            store.sync_message_source_labels("gmail:a1", "gmail", [])
        else:
            with store._tx():
                store._clear_messenger_thread_read_locked("messenger:c1", False)
        store._conn.set_progress_handler(None, 0)
        return count[0]

    before = steps()
    store._conn.executemany(
        "INSERT INTO actions (action, thread_id, account, state, created_at, updated_at)"
        " VALUES (?, ?, ?, 'queued', ?, ?)",
        [(verb, f"gmail:other{n}", _RH, _LONG_AGO, _LONG_AGO) for n in range(300) for verb in ("relabel", "unread")],
    )
    store._conn.commit()
    assert steps() <= before + 20


def _seen(source: str, unread: bool, line: str = "hello", row: str = "L") -> IngestMessage:
    """One conversation's row (or, for ``row`` "M", a message in it) as the page showed it."""
    row_id = "a1" if source == "gmail" else f"{row}c1"
    return IngestMessage(
        source=source,
        source_message_id=row_id,
        source_thread_id="c1",
        subject="hi",
        snippet=line,
        from_address="a@example.com",
        unread=unread,
    )


@pytest.mark.parametrize("source", ["gmail", "messages", "messenger", "linkedin"])
def test_a_row_from_before_a_read_mark_does_not_undo_it(store: Store, source: str) -> None:
    store.update_settings({"messages_mirror": {"enabled": True}, "messenger_mirror": {"enabled": True}})
    account = _RH if source == "gmail" else source
    store.upsert_messages(account, [_seen(source, unread=True)])
    store.perform_action("read", f"{source}:c1")
    store.upsert_messages(account, [_seen(source, unread=True)])
    assert _one(store, "SELECT MAX(unread) FROM messages") == 0
    _landed_long_ago(store)
    store.upsert_messages(account, [_seen(source, unread=True)])  # the list row still shows unread
    # Gmail/Messages/LinkedIn trust the site once a read has landed, so a later unread is a genuine re-mark.
    # Messenger does NOT: its Chats list keeps a chat's SUMMARY row ("L") bold even after a mark-read mirror has
    # landed (a2873), so an unchanged-preview re-light is a stale list state, not a fresh unread -- the read holds.
    assert _one(store, "SELECT MAX(unread) FROM messages") == (0 if source == "messenger" else 1)
    if source == "messenger":
        # Only a genuinely newer line (a changed preview) re-lights it: the read held the line it was made on.
        store.upsert_messages(account, [_seen(source, unread=True, line="are you there?")])
        assert _one(store, "SELECT MAX(unread) FROM messages") == 1


@pytest.mark.parametrize("source", ["messages", "linkedin"])
def test_a_new_line_shows_unread_while_a_read_mark_is_on_its_way(store: Store, source: str) -> None:
    store.update_settings({"messages_mirror": {"enabled": True}})
    store.upsert_messages(source, [_seen(source, unread=True), _seen(source, unread=True, row="M")])
    store.perform_action("read", f"{source}:c1")
    store.upsert_messages(source, [_seen(source, unread=True), _seen(source, unread=True, row="M")])
    assert _one(store, "SELECT MAX(unread) FROM messages") == 0
    store.upsert_messages(source, [_seen(source, unread=True, line="are you there?")])
    assert _one(store, "SELECT MAX(unread) FROM messages") == 1


def test_a_text_read_only_in_bento_stays_read_until_a_new_one_comes(store: Store) -> None:
    # messages_mirror is on by default (a2870); disable it so this exercises the Bento-local read path.
    store.update_settings({"messages_mirror": {"enabled": False, "dry_run": True}})
    store.upsert_messages("messages", [_seen("messages", unread=True), _seen("messages", unread=True, row="M")])
    action = store.perform_action("read", "messages:c1")
    assert action is not None
    assert action["state"] == "local"  # Google Messages never hears of it
    store.upsert_messages("messages", [_seen("messages", unread=True), _seen("messages", unread=True, row="M")])
    assert _one(store, "SELECT MAX(unread) FROM messages") == 0
    store.upsert_messages("messages", [_seen("messages", unread=True, line="are you there?")])
    assert _one(store, "SELECT MAX(unread) FROM messages") == 1


def test_reading_slack_again_keeps_what_its_sidebar_said(store: Store) -> None:
    store.upsert_messages("workspace", [_seen("slack", unread=False)])
    store.set_slack_unread([("c1", True)])
    store.upsert_messages("workspace", [_seen("slack", unread=False)])  # a read of the messages can't tell
    assert _one(store, "SELECT unread FROM messages") == 1


@pytest.mark.parametrize("source", ["messages", "slack", "linkedin"])
def test_a_read_from_before_a_reaction_does_not_undo_it(store: Store, source: str) -> None:
    account = "workspace" if source == "slack" else source
    row_id = "1735241234.001200" if source == "slack" else "Mc1_a"
    thumb = [{"emoji": "👍", "count": 1}]

    def read(reactions: list[dict[str, object]]) -> str:
        message = replace(_seen(source, unread=False), source_message_id=row_id, source_thread_id="D1")
        store.upsert_messages(account, [replace(message, reactions=json.dumps(reactions), reactions_read=True)])
        return str(_one(store, "SELECT reactions FROM messages"))

    read([])
    store.queue_messenger_react(f"{source}:D1", row_id, "👍")
    assert "👍" in read([])
    assert "❤" in read([*thumb, {"emoji": "❤", "count": 1}])  # a read that shows his counts in full
    _landed_long_ago(store)
    assert read([]) == ""
    read(thumb)
    store.queue_messenger_react(f"{source}:D1", row_id, "👍", remove=True)
    assert "👍" not in read(thumb)


def test_a_chat_moved_back_to_the_inbox_survives_a_read_from_before(store: Store) -> None:
    store.update_settings({"messenger_mirror": {"enabled": True}})
    store.upsert_messages("messenger", [_seen("messenger", unread=False)])
    _set(store, "UPDATE messages SET ts_utc = '2020-01-01T00:00:00+00:00'")
    store.perform_action("unarchive", "messenger:c1")
    store.set_inbox_truth("messenger", "messenger", {"messenger:elsewhere"}, floor="2000-01-01")
    assert _one(store, "SELECT in_inbox FROM messages") == 1
    _set(store, "UPDATE actions SET updated_at = ?", _LONG_AGO)  # still on its way, for a while now
    store.reconcile_inbox_from_walk("messenger", "messenger", {"messenger:elsewhere"})
    assert _one(store, "SELECT in_inbox FROM messages") == 1


# --- A message on its way is not changed under the extension ---


def test_a_message_being_sent_can_be_neither_edited_nor_deleted(
    store: Store, app: BentoApp, taken: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("bento.webserver._threads.draft_reply", lambda *_args: "the model's words")
    path = f"/api/drafts/{taken}"
    assert app.handle("PATCH", path, None, b'{"body": "other words"}').status == 409
    assert _post(app, f"{path}/ai", {})[0] == 409
    assert app.handle("DELETE", path, None, b"").status == 409
    assert (store.get_draft(taken)["state"], store.get_draft(taken)["body"]) == ("sending", "words")
    store.complete_send(taken, ok=False, error="no", turn=1)
    assert app.handle("PATCH", path, None, b'{"body": "other words"}').status == 200
    assert app.handle("DELETE", path, None, b"").status == 200
    assert app.handle("DELETE", path, None, b"").status == 404


def test_a_message_waiting_to_go_keeps_its_words_but_can_be_dropped(store: Store) -> None:
    draft_id = store.create_draft(_RH, "gmail", "compose", to_addr="someone@example.com", body="words")["id"]
    store.send_draft(draft_id, store.arm_draft(draft_id) or "")
    store.update_draft(draft_id, body="typed after Send")
    assert store.get_draft(draft_id)["body"] == "words"
    assert store.delete_draft(draft_id) is True
    assert store.pending_sends(_RH) == []
