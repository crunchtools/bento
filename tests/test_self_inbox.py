# SPDX-License-Identifier: AGPL-3.0-or-later
"""A message Scott sends only to himself lands in the inbox, on every source (a2813).

Self-to-self is Bento's main QE/QA path (Claude in Chrome tests by messaging Scott), so a Slack
self-DM, a Google Messages text to his own number, and a Gmail message to his own address must each
surface in the inbox and resurface unread like a received one. (Messenger shares the same server path;
its collector-side self-chat detection lands with a2795, so it is not exercised here.) Membership is
otherwise owned by the per-source inbox-truth sweep; a self thread is the exception, in the inbox on
its own identity. An ordinary SENT message to someone else keeps today's behaviour (out of the inbox).

The identity signal the collectors emit for a self message is ``from_address='self'`` (chat) /
``from_address==account`` (Gmail) with the ONLY recipient being Scott himself (``to='me'`` for chat,
his own address for Gmail). See store._rows.is_self_addressed.
"""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest

from bento.eml import IngestMessage
from bento.models import MESSAGES_ACCOUNT
from bento.store import Store

_PAST_TS = 1_700_000_000.0  # a stable past time (not the churning received_at)
_FUTURE_TS = 4_000_000_000.0  # newer than any archive stamp this test can take
_FLOOR = "2000-01-01T00:00:00+00:00"  # older than both, so the truth window includes them
_GMAIL = "jordan@example.com"


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    yield s
    s.close()


def _chat(
    mid: str,
    *,
    source: str,
    thread: str,
    from_address: str,
    to: str,
    chip: str = "DM",
    ts: float = _PAST_TS,
    unread: bool = False,
) -> IngestMessage:
    """One chat line as a collector saw it. ``from_address='self'`` + ``to='me'`` marks a self-note."""
    return IngestMessage(
        source=source,
        source_message_id=mid,
        source_thread_id=thread,
        from_name="me" if from_address == "self" else "Alex",
        from_address=from_address,
        to=to,
        chip=chip,
        subject="hi",
        ts=ts,
        unread=unread,
    )


def _gmail(mid: str, *, from_address: str, to: str, unread: bool = False) -> IngestMessage:
    """One Gmail message. from==to==the account's own address is a note-to-self."""
    return IngestMessage(
        source="gmail",
        source_message_id=mid,
        source_thread_id="t_" + mid,
        from_name="Jordan",
        from_address=from_address,
        to=to,
        subject="note to self",
        date="Mon, 1 Jan 2024 00:00:00 +0000",
        unread=unread,
    )


def _inbox_ids(store: Store, source: str) -> set[str]:
    return {r.thread_id for r in store.list_threads(source=source, inbox_only=True)}


def _row(store: Store, source: str) -> dict:
    [r] = store.list_threads(source=source, inbox_only=True)
    return {"thread_id": r.thread_id, "unread": r.unread}


# ---- per-source: a self message lands in the inbox, unread, at ingest --------------------------


@pytest.mark.parametrize(
    ("source", "account", "thread", "chip"),
    [
        ("slack", "", "D0ABC123", "DM"),  # a Slack self-DM (the live case from the brief)
        ("messages", MESSAGES_ACCOUNT, "cid_self", "DM"),  # a Google Messages text to his own number
    ],
)
def test_chat_self_message_lands_in_inbox_unread(store: Store, source, account, thread, chip) -> None:
    store.upsert_messages(account, [_chat("s1", source=source, thread=thread, from_address="self", to="me", chip=chip)])
    assert _inbox_ids(store, source) == {f"{source}:{thread}"}  # in the inbox the moment it is ingested
    assert _row(store, source)["unread"] is True  # and unread, like a received message


def test_gmail_self_message_lands_in_inbox_unread(store: Store) -> None:
    store.upsert_messages(_GMAIL, [_gmail("g1", from_address=_GMAIL, to=_GMAIL)])
    assert _inbox_ids(store, "gmail") == {"gmail:t_g1"}
    assert _row(store, "gmail")["unread"] is True


# ---- an ordinary SENT message to someone else keeps today's behaviour (stays OUT) --------------


@pytest.mark.parametrize(
    ("source", "account", "thread"),
    [
        ("slack", "", "D_contact"),
        ("messages", MESSAGES_ACCOUNT, "cid_contact"),
    ],
)
def test_chat_sent_to_a_contact_stays_out_of_the_inbox(store: Store, source, account, thread) -> None:
    # Scott's own line, but TO a contact: a sent-only thread, out of the inbox until the sweep says.
    store.upsert_messages(account, [_chat("s1", source=source, thread=thread, from_address="self", to="Alex")])
    assert _inbox_ids(store, source) == set()


def test_gmail_sent_to_someone_else_stays_out_of_the_inbox(store: Store) -> None:
    store.upsert_messages(_GMAIL, [_gmail("g1", from_address=_GMAIL, to="bob@example.com")])
    assert _inbox_ids(store, "gmail") == set()


# ---- a self thread is kept in the inbox by the truth sweep, never swept out --------------------


@pytest.mark.parametrize(
    ("source", "account", "thread"),
    [
        ("slack", "", "D0ABC123"),
        ("messages", MESSAGES_ACCOUNT, "cid_self"),
    ],
)
def test_full_truth_sweep_never_sweeps_a_self_thread_out(store: Store, source, account, thread) -> None:
    # A self-DM is not matched by Slack's "to:me" union and need not ride a DOM list, so a COMPLETE
    # inbox-truth sweep (remove=True) will not list it. It must still stay in the inbox.
    store.upsert_messages(account, [_chat("s1", source=source, thread=thread, from_address="self", to="me")])
    assert _inbox_ids(store, source) == {f"{source}:{thread}"}
    # A full sweep whose seen set does NOT include the self message: everything else in-window is swept
    # out, but the self thread survives.
    store.set_inbox_truth(account, source, {"someone-elses-id"}, floor=_FLOOR, remove=True)
    assert _inbox_ids(store, source) == {f"{source}:{thread}"}


# ---- archiving still works, and a NEW self message resurfaces the thread unread ----------------


def test_archived_self_thread_resurfaces_unread_on_a_new_self_message(store: Store) -> None:
    store.upsert_messages(
        MESSAGES_ACCOUNT, [_chat("s1", source="messages", thread="cid_self", from_address="self", to="me", ts=_PAST_TS)]
    )
    assert _inbox_ids(store, "messages") == {"messages:cid_self"}

    # Scott archives it the normal way: it drops out and stays out (a re-scrape of the same line keeps it out).
    assert store.perform_action("archive", "messages:cid_self") is not None
    assert _inbox_ids(store, "messages") == set()
    store.upsert_messages(
        MESSAGES_ACCOUNT, [_chat("s1", source="messages", thread="cid_self", from_address="self", to="me", ts=_PAST_TS)]
    )
    assert _inbox_ids(store, "messages") == set()

    # A genuinely NEW self message (a new row) resurfaces the thread, unread, like a received one.
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [_chat("s2", source="messages", thread="cid_self", from_address="self", to="me", ts=_FUTURE_TS)],
    )
    assert _inbox_ids(store, "messages") == {"messages:cid_self"}
    assert _row(store, "messages")["unread"] is True


def test_reading_a_self_note_sticks_across_a_rescrape(store: Store) -> None:
    # The self note ingests unread; once Scott reads it in Bento, a re-scrape of the same line (which the
    # source shows as read) must not resurrect the unread state.
    store.upsert_messages(
        MESSAGES_ACCOUNT, [_chat("s1", source="messages", thread="cid_self", from_address="self", to="me")]
    )
    assert _row(store, "messages")["unread"] is True
    assert store.perform_action("read", "messages:cid_self") is not None
    store.upsert_messages(
        MESSAGES_ACCOUNT, [_chat("s1", source="messages", thread="cid_self", from_address="self", to="me")]
    )
    assert _row(store, "messages")["unread"] is False


def test_a_slack_self_note_named_late_arrives_unread(store: Store) -> None:
    # a2909 / a3038 (Slack B1): Slack's page can hand a line over before it knows who wrote it or to whom, so it
    # is stored like a sent line -- read, and out of the inbox. The later read that names it as Scott's own note
    # must surface it UNREAD, like a received message, even when that read carries no unread flag of its own.
    # Regression: 90a28f3's _unread_without_the_read_locked kept the stored read flag for such a read, so a new
    # self-DM arrived already read (2 of 2 in the 0.10 Slack run).
    store.upsert_messages("", [_chat("s1", source="slack", thread="D0ABC123", from_address="", to="", unread=False)])
    assert _inbox_ids(store, "slack") == set()  # not yet known to be his: read, out of the inbox
    named = replace(_chat("s1", source="slack", thread="D0ABC123", from_address="self", to="me"), unread=None)
    store.upsert_messages("", [named])  # the read that names him as author and recipient, with no unread flag
    assert _inbox_ids(store, "slack") == {"slack:D0ABC123"}  # surfaced into the inbox (a2909)
    assert _row(store, "slack")["unread"] is True  # and unread, like a received message (a3038)


def _note(mid: str, words: str, ts: float = _PAST_TS) -> IngestMessage:
    note = _chat(mid, source="messages", thread="cid_self", from_address="self", to="me", ts=ts)
    return replace(note, snippet=words, body_text=words)


def test_collected_history_of_a_self_conversation_never_surfaces_it(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_note("Lcid_self_x", "latest")])
    assert store.perform_action("read", "messages:cid_self") is not None
    assert store.perform_action("archive", "messages:cid_self") is not None
    # The first history pass: old notes, plus the stored copy of the line already read.
    history = [_note("Mcid_self_1", "old"), _note("Mcid_self_2", "latest", _FUTURE_TS)]
    store.upsert_messages(MESSAGES_ACCOUNT, history)
    assert _inbox_ids(store, "messages") == set()
    detail = store.get_thread("messages:cid_self")
    assert detail is not None
    assert len(detail.messages) == 2
    assert not any(row.unread for row in store.list_threads(source="messages"))


def test_each_new_self_text_surfaces_once_even_after_the_last_was_archived(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_note("Lcid_self_x", "first")])
    assert store.perform_action("read", "messages:cid_self") is not None
    assert store.perform_action("archive", "messages:cid_self") is not None
    store.upsert_messages(MESSAGES_ACCOUNT, [_note("Lcid_self_x", "second", _FUTURE_TS)])
    assert _inbox_ids(store, "messages") == {"messages:cid_self"}
    assert _row(store, "messages")["unread"] is True
    assert store.perform_action("read", "messages:cid_self") is not None
    store.upsert_messages(
        MESSAGES_ACCOUNT, [_note("Lcid_self_x", "second", _FUTURE_TS), _note("Mcid_self_2", "second", _FUTURE_TS)]
    )
    assert _row(store, "messages")["unread"] is False


def test_collected_history_from_a_contact_is_never_unread(store: Store) -> None:
    # As the extension sends a collected bubble: no unread flag at all.
    bubble = {"source": "messages", "source_message_id": "Mcid_a_1", "source_thread_id": "cid_a", "from_name": "Alex"}
    store.upsert_messages(MESSAGES_ACCOUNT, [IngestMessage.from_json(bubble, "messages")])
    assert not any(row.unread for row in store.list_threads(source="messages"))


def test_a_text_conversation_under_his_own_name_is_his_unless_someone_else_speaks_in_it(store: Store) -> None:
    sent = IngestMessage(
        source="gmail", source_message_id="g1", from_name="Jordan Lee", from_address=_GMAIL, to="a@example.com"
    )
    store.upsert_account("gmail", _GMAIL)
    store.upsert_messages(_GMAIL, [sent])

    def named(thread: str, mid: str, **over: str) -> IngestMessage:
        line = _chat(f"{mid[0]}{thread}_{mid}", source="messages", thread=thread, from_address="self", to="Jordan Lee")
        return replace(line, **over)

    store.upsert_messages(MESSAGES_ACCOUNT, [named("own", "Lx"), named("own", "M1")])
    # A namesake who has answered, in this batch or before it, is a contact.
    theirs = {"from_name": "Jordan Lee", "from_address": "", "to": ""}
    store.upsert_messages(MESSAGES_ACCOUNT, [named("son", "Lx"), named("son", "M2", **theirs)])
    store.upsert_messages(MESSAGES_ACCOUNT, [named("son", "Lx", snippet="later", body_text="later")])
    assert _inbox_ids(store, "messages") == {"messages:own"}


def test_google_messages_self_chat_repaired_of_a_bare_you_line_takes_new_self_texts_unread(tmp_path: Path) -> None:
    # Google Messages B1 / a3023 repair: before a3022, a list line that read only "You:" (the preview Google Messages
    # shows while the page loads, before Scott's own words are there) was kept as a text from the CONTACT. That non-self
    # bubble makes the thread look like a two-party chat, so it isn't his note-to-self and a new self text arrives read.
    # The one-time repair (user_version 6) drops those bare "You:" bubbles, so the conversation is his own again and a
    # new self text arrives unread. Run on a file store so reopening runs the one-time repair.
    path = str(tmp_path / "bento.db")
    bare = replace(
        _chat("Mcid_self_~line_abc", source="messages", thread="cid_self", from_address="", to="me"),
        snippet="You:",
        body_text="You:",
    )
    store = Store(path)
    store.upsert_messages(MESSAGES_ACCOUNT, [_note("Lcid_self_x", "note to self"), bare])
    assert "You:" in [m.body_text for m in store.get_thread("messages:cid_self").messages]  # the bad bubble is stored

    store._conn.execute("PRAGMA user_version = 5")  # the version before this repair
    store.close()
    store = Store(path)  # reopening runs the one-time repair, once
    detail = store.get_thread("messages:cid_self")
    assert detail is not None
    assert "You:" not in [m.body_text for m in detail.messages]  # the bare "You:" bubble is dropped
    assert store._conn.execute("PRAGMA user_version").fetchone()[0] == 6

    # His own conversation again: a new self text arrives unread, like a received message (B1).
    store.upsert_messages(MESSAGES_ACCOUNT, [_note("Lcid_self_x", "another note", _FUTURE_TS)])
    [row] = [r for r in store.list_threads(source="messages", inbox_only=True) if r.thread_id == "messages:cid_self"]
    assert row.unread is True
    store.close()
