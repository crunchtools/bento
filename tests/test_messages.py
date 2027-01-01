# SPDX-License-Identifier: AGPL-3.0-or-later
"""The "messages" source (Google Messages / SMS-RCS), built to Slack parity.

A text conversation is stored, grouped, rendered DM-style and routed to the personal
provider exactly like a Slack DM -- never coerced to gmail and never summarised on Vertex.
These mirror the Slack/Gmail cases in test_store.py and test_models.py.
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from bento import models
from bento.eml import IngestMessage, parse_eml
from bento.models import MESSAGES_ACCOUNT
from bento.store import CountScope, Store
from bento.store._constants import ACTION_MAX_RETRIES
from bento.webserver import BentoApp

# A Google Messages conversation id is an opaque, colon-free token; its message ids likewise.
_CID = "cid_abc123"
_PAST_TS = 1_700_000_000.0  # 2023-11-14T22:13:20 UTC -- a stable past time (not the churning received_at).
_FUTURE_TS = 4_000_000_000.0  # 2096 -- newer than any archive stamp this test can take.
_FLOOR = "2000-01-01T00:00:00+00:00"  # older than both timestamps, so the truth window includes them.


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    yield s
    s.close()


# A 1x1 PNG, base64 -- the bytes a content script would capture from a rendered image.
_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC"


def _text(
    source_message_id: str,
    *,
    source_thread_id: str = _CID,
    from_name: str = "Alex",
    from_address: str = "alex",
    to: str = "",
    subject: str = "hi",
    chip: str = "DM",
    ts: float = _PAST_TS,
    unread: bool = False,
    photos: tuple[dict[str, str], ...] = (),
) -> IngestMessage:
    """One Google Messages text, as the collector saw it."""
    return IngestMessage(
        source="messages",
        source_message_id=source_message_id,
        source_thread_id=source_thread_id,
        from_name=from_name,
        from_address=from_address,
        to=to,
        subject=subject,
        chip=chip,
        ts=ts,
        unread=unread,
        photos=photos,
    )


# ---- 1. stored as its own source, not coerced to gmail ----------------------


def test_messages_ingest_keeps_its_source_and_composes_a_parseable_eml(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("Labc123_xyz", subject="on my way")])
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    assert detail.source == "messages"  # NOT coerced to gmail
    assert detail.thread_id == f"messages:{_CID}"
    message = detail.messages[0]
    assert message.message_id == "messages:Labc123_xyz"  # f"{source}:{source_message_id}"
    assert message.eml.strip()  # a non-empty .eml was composed
    assert parse_eml(message.eml) is not None  # and it parses back


# ---- 2. one conversation id -> one thread -----------------------------------


def test_two_texts_in_one_conversation_collapse_into_one_thread(store: Store) -> None:
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [
            _text("m1", subject="dinner?", ts=_PAST_TS),
            _text("m2", subject="sure", from_name="me", from_address="self", ts=_PAST_TS + 60),
        ],
    )
    assert (
        store.count_threads(CountScope(source="messages")) == 1
    )  # grouped on the conversation id, not split per message
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    assert len(detail.messages) == 2


# ---- 3. DM-style rendering (no email subject-title) --------------------------


def test_dm_renders_with_the_other_party_and_the_dm_chip(store: Store) -> None:
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [
            _text("m1", from_name="Alex", from_address="alex", subject="Running late", ts=_PAST_TS),
            _text("m2", from_name="me", from_address="self", subject="No worries", ts=_PAST_TS + 60),
        ],
    )
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    # DM-style, like a Slack DM: the other party's latest non-self line, prefixed with "DM with <name>".
    assert detail.title == "DM with Alex — Running late"
    assert detail.participants == ("Alex", "me")
    # Not an email-style subject-title: the chip-prefixed title is not the bare latest subject.
    assert detail.subject == "No worries"
    assert detail.title != detail.subject


def test_group_dm_renders_with_every_other_party(store: Store) -> None:
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [
            _text("m1", from_name="Alex", from_address="alex", subject="Can you review?", chip="Group DM", ts=_PAST_TS),
            _text("m2", from_name="Bri", from_address="bri", subject="On it", chip="Group DM", ts=_PAST_TS + 60),
            _text("m3", from_name="me", from_address="self", subject="thanks", chip="Group DM", ts=_PAST_TS + 120),
        ],
    )
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    # Group DM: the chip lists the other parties and the title carries the latest non-self line.
    assert detail.title == "Group DM: Alex, Bri — On it"
    assert detail.participants == ("Alex", "Bri", "me")


# ---- 3b. the inbox list's name column names the contact, never a bare "me" ----


def test_list_name_names_the_contact_when_the_only_line_is_mine(store: Store) -> None:
    # The common case behind a2771: a text conversation whose one stored row is Scott's own.
    # The sender is "me"; the contact rides the row's recipients (to_line).
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [_text("m1", from_name="me", from_address="self", to="Jordan", subject="running late", ts=_PAST_TS)],
    )
    row = store.list_threads()[0]
    # Gmail-style "contact, me" -- never the bare "me" the screenshot showed.
    assert row.participants == ("Jordan", "me")


def test_list_name_puts_the_contact_first_and_me_last(store: Store) -> None:
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [
            _text("m1", from_name="Alex", from_address="alex", to="Alex", subject="dinner?", ts=_PAST_TS),
            _text("m2", from_name="me", from_address="self", to="Alex", subject="sure", ts=_PAST_TS + 60),
        ],
    )
    row = store.list_threads()[0]
    assert row.participants == ("Alex", "me")


def test_list_name_dedupes_a_contact_by_full_name(store: Store) -> None:
    # a2807: the contact is a sender by full name AND rides the to_line by full name. The sender
    # column shortens "Mike Panetta" to "Mike", so without deduping the row read the same person
    # twice -- "Mike, Mike Panetta, me". Keep the fuller name only.
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [
            _text("m1", from_name="Mike Panetta", from_address="mike", to="", subject="here?", ts=_PAST_TS),
            _text("m2", from_name="me", from_address="self", to="Mike Panetta", subject="omw", ts=_PAST_TS + 60),
        ],
    )
    row = store.list_threads()[0]
    assert row.participants == ("Mike Panetta", "me")


def test_list_name_keeps_two_distinct_full_names_sharing_a_first_name(store: Store) -> None:
    # Guard for a2807's dedupe: "Mike Jones" and "Mike Panetta" share a first name but are two
    # people -- both survive, never collapsed onto one.
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [
            _text(
                "m1",
                from_name="Mike Jones",
                from_address="mjones",
                to="",
                chip="Group DM",
                subject="hi",
                ts=_PAST_TS,
            ),
            _text(
                "m2",
                from_name="Mike Panetta",
                from_address="mpanetta",
                to="",
                chip="Group DM",
                subject="yo",
                ts=_PAST_TS + 60,
            ),
            _text(
                "m3",
                from_name="me",
                from_address="self",
                to="Mike Jones, Mike Panetta",
                chip="Group DM",
                subject="hey",
                ts=_PAST_TS + 120,
            ),
        ],
    )
    row = store.list_threads()[0]
    assert row.participants == ("Mike Jones", "Mike Panetta", "me")


# ---- 4. unread ingests as unread --------------------------------------------


def test_unread_text_ingests_as_unread(store: Store) -> None:
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [
            _text("u1", subject="ping", unread=True),
            _text("r1", source_thread_id="cid_read", subject="seen", unread=False),
        ],
    )
    rows = {r.thread_id: r for r in store.list_threads(source="messages")}
    assert rows[f"messages:{_CID}"].unread is True  # the unread text drives the bold treatment
    assert rows["messages:cid_read"].unread is False


# ---- 5. provider routing: messages is personal by design --------------------


def test_messages_account_is_personal_and_routes_to_openrouter() -> None:
    # Texts are private: the Messages account is personal BY DESIGN, so it must never reach Vertex.
    assert models.is_personal("messages", {}) is True
    # An empty allowlist means "all Vertex" for ordinary accounts, but must NOT demote Messages.
    assert models.is_personal("messages", {"openrouter_accounts": []}) is True
    assert models.provider_for("messages", {}) == "openrouter"
    # Contrast: a Red Hat (or any other) address stays Vertex.
    assert models.is_personal("worker@example.com", {}) is False
    assert models.provider_for("worker@example.com", {}) == "vertex"


# ---- 6. inbox membership is owned by set_inbox_truth ------------------------


def _in_inbox_thread_ids(store: Store) -> set[str]:
    return {r.thread_id for r in store.list_threads(source="messages", inbox_only=True)}


def test_freshly_ingested_text_is_out_of_the_inbox_until_set_inbox_truth(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", subject="hey")])
    # upsert ignores in_inbox; a brand-new row defaults OUT of the inbox.
    assert _in_inbox_thread_ids(store) == set()

    # Add-only truth pass with the raw (colon-free) source_message_id brings the conversation in.
    added, removed = store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", {"m1"}, floor=_FLOOR, remove=False)
    assert added == 1
    assert removed == 0
    assert _in_inbox_thread_ids(store) == {f"messages:{_CID}"}


def test_listed_conversation_older_than_the_floor_still_enters_the_inbox(store: Store) -> None:
    # The Messages list is the whole truth: a conversation Google still lists is in the inbox even when it
    # is OLDER than the sync-window floor (seen live: such chats sat out).
    # The floor still gates removal, never the add, for a full-list DOM source.
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", subject="old but listed", ts=_PAST_TS)])
    newer_floor = "2024-06-01T00:00:00+00:00"  # AFTER the row's ts, so a floored add would skip it
    added, _ = store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", {"m1"}, floor=newer_floor, remove=False)
    assert added == 1
    assert _in_inbox_thread_ids(store) == {f"messages:{_CID}"}


# ---- 7. resurrection guard: an archived text stays archived ------------------


def test_archived_text_is_not_resurrected_but_a_newer_message_brings_it_back(store: Store) -> None:
    # Ingest with a STABLE past ts so the archive guard compares ts_utc, not the churning received_at.
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", subject="old text", ts=_PAST_TS)])
    store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", {"m1"}, floor=_FLOOR, remove=False)
    assert _in_inbox_thread_ids(store) == {f"messages:{_CID}"}

    # Archive it the way the app does: Bento-local, stamping archived_at (now) and dropping it out.
    assert store.perform_action("archive", f"messages:{_CID}") is not None
    assert _in_inbox_thread_ids(store) == set()

    # A re-run of the add-only truth pass must NOT resurrect it: the message is older than the stamp.
    added, _ = store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", {"m1"}, floor=_FLOOR, remove=False)
    assert added == 0
    assert _in_inbox_thread_ids(store) == set()

    # A genuinely newer message in the same conversation DOES bring it back (Gmail semantics).
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m2", subject="new text", from_address="alex", ts=_FUTURE_TS)])
    added, _ = store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", {"m2"}, floor=_FLOOR, remove=False)
    assert added == 1
    assert _in_inbox_thread_ids(store) == {f"messages:{_CID}"}


def test_archived_text_with_no_machine_ts_is_not_resurrected_by_a_re_scrape(store: Store) -> None:
    # A list-row text can arrive with NO machine ts (the Messages web client exposes none for a
    # relative label). The archive guard then falls back to received_at -- which upsert must keep
    # STABLE across re-scrapes, or a no-op re-ingest would churn received_at past the archive stamp
    # and wrongly resurrect the conversation (gatehouse a2760, HIGH).
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", subject="old text", ts=None)])
    store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", {"m1"}, floor=_FLOOR, remove=False)
    assert _in_inbox_thread_ids(store) == {f"messages:{_CID}"}

    assert store.perform_action("archive", f"messages:{_CID}") is not None
    assert _in_inbox_thread_ids(store) == set()

    # Re-scrape the SAME row (same id, no new text) and re-run the add-only truth pass: still archived,
    # because the preserved received_at stays older than the archive stamp.
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", subject="old text", ts=None)])
    added, _ = store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", {"m1"}, floor=_FLOOR, remove=False)
    assert added == 0
    assert _in_inbox_thread_ids(store) == set()


# ---- Step 3, T8: Bento-local archive/read; no mirror unless the flag is on -------------------


def test_read_mark_applies_locally_and_stays_local_when_mirror_disabled(store: Store) -> None:
    store.update_settings({"messages_mirror": {"enabled": False, "dry_run": True}})
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("u1", subject="ping", unread=True)])
    rows = {r.thread_id: r for r in store.list_threads(source="messages")}
    assert rows[f"messages:{_CID}"].unread is True
    # Read-mark the conversation: Bento flips it read at once, and (mirror off) the action is 'local'.
    summary = store.perform_action("read", f"messages:{_CID}")
    assert summary is not None
    assert summary["state"] == "local"  # nothing queued for the extension by default
    rows = {r.thread_id: r for r in store.list_threads(source="messages")}
    assert rows[f"messages:{_CID}"].unread is False
    # With the mirror OFF, the Messages account has no queued actions to drain.
    assert "messages" not in store.accounts_with_pending_actions()


def test_archive_is_local_when_mirror_disabled_not_queued(store: Store) -> None:
    store.update_settings({"messages_mirror": {"enabled": False, "dry_run": True}})
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", subject="hey")])
    summary = store.perform_action("archive", f"messages:{_CID}")
    assert summary is not None
    assert summary["state"] == "local"
    assert "messages" not in store.accounts_with_pending_actions()


# ---- Step 3, T10: archive/read mirror back, behind the capability flag -----------------------


def test_a_reaction_to_a_text_is_queued_live_and_rolls_back_when_google_messages_refuses(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_text(f"M{_CID}_m1")])
    tid = f"messages:{_CID}"
    assert store.queue_messenger_react(tid, f"M{_CID}_m1", "😆") is None  # Messenger's laugh, not offered here
    summary = store.queue_messenger_react(tid, f"M{_CID}_m1", "😂")
    assert summary is not None
    assert summary["state"] == "queued"  # with the archive/read mirror off: a click is never kept from the text
    [pending] = store.pending_actions("messages")
    assert (pending["source"], pending["source_message_id"]) == ("messages", f"M{_CID}_m1")
    assert (pending["emoji"], pending["remove"]) == ("😂", False)
    detail = store.get_thread(tid)
    assert detail is not None
    assert detail.messages[0].reactions == ({"emoji": "😂", "count": 1, "mine": True},)
    for _ in range(3):
        store.pending_actions("messages")
        store.complete_action(summary["id"], ok=False, error="refused")
    detail = store.get_thread(tid)
    assert detail is not None
    assert not detail.messages[0].reactions


def _enable_mirror(store: Store) -> None:
    store.update_settings({"messages_mirror": {"enabled": True}})


def test_archive_queues_for_the_extension_when_the_mirror_is_on(store: Store) -> None:
    _enable_mirror(store)
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", subject="hey")])
    summary = store.perform_action("archive", f"messages:{_CID}")
    assert summary is not None
    assert summary["state"] == "queued"  # now handed to the extension to mirror
    assert "messages" in store.accounts_with_pending_actions()
    pending = store.pending_actions("messages")
    assert len(pending) == 1
    entry = pending[0]
    assert entry["action"] == "archive"
    assert entry["source"] == "messages"
    assert entry["messages_thread_id"] == _CID  # the conversation id, no "messages:" prefix
    # Archive carries no Gmail payload -- it is not a Gmail action.
    assert entry["gmail_thread_ids"] == []


def test_unarchive_is_mirrored_with_the_name_google_messages_lists_it_under(store: Store) -> None:
    _enable_mirror(store)
    preview = _text(f"L{_CID}_x", from_name="me", from_address="self", to="Alex", subject="see you")
    store.upsert_messages(MESSAGES_ACCOUNT, [replace(preview, snippet="see you")])
    summary = store.perform_action("unarchive", f"messages:{_CID}")
    assert summary is not None
    assert summary["state"] == "queued"
    [entry] = store.pending_actions("messages")
    assert (entry["conversation_name"], entry["conversation_snippet"]) == ("Alex", "see you")


def test_a_reply_is_handed_out_with_how_google_messages_last_listed_its_conversation(store: Store) -> None:
    # Archived or deleted there, the conversation is found again by its name and latest line, or its number (a2916).
    preview = _text(f"L{_CID}_x", from_name="me", from_address="self", to="(330) 555-0123", subject="see you")
    store.upsert_messages(MESSAGES_ACCOUNT, [replace(preview, snippet="see you")])
    for thread_id in (f"messages:{_CID}", "messages:new:13305550123"):
        draft = store.create_draft(MESSAGES_ACCOUNT, "messages", "compose", thread_id=thread_id, body="hi")
        token = store.arm_draft(draft["id"])
        assert token is not None
        store.send_draft(draft["id"], token)
    known, new = store.pending_sends(MESSAGES_ACCOUNT)
    assert (known["conversation_name"], known["conversation_snippet"]) == ("(330) 555-0123", "see you")
    assert "conversation_name" not in new


def test_unarchiving_his_own_conversation_looks_for_it_under_his_name(store: Store) -> None:
    # Bento stores a text to himself as to "me"; Google Messages lists that conversation under his name.
    _enable_mirror(store)
    store.upsert_account("gmail", "jordan@example.com", "Personal Gmail")
    sent = IngestMessage(
        source="gmail", from_address="jordan@example.com", from_name="Jordan Lee", subject="x", source_thread_id="T1"
    )
    store.upsert_messages("jordan@example.com", [sent])
    preview = _text(f"L{_CID}_x", from_name="me", from_address="self", to="me", subject="note")
    store.upsert_messages(MESSAGES_ACCOUNT, [replace(preview, snippet="note")])
    assert store.perform_action("unarchive", f"messages:{_CID}") is not None
    [entry] = store.pending_actions("messages")
    assert (entry["conversation_name"], entry["conversation_snippet"]) == ("Jordan Lee", "note")


def test_a_day_label_keeps_the_exact_time_already_stored_for_that_day(store: Store) -> None:
    def listed(date: str, ts: float) -> str:
        store.upsert_messages(MESSAGES_ACCOUNT, [replace(_text(f"L{_CID}_x", ts=ts), date=date)])
        [thread] = store.list_threads(10)
        return thread.timestamp

    midnight = 1_700_000_000.0 // 86400 * 86400
    exact = listed("10:17 PM", midnight + 80_220)
    assert listed("Tuesday", midnight) == exact  # overnight the label only names the day
    assert listed("Nov 14", midnight) == exact
    # A later day is a newer line, and a time precise to the minute always wins, even an earlier one.
    assert listed("Wednesday", midnight + 86400) > exact
    assert listed("9:00 PM", midnight + 75_600) < exact


def _lines(store: Store) -> list[tuple[str, str]]:
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    return [(m.body_text, m.timestamp[11:23]) for m in detail.messages]


def _said(words: str, ts: float) -> IngestMessage:
    return replace(_text(f"M{_CID}_{words}", ts=ts), body_text=words, snippet=words)


def test_texts_of_one_minute_go_by_their_place_in_it_however_late_they_were_collected(store: Store) -> None:
    minute = _PAST_TS // 60 * 60
    store.upsert_messages(MESSAGES_ACCOUNT, [_said("second", minute)])
    store.upsert_messages(MESSAGES_ACCOUNT, [_said("first", minute)])  # missed at first, so stored after it
    assert [words for words, _ in _lines(store)] == ["second", "first"]
    store.upsert_messages(MESSAGES_ACCOUNT, [_said("first", minute + 0.001), _said("second", minute + 0.002)])
    right = [("first", "22:13:00.001"), ("second", "22:13:00.002")]
    assert _lines(store) == right
    # A look that shows only part of the minute sends the bare minute: neither the place nor the order is lost.
    store.upsert_messages(MESSAGES_ACCOUNT, [_said("second", minute)])
    assert _lines(store) == right
    # Another minute is news, even a bare one.
    store.upsert_messages(MESSAGES_ACCOUNT, [_said("second", minute + 60)])
    assert _lines(store)[1] == ("second", "22:14:00+00:")


def test_correcting_a_texts_place_leaves_an_archived_and_a_snoozed_chat_alone(store: Store) -> None:
    tid = f"messages:{_CID}"
    # The text came in the very minute he archived it.
    minute = datetime.now(UTC).replace(second=0, microsecond=0).timestamp()
    seen = {f"M{_CID}_hi"}
    store.upsert_messages(MESSAGES_ACCOUNT, [_said("hi", minute)])
    store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", seen, floor=_FLOOR, remove=False)
    assert store.perform_action("archive", tid) is not None
    assert store.snooze_thread(tid, (datetime.now(UTC) + timedelta(days=1)).isoformat())
    snoozed = store._conn.execute("SELECT * FROM snoozes").fetchall()
    store.upsert_messages(MESSAGES_ACCOUNT, [_said("hi", minute + 0.001)])
    store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", seen, floor=_FLOOR, remove=False)
    assert _in_inbox_thread_ids(store) == set()
    assert [tuple(r) for r in store._conn.execute("SELECT * FROM snoozes")] == [tuple(r) for r in snoozed]
    assert [t.unread for t in store.list_threads(10)] == [False]


def test_a_plain_sms_text_is_told_apart_even_in_a_database_from_before_it_was_recorded(tmp_path: Path) -> None:
    path = tmp_path / "bento.db"
    Store(path).close()
    with closing(sqlite3.connect(path)) as conn:
        conn.execute("DROP TRIGGER history_deleted")  # which that version did not have either
        conn.execute("ALTER TABLE messages DROP COLUMN sms")
        conn.commit()
    with closing(Store(path)) as store:
        sms = IngestMessage.from_json({"source": "messages", "source_message_id": f"M{_CID}_a", "sms": True})
        store.upsert_messages(MESSAGES_ACCOUNT, [replace(_text(f"M{_CID}_a"), sms=sms.sms), _text(f"M{_CID}_b")])
        app = BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="0")
        answer = app.handle("GET", f"/api/threads/messages:{_CID}", None, b"")
        shown = json.loads(answer.body)["messages"]
        assert {m["message_id"][-1]: m["sms"] for m in shown} == {"a": True, "b": False}


def test_read_and_unread_mirror_carry_the_target_state(store: Store) -> None:
    _enable_mirror(store)
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", subject="hey", unread=True)])
    assert store.perform_action("read", f"messages:{_CID}") is not None
    pending = store.pending_actions("messages")
    assert len(pending) == 1
    assert pending[0]["action"] == "read"
    assert pending[0]["read"] is True
    assert pending[0]["messages_thread_id"] == _CID


_CHATS = ("messages", "messenger", "linkedin")


def _chat(store: Store, source: str, *, unread: bool = False) -> str:
    """One chat of ``source`` in the inbox, with its actions going out; its thread id."""
    store.update_settings({"messages_mirror": {"enabled": True}, "messenger_mirror": {"enabled": True}})
    cid = "4242"
    row = _text(f"M{cid}_1", source_thread_id=cid, subject="hey", unread=unread)
    store.upsert_messages(source, [replace(row, source=source)])
    store._conn.execute("UPDATE messages SET in_inbox = 1")
    store._conn.commit()
    return f"{source}:{cid}"


def _inbox_ids(store: Store) -> list[str]:
    return [t.thread_id for t in store.list_threads(inbox_only=True)]


def _act(store: Store, action: str, tid: str) -> int:
    summary = store.perform_action(action, tid)
    assert summary is not None
    assert summary["state"] == "queued"
    return int(summary["id"])


def _state(store: Store, action_id: int) -> tuple[str, str]:
    row = store._conn.execute("SELECT state, result FROM actions WHERE id = ?", (action_id,)).fetchone()
    return str(row["state"]), str(row["result"])


def _going_out(store: Store, source: str) -> list[str]:
    return [entry["action"] for entry in store.pending_actions(source)]


@pytest.mark.parametrize("source", _CHATS)
def test_moved_to_the_inbox_right_after_an_archive_only_the_move_goes_out(store: Store, source: str) -> None:
    tid = _chat(store, source)
    archive = _act(store, "archive", tid)
    unarchive = _act(store, "unarchive", tid)
    assert _state(store, archive) == ("done", "superseded")
    assert _going_out(store, source) == ["unarchive"]
    assert _inbox_ids(store) == [tid]
    store.complete_action(unarchive, ok=True)
    assert _act(store, "unarchive", tid) < _act(store, "archive", tid)  # and the other way round
    assert _going_out(store, source) == ["archive"]
    assert _inbox_ids(store) == []
    assert store.failed_actions_since("") == []


@pytest.mark.parametrize("source", _CHATS)
def test_a_move_that_fails_goes_back_to_before_the_archive_it_replaced(store: Store, source: str) -> None:
    # The site never saw the archive, so the chat is still in its inbox.
    tid = _chat(store, source)
    _act(store, "archive", tid)
    unarchive = _act(store, "unarchive", tid)
    for _ in range(3):
        store.pending_actions(source)
        store.complete_action(unarchive, ok=False, error="no")
    assert [f["id"] for f in store.failed_actions_since("")] == [unarchive]
    assert _inbox_ids(store) == [tid]


@pytest.mark.parametrize("source", _CHATS)
@pytest.mark.parametrize("held", [True, False])
def test_an_older_mark_that_comes_back_undone_gives_way_to_a_newer_one(store: Store, source: str, held: bool) -> None:
    tid = _chat(store, source)
    archive = _act(store, "archive", tid)
    assert _going_out(store, source) == ["archive"]  # on its way when he changes his mind
    unarchive = _act(store, "unarchive", tid)
    back = store.hold_action_not_ready(archive) if held else store.complete_action(archive, ok=False, error="no")
    assert back is not None
    assert (back["state"], _state(store, archive)) == ("done", ("done", "superseded"))
    assert _inbox_ids(store) == [tid]
    assert _going_out(store, source) == ["unarchive"]
    for _ in range(3):
        store.complete_action(unarchive, ok=False, error="no")
    assert _inbox_ids(store) == [tid]  # neither landed: back to before both


@pytest.mark.parametrize("source", _CHATS)
def test_archived_again_while_the_first_archive_is_on_its_way_ends_archived(store: Store, source: str) -> None:
    tid = _chat(store, source)
    _act(store, "archive", tid)
    assert _going_out(store, source) == ["archive"]
    unarchive = _act(store, "unarchive", tid)
    _act(store, "archive", tid)
    assert _state(store, unarchive) == ("done", "superseded")
    assert "unarchive" not in _going_out(store, source)
    assert _inbox_ids(store) == []


@pytest.mark.parametrize("source", ["messenger", "linkedin"])
def test_an_archive_is_not_folded_into_one_a_sent_unarchive_will_undo(store: Store, source: str) -> None:
    tid = _chat(store, source)
    first = _act(store, "archive", tid)
    _going_out(store, source)
    _act(store, "unarchive", tid)
    _going_out(store, source)
    assert _act(store, "archive", tid) != first
    assert _going_out(store, source) == ["archive"]


def test_only_the_latest_read_mark_of_a_text_goes_out(store: Store) -> None:
    tid = _chat(store, "messages", unread=True)
    _act(store, "read", tid)
    _act(store, "archive", tid)  # another matter: both go out
    _act(store, "unread", tid)
    assert _going_out(store, "messages") == ["archive", "unread"]


def test_a_held_action_says_what_the_page_is_waiting_for(store: Store, tmp_path: Path) -> None:
    app = BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="0")
    why = "waiting: Google Messages' Archived box didn't open"
    action = _act(store, "unarchive", _chat(store, "messages"))
    report = json.dumps({"results": [{"id": action, "ok": False, "retry": True, "error": why}]}).encode()
    store.pending_actions("messages")
    assert app.handle("POST", "/api/actions/report", None, report).status == 200
    assert _state(store, action) == ("queued", why)
    for _ in range(ACTION_MAX_RETRIES):
        store._conn.execute("UPDATE actions SET retry_after = ''")  # the wait before the next try is over
        store._conn.commit()
        store.pending_actions("messages")
        store.hold_action_not_ready(action, why)
    assert _state(store, action) == ("failed", f"gave up {why}")


def _post_texts(app: BentoApp, rows: list[dict[str, object]], waiting: dict[str, object] | None) -> None:
    app._store.upsert_account("messages", MESSAGES_ACCOUNT)
    app._store.update_account(app._store.get_account(MESSAGES_ACCOUNT).id, status="approved", enabled=True)
    payload = {"source": "messages", "account": MESSAGES_ACCOUNT, "messages": rows, "undownloaded": waiting}
    assert app.handle("POST", "/api/ingest", None, json.dumps(payload).encode()).status == 200


def _row(suffix: str, ts: float, body: str, cid: str = "4242") -> dict[str, object]:
    return {
        "source": "messages",
        "source_message_id": f"M{cid}_{suffix}",
        "source_thread_id": cid,
        "from_name": "Alex",
        "subject": body,
        "body_text": body,
        "ts": ts,
    }


def _bodies(store: Store, cid: str = "4242") -> list[str]:
    thread = store.get_thread(f"messages:{cid}")
    assert thread is not None
    return [m.body_text for m in thread.messages]


def test_a_downloaded_picture_takes_the_place_of_its_stand_in(store: Store, tmp_path: Path) -> None:
    app = BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="0")
    waits, at = "not downloaded", _PAST_TS
    rows = [_row("m1", at, "hi"), _row("~get_p1", at + 60, waits), _row("~get_p2", at + 120, waits)]
    _post_texts(app, rows, {"conversation": "4242", "from": at, "until": None, "ids": ["p1", "p2"]})
    assert _bodies(store) == ["hi", waits, waits]
    # The first one is downloaded, under an id of its own; the second still waits.
    photo = [_row("x9", at + 60, "Photo")]
    _post_texts(app, photo, {"conversation": "4242", "from": at, "until": None, "ids": ["p2"]})
    assert _bodies(store) == ["hi", "Photo", waits]
    # Google Messages kept the id this time: still one row.
    photo = [_row("p2", at + 120, "Photo")]
    _post_texts(app, photo, {"conversation": "4242", "from": at, "until": None, "ids": []})
    assert _bodies(store) == ["hi", "Photo", "Photo"]


@pytest.mark.parametrize(
    "waiting",
    [
        None,
        {"conversation": "4242", "from": _PAST_TS + 61, "until": None, "ids": []},  # older than what was drawn
        {"conversation": "4242", "from": _PAST_TS, "until": _PAST_TS + 60, "ids": []},  # past where the read stopped
        {"conversation": "4242", "from": _PAST_TS, "until": None, "ids": ["p1"]},  # still waiting
        {"conversation": "77", "from": _PAST_TS, "until": None, "ids": []},  # another conversation's
        {"conversation": "4242", "from": None, "until": None, "ids": "p1"},  # not a list
    ],
)
def test_a_stand_in_stays_until_its_page_shows_it_gone(
    store: Store, tmp_path: Path, waiting: dict[str, object] | None
) -> None:
    app = BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="0")
    _post_texts(app, [_row("m1", _PAST_TS, "hi"), _row("~get_p1", _PAST_TS + 60, "not downloaded")], None)
    _post_texts(app, [_row("m2", _PAST_TS + 180, "later")], waiting)
    assert _bodies(store) == ["hi", "not downloaded", "later"]


def test_trash_mirrors_as_an_archive_never_a_delete(store: Store) -> None:
    # Prime's decision (a2789): a Bento trash of a text mirrors as an ARCHIVE in Messages -- a text is
    # never deleted. With the mirror on it queues like an archive; the extension maps the trash to the
    # web client's Archive control (bentoMsgActionKind maps 'trash' -> 'archive').
    _enable_mirror(store)
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", subject="hey")])
    summary = store.perform_action("trash", f"messages:{_CID}")
    assert summary is not None
    assert summary["state"] == "queued"
    assert "messages" in store.accounts_with_pending_actions()
    [entry] = store.pending_actions("messages")
    assert entry["action"] == "trash"  # the extension turns this into an Archive click, never a delete
    assert entry["source"] == "messages"
    assert entry["messages_thread_id"] == _CID


def test_trash_stays_local_when_the_mirror_is_off(store: Store) -> None:
    # Mirror off: a trash drops the text from Bento's inbox but writes nothing to Messages.
    store.update_settings({"messages_mirror": {"enabled": False, "dry_run": True}})
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", subject="hey")])
    summary = store.perform_action("trash", f"messages:{_CID}")
    assert summary is not None
    assert summary["state"] == "local"
    assert "messages" not in store.accounts_with_pending_actions()


# ---- Step 3, T9: photos stored, served, preserved ------------------------------------------


def test_photo_is_stored_and_shown_on_the_message(store: Store) -> None:
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [_text("m1", subject="beach", photos=({"id": "pic1", "mime": "image/png", "data": _PNG_B64},))],
    )
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    photos = detail.messages[0].photos
    assert photos == ({"id": "pic1", "mime": "image/png"},)  # a ref, not the bytes
    # The bytes round-trip through the media store (what /api/media serves).
    served = store.get_media("pic1")
    assert served is not None
    data, mime = served
    assert mime == "image/png"
    assert data.startswith(b"\x89PNG")


def test_photo_refs_are_preserved_when_a_later_scrape_carries_none(store: Store) -> None:
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [_text("m1", subject="beach", photos=({"id": "pic1", "mime": "image/png", "data": _PNG_B64},))],
    )
    # A thinner re-scrape (e.g. the list row, or the capture failed) carries no photos: keep the refs.
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", subject="beach")])
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    assert detail.messages[0].photos == ({"id": "pic1", "mime": "image/png"},)


def test_svg_photo_is_rejected_so_it_cannot_become_stored_xss(store: Store) -> None:
    # image/svg+xml can carry active script; the media endpoint serves same-origin, so an accepted SVG
    # would be stored XSS. Only passive raster formats are allowed, at ingest and in put_media.
    svg = "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4="  # "<svg xmlns=...>"
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [_text("m1", subject="nope", photos=({"id": "evil", "mime": "image/svg+xml", "data": svg},))],
    )
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    assert detail.messages[0].photos == ()
    assert store.get_media("evil") is None
    assert store.put_media("evil2", "image/svg+xml", b"<svg/>") is False  # the direct path refuses it too


def test_a_non_image_or_oversize_photo_is_dropped(store: Store) -> None:
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [
            _text(
                "m1",
                subject="nope",
                photos=(
                    {"id": "bad", "mime": "application/pdf", "data": _PNG_B64},  # not an image
                    {"id": "colon:id", "mime": "image/png", "data": _PNG_B64},  # id has a colon
                ),
            )
        ],
    )
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    assert detail.messages[0].photos == ()  # both dropped; row carries no refs
    assert store.get_media("bad") is None


# ---- a2801: a list-preview row never renders as a card in a thread that has bubbles ---------------


def test_list_preview_row_is_hidden_in_a_thread_that_has_bubbles(store: Store) -> None:
    # An opened conversation holds its real bubble (id 'M…') AND the list-preview copy of the latest line
    # (id 'L…', a "Name: text" snippet under the group's comma-joined name). The thread view shows only the
    # bubble, never the preview as its own card.
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [
            _text("Lcid_preview", subject="Alex: see you soon", from_name="Alex, Bo", ts=_PAST_TS + 10),
            _text("Mcid_bubble", subject="see you soon", ts=_PAST_TS + 20),
        ],
    )
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    assert [m.message_id for m in detail.messages] == ["messages:Mcid_bubble"]  # the preview is hidden
    assert detail.message_count == 1  # and does not inflate the count


def test_list_preview_row_shows_when_the_conversation_has_no_bubbles(store: Store) -> None:
    # A conversation never opened has only its preview row; that is its one representation and still shows.
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("Lcid_preview", subject="see you soon")])
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    assert [m.message_id for m in detail.messages] == ["messages:Lcid_preview"]


# ---- a2801: one list-preview row per conversation, robust to a scraper id-scheme change -----------


def test_a_new_list_preview_supersedes_an_older_one_for_the_same_conversation(store: Store) -> None:
    # A scraper id-scheme change mints a different L id for the same conversation. Ingesting the new L row
    # drops the old one, so a conversation never forks into stale + fresh list rows (the live 12:04 AM bug).
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("Lcid_oldhash", subject="see you")])
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("Lcid_newhash", subject="see you soon")])
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    assert [m.message_id for m in detail.messages] == ["messages:Lcid_newhash"]  # the old L is superseded
    assert detail.message_count == 1


def test_list_preview_supersede_spares_bubbles_and_other_conversations(store: Store) -> None:
    # A list row never evicts a bubble (M), and only supersedes within its own thread.
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [
            _text("Mcid_bubble", subject="real text", ts=_PAST_TS + 5),
            _text("Lother_preview", source_thread_id="cid_other", subject="elsewhere"),
        ],
    )
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("Lcid_newpreview", subject="preview")])
    this = store.get_thread(f"messages:{_CID}")
    assert this is not None
    assert "messages:Mcid_bubble" in [m.message_id for m in this.messages]  # the bubble survives
    other = store.get_thread("messages:cid_other")
    assert other is not None
    assert [m.message_id for m in other.messages] == ["messages:Lother_preview"]  # untouched


# ---- one bubble belongs to one conversation (a2819) --------------------------

_OTHER = "cid_other_9"  # an underscore in the conversation id must not confuse the suffix split


def test_a_batch_carrying_another_conversations_bubble_is_refused_whole(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_text(f"M{_CID}_aaa")])
    stored, threads, new = store.upsert_messages(
        MESSAGES_ACCOUNT,
        [_text(f"M{_OTHER}_aaa", source_thread_id=_OTHER), _text(f"M{_OTHER}_bbb", source_thread_id=_OTHER)],
    )
    assert (stored, threads, new) == (0, set(), 0)
    assert store.get_thread(f"messages:{_OTHER}") is None
    assert store.get_thread(f"messages:{_CID}") is not None


def test_a_refused_conversation_does_not_block_the_rest_of_the_batch(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_text(f"M{_CID}_aaa")])
    _, threads, new = store.upsert_messages(
        MESSAGES_ACCOUNT, [_text(f"M{_OTHER}_aaa", source_thread_id=_OTHER), _text(f"M{_CID}_ccc")]
    )
    assert (threads, new) == ({f"messages:{_CID}"}, 1)


def test_rescraping_a_conversation_and_weak_ids_are_not_refused(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_text(f"M{_OTHER}_aaa", source_thread_id=_OTHER), _text(f"M{_CID}_~ok")])
    _, threads, _ = store.upsert_messages(
        MESSAGES_ACCOUNT,
        [_text(f"M{_OTHER}_aaa", source_thread_id=_OTHER), _text(f"M{_OTHER}_~ok", source_thread_id=_OTHER)],
    )
    assert threads == {f"messages:{_OTHER}"}


def test_the_list_row_sender_follows_the_latest_line_both_ways(store: Store) -> None:
    def sender() -> tuple[str, str]:
        detail = store.get_thread(f"messages:{_CID}")
        assert detail is not None
        return detail.messages[0].from_name, detail.messages[0].from_address

    theirs = _text(f"L{_CID}_x", from_name="Alex, Sam", from_address="", to="me")
    mine = _text(f"L{_CID}_x", from_name="me", from_address="self", to="Alex, Sam")
    store.upsert_messages(MESSAGES_ACCOUNT, [theirs])
    store.upsert_messages(MESSAGES_ACCOUNT, [mine])
    assert sender() == ("me", "self")
    store.upsert_messages(MESSAGES_ACCOUNT, [theirs])
    assert sender() == ("Alex, Sam", "")


def test_the_misfile_check_looks_bubbles_up_in_its_index(store: Store) -> None:
    statements: list[str] = []
    store._conn.set_trace_callback(statements.append)
    store.upsert_messages(MESSAGES_ACCOUNT, [_text(f"M{_CID}_aaa")])
    store._conn.set_trace_callback(None)
    check = next(sql for sql in statements if "CROSS JOIN messages" in sql)
    plan = " ".join(str(row["detail"]) for row in store._conn.execute("EXPLAIN QUERY PLAN " + check))
    assert "SEARCH m USING INDEX idx_messages_bubble_suffix" in plan


def test_a_new_text_shows_from_the_preview_until_its_own_bubble_is_stored(store: Store) -> None:
    def shown() -> list[str]:
        detail = store.get_thread(f"messages:{_CID}")
        assert detail is not None
        return [m.message_id for m in detail.messages]

    def line(mid: str, words: str, ts: float) -> IngestMessage:
        return replace(_text(mid, ts=ts), snippet=words, body_text=words)

    store.upsert_messages(MESSAGES_ACCOUNT, [line(f"M{_CID}_old", "older", _PAST_TS)])
    store.upsert_messages(MESSAGES_ACCOUNT, [line(f"L{_CID}_x", "brand new", _PAST_TS + 60)])
    assert shown() == [f"messages:M{_CID}_old", f"messages:L{_CID}_x"]
    store.upsert_messages(MESSAGES_ACCOUNT, [line(f"M{_CID}_new", "brand new", _PAST_TS + 60)])
    assert shown() == [f"messages:M{_CID}_old", f"messages:M{_CID}_new"]


def test_a_group_preview_naming_its_sender_gives_way_to_that_text_only(store: Store) -> None:
    def shown(sender: str, words: str, preview: str) -> int:
        cid = f"g{sender}{len(words)}{len(preview)}"
        rows = [("M", sender, words), ("L", "Book club", preview)]
        store.upsert_messages(
            MESSAGES_ACCOUNT,
            [
                replace(
                    _text(f"{kind}{cid}_{cid}", source_thread_id=cid, from_name=name, from_address="", chip="Group DM"),
                    snippet=line,
                    body_text=line,
                )
                for kind, name, line in rows
            ],
        )
        detail = store.get_thread(f"messages:{cid}")
        assert detail is not None
        return len(detail.messages)

    long = "We are meeting at the usual place at half past seven, " * 4
    assert shown("Sam Lee", "see you: 7", "Sam: see you: 7") == 1
    assert shown("Sam Lee", long[:200], ("Sam: " + long)[:200]) == 1  # the name in front cut the preview shorter
    assert shown("Sam Lee", "ok then", "Sam: ok") == 2  # a new, shorter text
    assert shown("Alex Roe", "ok", "Sam: ok") == 2  # the same words from someone else


def _group(
    store: Store, bubble: str, preview: str, *, sender: str = "Pat Roe", reacted: bool = False, minutes: int = 62
):
    """A group chat both have spoken in: its newest bubble, and its list preview timed ``minutes`` later."""
    group = {"chip": "Group DM", "from_address": ""}
    earlier = _text(f"M{_CID}_0", from_name="Lee Roe", subject="hello", ts=_PAST_TS - 60, **group)
    said = _text(f"M{_CID}_a", from_name=sender, ts=_PAST_TS, **group)
    said = replace(said, snippet=bubble, body_text=bubble, reactions='[{"emoji": "👍", "count": 1}]' if reacted else "")
    listed = _text(f"L{_CID}_x", from_name="Lee Roe, Pat Roe", to="me", ts=_PAST_TS + minutes * 60, **group)
    store.upsert_messages(MESSAGES_ACCOUNT, [earlier, said, replace(listed, snippet=preview, body_text=preview)])
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    return detail


_LONG = "Dinner is at seven on Friday, please bring a folding chair.And a dish to share with everybody there"


def test_a_group_text_appears_once_though_its_preview_is_spaced_and_timed_differently(store: Store) -> None:
    # The live row (a2901): the list shows the line break as a space, and a reaction moved its time an hour on.
    detail = _group(store, _LONG, "Pat: " + _LONG.replace(".And", ". And")[:90], reacted=True)
    assert [m.message_id for m in detail.messages] == [f"messages:M{_CID}_0", f"messages:M{_CID}_a"]
    assert detail.message_count == 2
    assert detail.title.startswith("Group DM: Lee Roe, Pat Roe — ")
    row = store.list_threads()[0]
    assert (row.message_count, row.participants) == (2, ("Lee Roe", "Pat Roe"))
    # Hidden, not deleted: this row is what the inbox list and the unread mark are read from.
    assert store._conn.execute("SELECT COUNT(*) FROM messages WHERE message_id LIKE 'messages:L%'").fetchone()[0] == 1


@pytest.mark.parametrize(
    ("words", "sender", "reacted", "cards"),
    [
        (_LONG, "Pat Roe", False, 1),  # long enough to be the same line at any time
        ("ok", "Pat Roe", True, 1),  # the reaction explains the later time
        ("ok", "Pat Roe", False, 2),  # a short text said again an hour later is a new one
        (_LONG, "Aunt Pat", False, 1),  # the list leaves out the first word of the name
        (_LONG, "Lee Roe, Pat Roe", False, 1),  # a bubble whose sender Google Messages didn't name
        (_LONG, "Lee Roe", True, 2),  # someone else's words
    ],
)
def test_which_group_previews_repeat_the_newest_text(
    store: Store, words: str, sender: str, reacted: bool, cards: int
) -> None:
    assert len(_group(store, words, f"Pat: {words}", sender=sender, reacted=reacted).messages) == cards + 1


@pytest.mark.parametrize(
    ("words", "preview", "sender", "cards"),
    [
        ("[File: plan.pdf]", "File", "Pat Roe", 1),  # the live row (a3022)
        ("Here it is\n[File: plan.pdf]", "File", "Pat Roe", 1),
        ("[File: plan.pdf]", "Pat: File", "Pat Roe", 1),
        ("[File: plan.pdf]", "Pat: File", "Lee Roe", 2),  # someone else's file, not collected yet
        ("[File: plan.pdf]", "Pat: File it under taxes", "Pat Roe", 2),
        ("see you at seven", "File", "Pat Roe", 2),  # a file not collected yet
    ],
)
def test_a_file_appears_once_though_the_list_leaves_out_its_name(
    store: Store, words: str, preview: str, sender: str, cards: int
) -> None:
    assert len(_group(store, words, preview, sender=sender, minutes=1).messages) == cards + 1


@pytest.mark.parametrize(
    ("words", "preview", "sender", "cards"),
    [
        ("Photo", "Picture", "Pat Roe", 1),  # the live row (a3054)
        ("Photo", "Pat: Picture", "Pat Roe", 1),
        ("Voice message", "Audio clip", "Pat Roe", 1),
        ("Voice message", "Pat: Audio clip", "Pat Roe", 1),
        ("Video", "Video", "Pat Roe", 1),  # the two agree on these
        ("Video", "Pat: Video", "Pat Roe", 1),
        ("Photo", "Pat: Picture", "Lee Roe", 2),  # someone else's picture, not collected yet
        ("Photo", "Pat: Picture this", "Pat Roe", 2),
        ("Photo", "Audio clip", "Pat Roe", 2),  # a newer message, not collected yet
        ("see you at seven", "Picture", "Pat Roe", 2),
        ("see you at seven", "", "Pat Roe", 2),
    ],
)
def test_a_picture_or_recording_appears_once_though_the_list_calls_it_something_else(
    store: Store, words: str, preview: str, sender: str, cards: int
) -> None:
    assert len(_group(store, words, preview, sender=sender, minutes=1).messages) == cards + 1


_REACTED = "\u200b❤️\u200b to “ {} ”"  # as Google Messages lists a reaction


@pytest.mark.parametrize(
    ("words", "preview", "reacted", "cards"),
    [
        ("see you at seven", _REACTED.format("see you at seven"), "❤", 1),  # his own, the live rows
        ("see you at seven", "Lee: " + _REACTED.format("see you at seven"), "❤️", 1),  # someone else's
        (_LONG, _REACTED.format(_LONG)[:90], "❤", 1),  # cut short
        ("see you at seven", _REACTED.format("see you at seven"), "👍", 2),  # the bubble doesn't show this one yet
        ("see you at seven", _REACTED.format("see you at seven"), "", 2),
        ("see you at seven", _REACTED.format("see you"), "❤", 2),  # a reaction to another text
        ("see you at seven", "❤️ to “see you at seven”", "❤", 2),  # typed by a person
    ],
)
def test_a_reactions_list_line_is_no_extra_message_once_its_bubble_shows_it(
    store: Store, words: str, preview: str, reacted: str, cards: int
) -> None:
    group = {"chip": "Group DM", "from_address": ""}
    said = replace(
        _text(f"M{_CID}_a", from_name="Pat Roe", ts=_PAST_TS, **group),
        snippet=words,
        body_text=words,
        reactions=json.dumps([{"emoji": reacted, "count": 1}]) if reacted else "",
    )
    newer = _text(f"M{_CID}_b", from_name="Lee Roe", subject="ok", ts=_PAST_TS + 60, **group)
    listed = _text(
        f"L{_CID}_x", from_name="me", from_address="self", to="Book club", chip="Group DM", ts=_PAST_TS + 9000
    )
    store.upsert_messages(MESSAGES_ACCOUNT, [said, newer, replace(listed, snippet=preview, body_text=preview)])
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    assert (len(detail.messages), detail.message_count) == (cards + 1, cards + 1)


def test_a_group_title_lists_each_person_once_while_a_new_text_shows_from_the_preview(store: Store) -> None:
    detail = _group(store, "see you there", "Lee: running late")
    assert len(detail.messages) == 3
    assert detail.participants == ("Lee Roe", "Pat Roe")
    assert detail.title.startswith("Group DM: Lee Roe, Pat Roe — ")
    assert store.list_threads()[0].participants == ("Lee Roe", "Pat Roe")


def test_a_new_text_repeating_an_older_one_still_shows(store: Store) -> None:
    def line(mid: str, words: str, ts: float) -> IngestMessage:
        return replace(_text(mid, ts=ts), snippet=words, body_text=words)

    history = [line(f"M{_CID}_1", "ok", _PAST_TS), line(f"M{_CID}_2", "see you", _PAST_TS + 60)]
    store.upsert_messages(MESSAGES_ACCOUNT, [*history, line(f"L{_CID}_x", "ok", _PAST_TS + 7200)])
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    assert [m.message_id for m in detail.messages][-1] == f"messages:L{_CID}_x"


def test_a_new_text_repeating_the_latest_one_shows_too(store: Store) -> None:
    def line(mid: str, ts: float) -> IngestMessage:
        return replace(_text(mid, ts=ts), snippet="ok", body_text="ok")

    def shown() -> int:
        detail = store.get_thread(f"messages:{_CID}")
        assert detail is not None
        return len(detail.messages)

    # The list's rounded time for the very same line must not show it twice.
    store.upsert_messages(MESSAGES_ACCOUNT, [line(f"M{_CID}_1", _PAST_TS), line(f"L{_CID}_x", _PAST_TS + 1800)])
    assert shown() == 1
    store.upsert_messages(MESSAGES_ACCOUNT, [line(f"L{_CID}_x", _PAST_TS + 86400)])
    assert shown() == 2


@pytest.mark.parametrize("poll", ["change feed", "list"])
def test_polling_does_not_sort_a_long_conversation_once_per_message(store: Store, poll: str) -> None:
    def steps() -> int:
        ticks: list[int] = []
        store._conn.set_progress_handler(lambda: ticks.append(1), 50)
        if poll == "list":
            store.list_threads(accounts=[MESSAGES_ACCOUNT])
        else:
            store.sync_delta("2020-01-01T00:00:00", [MESSAGES_ACCOUNT])
        store._conn.set_progress_handler(None, 0)
        return len(ticks)

    store.upsert_messages(MESSAGES_ACCOUNT, [_text(f"M{_CID}_{n}", ts=_PAST_TS + n) for n in range(100)])
    few = steps()
    store.upsert_messages(MESSAGES_ACCOUNT, [_text(f"M{_CID}_{n}", ts=_PAST_TS + n) for n in range(100, 400)])
    assert steps() < few * 8  # four times the messages: sorting per message would cost sixteen times the work


def test_finding_the_newest_line_does_not_read_the_whole_conversation(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_text(f"M{_CID}_1", ts=_PAST_TS)])
    ran: list[str] = []
    store._conn.set_trace_callback(ran.append)
    store.get_thread(f"messages:{_CID}")
    store._conn.set_trace_callback(None)
    query = next(sql for sql in ran if "nb.ts_utc > mb.ts_utc" in sql)
    details = [str(row["detail"]) for row in store._conn.execute("EXPLAIN QUERY PLAN " + query)]
    assert any("idx_messages_thread_when (thread_id=? AND ts_utc>?)" in detail for detail in details)


# ---- a2946: an incoming text seen only in the list outlives Scott's reply ------------------------

_GROUP = {"chip": "Group DM", "from_address": ""}
_MIN = 60.0


def _listed(words: str, at: float, *, own: bool = False, mid: str = f"L{_CID}_x", date: str = "now") -> IngestMessage:
    """The group chat's one line in Google Messages' list: its latest text, his own or someone's."""
    who = {"from_name": "me", "from_address": "self", "to": "Book club"} if own else {"from_name": "Book club"}
    line = _text(mid, ts=_PAST_TS + at, **{**_GROUP, "to": "me", **who})
    return replace(line, snippet=words, body_text=words, subject=words, date=date)


def _bubble(name: str, words: str, at: float, *, sender: str = "Lee Roe") -> IngestMessage:
    who = {"from_name": "me", "from_address": "self", "to": "Book club"} if sender == "me" else {"from_name": sender}
    said = _text(f"M{_CID}_{name}", ts=_PAST_TS + at, **{**_GROUP, **who})
    return replace(said, snippet=words, body_text=words, subject=words)


def _shown(store: Store) -> list[str]:
    detail = store.get_thread(f"messages:{_CID}")
    assert detail is not None
    assert store.list_threads()[0].message_count == detail.message_count == len(detail.messages)
    return [m.body_text for m in detail.messages]


@pytest.mark.parametrize("new_id", [f"L{_CID}_x", f"L{_CID}_y"])
def test_an_incoming_text_stays_after_he_replies(store: Store, new_id: str) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_bubble("old", "hello", -3600)])
    store.upsert_messages(MESSAGES_ACCOUNT, [replace(_listed("Lee: dinner at 7?", 0), unread=True)])
    store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", {f"L{_CID}_x"}, floor=_FLOOR, remove=True)
    for at in (2 * _MIN, 13 * _MIN):  # read again later, it is still there, once
        store.upsert_messages(MESSAGES_ACCOUNT, [_listed("see you", at, own=True, mid=new_id)])
        store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", {new_id}, floor=_FLOOR, remove=True)
        assert _shown(store) == ["hello", "Lee: dinner at 7?", "see you"]
    row = store.list_threads(inbox_only=True)[0]
    assert (row.snippet, row.unread) == ("see you", False)
    assert [hit.thread_id for hit in store.search_threads("dinner")] == [f"messages:{_CID}"]


def test_a_kept_text_gives_way_to_the_real_one(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Lee: dinner at 7?", 20)])
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("see you", 2 * _MIN, own=True)])
    # His own text alone says nothing of hers, whatever its words.
    store.upsert_messages(MESSAGES_ACCOUNT, [_bubble("b", "see you", 2 * _MIN, sender="me")])
    assert _shown(store) == ["Lee: dinner at 7?", "see you"]
    store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", {f"L{_CID}_x"}, floor=_FLOOR)
    _, _, cursor = store.sync_delta("2020-01-01T00:00:00", [MESSAGES_ACCOUNT])
    store.upsert_messages(MESSAGES_ACCOUNT, [_bubble("a", "dinner at 7?", 0)])
    assert _shown(store) == ["dinner at 7?", "see you"]
    assert [row.message_count for row in store.sync_delta(cursor, [MESSAGES_ACCOUNT])[0]] == [2]  # an open page is told


@pytest.mark.parametrize(("line", "words"), [("Lee: Picture", "Photo"), ("Lee: Audio clip", "Voice message")])
def test_a_kept_picture_or_recording_gives_way_to_the_real_one(store: Store, line: str, words: str) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed(line, 20)])
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("see you", 2 * _MIN, own=True)])
    assert _shown(store) == [line, "see you"]
    store.upsert_messages(MESSAGES_ACCOUNT, [_bubble("a", words, 0)])
    assert _shown(store) == [words, "see you"]


def test_a_text_already_collected_is_not_kept_twice(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Lee: dinner at 7?", 20), _bubble("a", "dinner at 7?", 0)])
    # The page's list can lag behind the open chat: his reply is collected before the line changes.
    store.upsert_messages(MESSAGES_ACCOUNT, [_bubble("b", "see you", 2 * _MIN, sender="me")])
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("see you", 2 * _MIN, own=True)])
    assert _shown(store) == ["dinner at 7?", "see you"]
    assert store._conn.execute("SELECT COUNT(*) FROM message_history WHERE field = 'deleted'").fetchone()[0] == 0


def test_the_same_short_text_sent_again_is_kept_and_his_same_reply_shows(store: Store) -> None:
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [_bubble("a", "ok", 0), _bubble("b", "and you?", 5 * _MIN, sender="me"), _listed("Lee: ok", 600)],
    )
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("ok", 12 * _MIN, own=True)])
    assert _shown(store) == ["ok", "and you?", "Lee: ok", "ok"]


def test_a_kept_text_never_sorts_after_the_reply(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Lee: dinner at 7?", 3600, date="2 hr")])  # rounded up
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("see you", 600, own=True)])
    assert _shown(store) == ["Lee: dinner at 7?", "see you"]
    assert store.list_threads()[0].snippet == "see you"


def test_a_reaction_listed_before_his_reply_is_not_kept_as_a_text(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Lee: " + _REACTED.format("see you"), 0)])
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("great", 60, own=True)])
    assert _shown(store) == ["great"]


# ---- a2950: so does one that another incoming text follows before he replies ---------------------


@pytest.mark.parametrize("new_id", [f"L{_CID}_x", f"L{_CID}_y"])
def test_incoming_texts_between_two_reads_all_stay(store: Store, new_id: str) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [replace(_listed("Lee: dinner at 7?", 0), unread=True)])
    store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", {f"L{_CID}_x"}, floor=_FLOOR, remove=True)
    store.upsert_messages(MESSAGES_ACCOUNT, [replace(_listed("Sam: or 8?", 2 * _MIN, mid=new_id), unread=True)])
    store.set_inbox_truth(MESSAGES_ACCOUNT, "messages", {new_id}, floor=_FLOOR, remove=True)
    assert _shown(store) == ["Lee: dinner at 7?", "Sam: or 8?"]
    row = store.list_threads(inbox_only=True)[0]
    assert (row.snippet, row.unread) == ("Sam: or 8?", True)
    # Read in Google Messages, the chat is read here too: the kept text has no unread mark of its own.
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Sam: or 8?", 3 * _MIN, mid=new_id)])
    assert store.list_threads(inbox_only=True)[0].unread is False
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Lee: 8 it is", 5 * _MIN, mid=new_id)])
    assert _shown(store) == ["Lee: dinner at 7?", "Sam: or 8?", "Lee: 8 it is"]
    # Once the chat is opened, each gives way to the real one.
    said = [("a", "dinner at 7?", 0, "Lee Roe"), ("b", "or 8?", 2, "Sam Poe"), ("c", "8 it is", 5, "Lee Roe")]
    store.upsert_messages(
        MESSAGES_ACCOUNT, [_bubble(name, words, at * _MIN, sender=sender) for name, words, at, sender in said]
    )
    assert _shown(store) == ["dinner at 7?", "or 8?", "8 it is"]


def test_an_incoming_line_read_again_is_not_kept_as_another_text(store: Store) -> None:
    for at, date in ((0, "now"), (11 * _MIN, "11 min"), (59 * _MIN, "1 hr"), (-40 * _MIN, "2 hr")):
        store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Lee: dinner at 7?", at, date=date)])
        assert _shown(store) == ["Lee: dinner at 7?"]
    # A line whose words were not read takes nobody's place.
    store.upsert_messages(MESSAGES_ACCOUNT, [replace(_listed("", 300 * _MIN), subject="Book club")])
    assert _shown(store) == ["Lee: dinner at 7?"]


def test_the_same_incoming_words_hours_later_are_another_text(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Lee: ok", 0)])
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Lee: ok", 300 * _MIN)])
    assert _shown(store) == ["Lee: ok", "Lee: ok"]


def test_a_text_deleted_in_google_messages_is_not_kept_when_the_list_goes_back(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Lee: dinner at 7?", 0)])
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Lee: wrong chat", 300 * _MIN)])
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Lee: dinner at 7?", 0)])
    assert _shown(store) == ["Lee: dinner at 7?"]


def test_a_reaction_in_the_list_does_not_take_a_texts_place(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Lee: dinner at 7?", 0)])
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Sam: " + _REACTED.format("dinner at 7?"), 2 * _MIN)])
    assert _shown(store)[0] == "Lee: dinner at 7?"
    # The next text takes the reaction's line: a reaction is not kept.
    store.upsert_messages(MESSAGES_ACCOUNT, [_listed("Sam: yes", 4 * _MIN)])
    assert _shown(store) == ["Lee: dinner at 7?", "Sam: yes"]
