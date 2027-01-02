# SPDX-License-Identifier: AGPL-3.0-or-later
"""The copy of an unsent Bento reply in Gmail's Drafts (a2821): what is queued, what a report does to it,
and that Gmail's version wins whenever the two differ."""

from __future__ import annotations

import json
from typing import Any

import pytest

from bento.store import Store

ME = "you@example.com"


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    yield s
    s.close()


def _reply(store: Store, body: str = "Sounds good", kind: str = "reply", source: str = "gmail") -> int:
    draft = store.create_draft(
        ME,
        source,
        kind,
        thread_id=f"{source}:t1",
        gmail_thread_id="1a2c43cf139689bc",
        to_addr="a@example.com",
        body=body,
    )
    return int(draft["id"])


def _only(store: Store) -> dict[str, Any]:
    (order,) = store.pending_gmail_drafts(ME)
    return order


def _saved(store: Store, draft_id: int) -> dict[str, Any]:
    """Queue the draft and have Gmail take it."""
    store.copy_draft_to_gmail(draft_id)
    order = _only(store)
    store.settle_gmail_draft(order["id"], order["turn"], "saved", order["stamp_ms"])
    return order


def test_a_closed_reply_is_written_once_and_updated_only_when_its_words_change(store: Store) -> None:
    draft_id = _reply(store)
    assert store.accounts_with_pending_gmail_drafts() == []  # typing alone queues nothing
    order = _saved(store, draft_id)
    assert (order["body"], order["to"], order["discard"], order["saved_ms"]) == (
        "Sounds good",
        "a@example.com",
        False,
        0,
    )
    assert order["gmail_id"].startswith("msg-a:r")
    assert not store.copy_draft_to_gmail(draft_id)  # opened and closed with nothing changed
    assert store.accounts_with_pending_gmail_drafts() == []
    store.update_draft(draft_id, body="Sounds great")
    assert store.copy_draft_to_gmail(draft_id)
    again = _only(store)
    assert again["gmail_id"] == order["gmail_id"] and again["body"] == "Sounds great"
    assert again["saved_ms"] == order["stamp_ms"] and order["stamp_ms"] in again["known_ms"]


@pytest.mark.parametrize(("kind", "source"), [("forward", "gmail"), ("compose", "gmail"), ("reply", "messenger")])
def test_only_a_reply_to_a_gmail_conversation_is_copied(store: Store, kind: str, source: str) -> None:
    assert not store.copy_draft_to_gmail(_reply(store, kind=kind, source=source))
    assert not store.copy_draft_to_gmail(999)
    assert store.accounts_with_pending_gmail_drafts() == []


@pytest.mark.parametrize("ending", ["discarded", "emptied", "sent"])
def test_the_copy_goes_when_bentos_draft_does(store: Store, ending: str) -> None:
    draft_id = _reply(store)
    order = _saved(store, draft_id)
    if ending == "discarded":
        store.delete_draft(draft_id)
    elif ending == "emptied":
        store.update_draft(draft_id, body=" ")
        store.copy_draft_to_gmail(draft_id)
    else:
        store.complete_send(draft_id, ok=True)
    gone = _only(store)
    assert gone["discard"] and gone["gmail_id"] == order["gmail_id"]
    assert store.settle_gmail_draft(gone["id"], gone["turn"], "discarded")
    assert store.gmail_copies(ME) == set()


def test_a_copy_changed_in_gmail_is_never_touched_again(store: Store) -> None:
    draft_id = _reply(store)
    _saved(store, draft_id)
    store.update_draft(draft_id, body="Bento's words")
    store.copy_draft_to_gmail(draft_id)
    order = _only(store)
    assert store.settle_gmail_draft(order["id"], order["turn"], "left")
    assert store.gmail_copies(ME) == set()  # it is Gmail's draft now, so the drafts read shows it
    store.update_draft(draft_id, body="More words")
    assert not store.copy_draft_to_gmail(draft_id)
    store.delete_draft(draft_id)
    assert store.accounts_with_pending_gmail_drafts() == []  # not even discarding Bento's own reaches it


def test_an_edit_made_during_a_write_stays_queued_and_a_lost_report_is_still_ours(store: Store) -> None:
    draft_id = _reply(store)
    store.copy_draft_to_gmail(draft_id)
    first = _only(store)
    store.update_draft(draft_id, body="Second thoughts")
    store.copy_draft_to_gmail(draft_id)
    second = _only(store)  # the first write's report never came, but its stamp is remembered
    assert first["stamp_ms"] in second["known_ms"]
    store.settle_gmail_draft(first["id"], first["turn"], "saved", first["stamp_ms"])  # late
    third = _only(store)
    assert third["body"] == "Second thoughts" and third["saved_ms"] == first["stamp_ms"]


def test_a_draft_being_sent_is_left_alone_and_a_failure_waits_for_scott(store: Store) -> None:
    draft_id = _reply(store)
    store.copy_draft_to_gmail(draft_id)
    token = store.arm_draft(draft_id)
    assert token
    store.send_draft(draft_id, token)
    assert store.pending_gmail_drafts(ME) == []
    store.unqueue_draft(draft_id)
    order = _only(store)
    assert store.settle_gmail_draft(order["id"], order["turn"], "failed")
    assert store.pending_gmail_drafts(ME) == []  # not tried again by itself
    assert store.copy_draft_to_gmail(draft_id)  # but it is when he next closes the draft
    assert not store.settle_gmail_draft(order["id"], order["turn"], "nonsense")
    assert not store.settle_gmail_draft(999, 0, "saved")


def _sent(store: Store, draft_id: int) -> dict[str, Any]:
    token = store.arm_draft(draft_id)
    assert token
    store.send_draft(draft_id, token)
    (send,) = store.pending_sends(ME)
    return send


def test_a_send_says_whether_gmail_holds_a_copy(store: Store) -> None:
    copied = _reply(store)
    order = _saved(store, copied)
    send = _sent(store, copied)
    assert send["gmail_copy"]
    held = {"to": "a@example.com", "cc": "", "subject": "", "body": "Sounds good"}
    assert send["gmail_copy_held"] == {"id": order["gmail_id"], "saved_ms": order["stamp_ms"], **held}
    plain = _sent(store, int(store.create_draft(ME, "gmail", "compose", to_addr="b@example.com", body="hi")["id"]))
    assert (plain["gmail_copy"], plain["gmail_copy_held"]) == (False, None)


@pytest.mark.parametrize("field", ["to_addr", "cc_addr", "subject", "body"])
def test_a_copy_that_differs_from_the_draft_in_anything_is_not_its_copy(store: Store, field: str) -> None:
    draft_id = _reply(store)
    _saved(store, draft_id)
    store.update_draft(draft_id, **{field: "new@example.com"})  # and sent before the copy could follow
    send = _sent(store, draft_id)
    assert not send["gmail_copy"]
    assert "new@example.com" not in json.dumps(send["gmail_copy_held"])  # what Gmail has, not what he wrote since


@pytest.mark.parametrize("copy_gone", [True, False])
def test_a_refused_send_that_took_its_copy_out_gets_a_new_one_when_next_closed(store: Store, copy_gone: bool) -> None:
    draft_id = _reply(store)
    old = _saved(store, draft_id)
    _sent(store, draft_id)
    store.complete_send(draft_id, ok=False, error="not sent")
    if copy_gone:
        store.forget_gmail_copy(draft_id)
    assert store.copy_draft_to_gmail(draft_id) is copy_gone  # an untouched copy is still good
    writes = [o["gmail_id"] for o in store.pending_gmail_drafts(ME) if not o["discard"]]
    assert len(writes) == copy_gone and old["gmail_id"] not in writes


def test_content_is_kept_as_written_not_as_later_typed(store: Store) -> None:
    draft_id = _reply(store)
    store.copy_draft_to_gmail(draft_id)
    store.update_draft(draft_id, body="Still typing")  # autosaved, the editor is still open
    assert _only(store)["body"] == "Sounds good"
    kept = store._conn.execute("SELECT content FROM gmail_drafts").fetchone()[0]
    assert json.loads(kept)[3] == "Sounds good"


def test_a_deleted_drafts_id_is_never_handed_out_again(store: Store) -> None:
    # A stale discard of the old draft must not reach the new one (a2897 B5: a new message vanished this way).
    first = _reply(store, kind="compose")
    store.delete_draft(first)
    assert _reply(store, kind="compose") > first
