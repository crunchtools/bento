# SPDX-License-Identifier: AGPL-3.0-or-later
"""The "messenger" source (Facebook Messenger), modelled on the Messages source.

A Messenger chat is stored, grouped and routed to the personal provider exactly like Google Messages --
never coerced to gmail and never summarised on Vertex -- and its inbox row names the contact and credits
the preview to whoever wrote it. Archive and read stay Bento-local unless Messenger's OWN mirror is on
(see test_messenger_actions.py); the Messages mirror never moves them.
"""

from __future__ import annotations

from dataclasses import replace
from typing import Any

import pytest

from bento import models
from bento.eml import IngestMessage, parse_eml
from bento.models import MESSENGER_ACCOUNT
from bento.store import CountScope, Store

# A Messenger conversation id is an opaque, colon-free token; its message ids likewise.
_CID = "cid_abc123"
_PAST_TS = 1_700_000_000.0  # 2023-11-14T22:13:20 UTC -- a stable past time (not the churning received_at).
_FUTURE_TS = 4_000_000_000.0  # 2096 -- newer than any archive stamp this test can take.
_FLOOR = "2000-01-01T00:00:00+00:00"  # older than both timestamps, so the truth window includes them.


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    yield s
    s.close()


def _chat(
    source_message_id: str,
    *,
    source_thread_id: str = _CID,
    from_name: str = "Alex",
    from_address: str = "alex",
    to: str = "",
    subject: str = "hi",
    chip: str = "DM",
    ts: float | None = _PAST_TS,
    unread: bool = False,
) -> IngestMessage:
    """One Messenger chat line, as the collector saw it. No photos: the messenger scraper
    captures none."""
    return IngestMessage(
        source="messenger",
        source_message_id=source_message_id,
        source_thread_id=source_thread_id,
        from_name=from_name,
        from_address=from_address,
        to=to,
        subject=subject,
        chip=chip,
        ts=ts,
        unread=unread,
    )


# ---- 1. stored as its own source, not coerced to gmail ----------------------


def test_messenger_ingest_keeps_its_source_and_composes_a_parseable_eml(store: Store) -> None:
    store.upsert_messages(MESSENGER_ACCOUNT, [_chat("Labc123_xyz", subject="on my way")])
    detail = store.get_thread(f"messenger:{_CID}")
    assert detail is not None
    assert detail.source == "messenger"  # NOT coerced to gmail
    assert detail.thread_id == f"messenger:{_CID}"
    message = detail.messages[0]
    assert message.message_id == "messenger:Labc123_xyz"  # f"{source}:{source_message_id}"
    assert message.eml.strip()  # a non-empty .eml was composed
    assert parse_eml(message.eml) is not None  # and it parses back


# ---- 2. one conversation id -> one thread -----------------------------------


def test_two_messages_in_one_conversation_collapse_into_one_thread(store: Store) -> None:
    store.upsert_messages(
        MESSENGER_ACCOUNT,
        [
            _chat("m1", subject="dinner?", ts=_PAST_TS),
            _chat("m2", subject="sure", from_name="me", from_address="self", ts=_PAST_TS + 60),
        ],
    )
    assert (
        store.count_threads(CountScope(source="messenger")) == 1
    )  # grouped on the conversation id, not split per message
    detail = store.get_thread(f"messenger:{_CID}")
    assert detail is not None
    assert len(detail.messages) == 2


# ---- 3b. the inbox list's name column names the contact, never a bare "me" ----


def test_list_name_names_the_contact_when_the_only_line_is_mine(store: Store) -> None:
    # A Messenger conversation whose one stored row is Scott's own: the sender is "me"; the contact
    # rides the row's recipients (to_line), so the list still names the contact, not a bare "me".
    store.upsert_messages(
        MESSENGER_ACCOUNT,
        [_chat("m1", from_name="me", from_address="self", to="Jordan", subject="running late", ts=_PAST_TS)],
    )
    row = store.list_threads()[0]
    assert row.participants == ("Jordan", "me")


def _line(kind: str, words: str, *, own: bool = False, conv: str = "Jordan Lake", **more: Any) -> IngestMessage:
    """A line as the extension sends it. "L" is the chat's one list row, any other kind a message read from the
    open chat; both carry the conversation's name as the recipient, whoever wrote the line."""
    who = "me" if own else conv
    row = _chat(
        f"L{_CID}" if kind == "L" else f"M{_CID}_{kind}",
        from_name=who,
        from_address="self" if own else "" if kind == "L" else who,
        to=conv,
        subject=words,
    )
    return replace(row, snippet=words, body_text=words, **more)


def _credit(store: Store) -> tuple[str, str]:
    """The list row's preview as the web app prints it: (who wrote it, what it says)."""
    [row] = store.list_threads(source="messenger")
    return row.from_name, row.snippet


@pytest.mark.parametrize("kind", ["L", "m1"], ids=["list-row", "message"])
def test_a_chat_where_only_scott_wrote_shows_the_contacts_full_name(store: Store, kind: str) -> None:
    store.upsert_messages(MESSENGER_ACCOUNT, [_line(kind, "running late", own=True)])
    assert store.list_threads()[0].participants == ("Jordan Lake", "me")


def test_a_contact_known_by_one_name_is_not_lost_from_the_row(store: Store) -> None:
    # The contact's messages carry the same name as the chat, which the name column drops as the chat's title.
    store.upsert_messages(MESSENGER_ACCOUNT, [_line("m1", "hi", conv="Tom"), _line("m2", "yo", own=True, conv="Tom")])
    assert store.list_threads()[0].participants == ("Tom", "me")


def test_a_group_where_only_scott_wrote_shows_the_groups_name(store: Store) -> None:
    store.upsert_messages(MESSENGER_ACCOUNT, [_line("L", "hi all", own=True, conv="planning talks", chip="Group DM")])
    assert store.list_threads()[0].participants == ("planning talks", "me")


# ---- 3c. a list preview is credited to whoever wrote it ----


def test_the_preview_is_credited_to_whoever_wrote_the_latest_line(store: Store) -> None:
    for words, own, writer in (
        ("lunch?", False, "Jordan Lake"),
        ("sure", True, "me"),
        ("noon then", False, "Jordan Lake"),
    ):
        store.upsert_messages(MESSENGER_ACCOUNT, [_line("L", words, own=own)])
        assert _credit(store) == (writer, words)


def test_a_new_line_is_credited_before_its_message_is_collected(store: Store) -> None:
    reply = _line("m1", "sure", own=True)
    store.upsert_messages(MESSENGER_ACCOUNT, [reply, _line("L", "sure", own=True)])
    store.upsert_messages(MESSENGER_ACCOUNT, [_line("L", "noon then", ts=_PAST_TS + 60)])
    assert _credit(store) == ("Jordan Lake", "noon then")
    assert store.list_threads()[0].participants == ("Jordan Lake", "me")


@pytest.mark.parametrize("seen_before", [True, False])
@pytest.mark.parametrize(
    ("words", "writer"),
    [
        ("You sent a photo.", "me"),
        ("You sent 3 photos.", "me"),
        ("You sent a video.", "me"),
        ("You sent a GIF.", "me"),
        ("You sent a sticker.", "me"),
        ("You sent a voice message.", "me"),
        ("You sent an audio message", "me"),
        ("You sent 2 attachments.", "me"),
        ("You sent a file.", "me"),
        ("You sent a link.", "me"),
        ("You sent a location.", "me"),
        ("You sent the wrong file", "Jordan Lake"),
        ("You sent a photo of the wrong house", "Jordan Lake"),
    ],
)
def test_a_photo_scott_sent_is_his_though_the_list_has_no_you_prefix(
    store: Store, words: str, writer: str, seen_before: bool
) -> None:
    if seen_before:
        store.upsert_messages(MESSENGER_ACCOUNT, [_line("L", "earlier line")])
    store.upsert_messages(MESSENGER_ACCOUNT, [_line("L", words)])
    assert _credit(store) == (writer, words)


@pytest.mark.parametrize("message_first", [True, False])
def test_a_row_made_from_the_open_chat_never_credits_scotts_line_to_the_contact(
    store: Store, message_first: bool
) -> None:
    # With the chat list hidden, the extension makes the row from the newest message, at that message's own time
    # and with no word of who wrote it.
    batch = [_line("m1", "see you there", own=True), _line("L", "see you there")]
    store.upsert_messages(MESSENGER_ACCOUNT, batch if message_first else batch[::-1])
    assert _credit(store) == ("me", "see you there")


def test_a_list_read_that_caught_no_line_keeps_the_stored_line_and_its_writer(store: Store) -> None:
    store.upsert_messages(MESSENGER_ACCOUNT, [_line("L", "sure", own=True)])
    store.upsert_messages(MESSENGER_ACCOUNT, [_line("L", "")])
    assert _credit(store) == ("me", "sure")


def test_a_list_read_that_caught_no_name_still_names_the_contact(store: Store) -> None:
    store.upsert_messages(MESSENGER_ACCOUNT, [_line("L", "sure", own=True)])
    store.upsert_messages(MESSENGER_ACCOUNT, [_line("L", "noon then", conv="")])
    assert _credit(store) == ("Jordan Lake", "noon then")


def test_the_note_to_self_chat_stays_scotts_whatever_the_list_says(store: Store) -> None:
    store.upsert_account("gmail", "scott@example.com", "Personal Gmail")
    mail = IngestMessage(source="gmail", from_address="scott@example.com", from_name="Scott McCarty", subject="x")
    store.upsert_messages("scott@example.com", [mail])
    store.upsert_messages(MESSENGER_ACCOUNT, [_line("L", "milk", own=True, conv="Scott McCarty")])
    store.upsert_messages(MESSENGER_ACCOUNT, [_line("L", "eggs", conv="Scott McCarty")])
    assert _credit(store) == ("me", "eggs")
    # The web app shows the participants, or the sender when there are none.
    [row] = store.list_threads(source="messenger")
    assert (row.participants or (row.from_name,)) == ("me",)


@pytest.mark.parametrize("to_me", ["me", "Me"])
def test_a_line_addressed_to_me_keeps_the_note_to_self_chat_as_me(store: Store, to_me: str) -> None:
    # One line was stored under his name, before Bento knew the name was his: it is still not a contact.
    unstamped = _line("m2", "eggs", own=True, conv="Scott McCarty", ts=_PAST_TS + 60)
    store.upsert_messages(MESSENGER_ACCOUNT, [_line("m1", "milk", own=True, conv=to_me), unstamped])
    assert store.list_threads()[0].participants == ("me",)


def test_the_compose_picker_still_offers_a_chat_whose_latest_line_is_scotts(store: Store) -> None:
    store.upsert_messages(MESSENGER_ACCOUNT, [_line("L", "lunch?")])
    store.upsert_messages(MESSENGER_ACCOUNT, [_line("L", "sure", own=True)])
    assert [r["name"] for r in store.messenger_recipients()] == ["Jordan Lake"]


# ---- 4. unread ingests as unread --------------------------------------------


def test_unread_message_ingests_as_unread(store: Store) -> None:
    store.upsert_messages(
        MESSENGER_ACCOUNT,
        [
            _chat("u1", subject="ping", unread=True),
            _chat("r1", source_thread_id="cid_read", subject="seen", unread=False),
        ],
    )
    rows = {r.thread_id: r for r in store.list_threads(source="messenger")}
    assert rows[f"messenger:{_CID}"].unread is True  # the unread chat drives the bold treatment
    assert rows["messenger:cid_read"].unread is False


# ---- 5. provider routing: messenger is personal by design -------------------


def test_messenger_account_is_personal_and_routes_to_openrouter() -> None:
    # Chats are private: the Messenger account is personal BY DESIGN, so it must never reach Vertex.
    assert models.is_personal("messenger", {}) is True
    # An empty allowlist means "all Vertex" for ordinary accounts, but must NOT demote Messenger.
    assert models.is_personal("messenger", {"openrouter_accounts": []}) is True
    assert models.provider_for("messenger", {}) == "openrouter"
    # Contrast: a Red Hat (or any other) address stays Vertex.
    assert models.is_personal("worker@example.com", {}) is False
    assert models.provider_for("worker@example.com", {}) == "vertex"


# ---- 6. inbox membership is owned by set_inbox_truth ------------------------


def _in_inbox_thread_ids(store: Store) -> set[str]:
    return {r.thread_id for r in store.list_threads(source="messenger", inbox_only=True)}


def test_freshly_ingested_messenger_message_is_out_of_the_inbox_until_set_inbox_truth(store: Store) -> None:
    store.upsert_messages(MESSENGER_ACCOUNT, [_chat("m1", subject="hey")])
    # upsert ignores in_inbox; a brand-new row defaults OUT of the inbox.
    assert _in_inbox_thread_ids(store) == set()

    # Add-only truth pass with the raw (colon-free) source_message_id brings the conversation in.
    added, removed = store.set_inbox_truth(MESSENGER_ACCOUNT, "messenger", {"m1"}, floor=_FLOOR, remove=False)
    assert added == 1
    assert removed == 0
    assert _in_inbox_thread_ids(store) == {f"messenger:{_CID}"}


# ---- 7. resurrection guard: an archived chat stays archived -----------------


def test_archived_messenger_is_not_resurrected_but_a_newer_message_brings_it_back(store: Store) -> None:
    # Ingest with a STABLE past ts so the archive guard compares ts_utc, not the churning received_at.
    store.upsert_messages(MESSENGER_ACCOUNT, [_chat("m1", subject="old chat", ts=_PAST_TS)])
    store.set_inbox_truth(MESSENGER_ACCOUNT, "messenger", {"m1"}, floor=_FLOOR, remove=False)
    assert _in_inbox_thread_ids(store) == {f"messenger:{_CID}"}

    # Archive it the way the app does: Bento-local, stamping archived_at (now) and dropping it out.
    assert store.perform_action("archive", f"messenger:{_CID}") is not None
    assert _in_inbox_thread_ids(store) == set()

    # A re-run of the add-only truth pass must NOT resurrect it: the message is older than the stamp.
    added, _ = store.set_inbox_truth(MESSENGER_ACCOUNT, "messenger", {"m1"}, floor=_FLOOR, remove=False)
    assert added == 0
    assert _in_inbox_thread_ids(store) == set()

    # A genuinely newer message in the same conversation DOES bring it back (Gmail semantics).
    store.upsert_messages(MESSENGER_ACCOUNT, [_chat("m2", subject="new chat", from_address="alex", ts=_FUTURE_TS)])
    added, _ = store.set_inbox_truth(MESSENGER_ACCOUNT, "messenger", {"m2"}, floor=_FLOOR, remove=False)
    assert added == 1
    assert _in_inbox_thread_ids(store) == {f"messenger:{_CID}"}


def test_archived_messenger_with_no_machine_ts_is_not_resurrected_by_a_re_scrape(store: Store) -> None:
    # A list-row chat can arrive with NO machine ts (a relative label). The archive guard then falls
    # back to received_at -- which upsert must keep STABLE across re-scrapes, or a no-op re-ingest would
    # churn received_at past the archive stamp and wrongly resurrect the conversation.
    store.upsert_messages(MESSENGER_ACCOUNT, [_chat("m1", subject="old chat", ts=None)])
    store.set_inbox_truth(MESSENGER_ACCOUNT, "messenger", {"m1"}, floor=_FLOOR, remove=False)
    assert _in_inbox_thread_ids(store) == {f"messenger:{_CID}"}

    assert store.perform_action("archive", f"messenger:{_CID}") is not None
    assert _in_inbox_thread_ids(store) == set()

    # Re-scrape the SAME row (same id, no new text) and re-run the add-only truth pass: still archived,
    # because the preserved received_at stays older than the archive stamp.
    store.upsert_messages(MESSENGER_ACCOUNT, [_chat("m1", subject="old chat", ts=None)])
    added, _ = store.set_inbox_truth(MESSENGER_ACCOUNT, "messenger", {"m1"}, floor=_FLOOR, remove=False)
    assert added == 0
    assert _in_inbox_thread_ids(store) == set()


# ---- 8. archive/read stay Bento-local while Messenger's own mirror is off ----


def test_read_mark_applies_locally_and_stays_local(store: Store) -> None:
    store.update_settings({"messenger_mirror": {"enabled": False, "dry_run": True}})  # on by default since a2870
    store.upsert_messages(MESSENGER_ACCOUNT, [_chat("u1", subject="ping", unread=True)])
    rows = {r.thread_id: r for r in store.list_threads(source="messenger")}
    assert rows[f"messenger:{_CID}"].unread is True
    # Read-mark the conversation: Bento flips it read at once, and the action is 'local' (never queued).
    summary = store.perform_action("read", f"messenger:{_CID}")
    assert summary is not None
    assert summary["state"] == "local"  # nothing queued for the extension
    rows = {r.thread_id: r for r in store.list_threads(source="messenger")}
    assert rows[f"messenger:{_CID}"].unread is False
    # The Messenger account has no queued actions to drain.
    assert "messenger" not in store.accounts_with_pending_actions()


def test_archive_is_local_and_not_queued_by_default(store: Store) -> None:
    store.update_settings({"messenger_mirror": {"enabled": False, "dry_run": True}})  # on by default since a2870
    store.upsert_messages(MESSENGER_ACCOUNT, [_chat("m1", subject="hey")])
    summary = store.perform_action("archive", f"messenger:{_CID}")
    assert summary is not None
    assert summary["state"] == "local"
    assert "messenger" not in store.accounts_with_pending_actions()


def _enable_messages_mirror(store: Store) -> None:
    store.update_settings({"messages_mirror": {"enabled": True}})


def test_archive_stays_local_even_with_the_messages_mirror_on(store: Store) -> None:
    # messages_mirror is the Messages source's own switch, so a messenger archive is STILL Bento-local with it
    # on, never queued for the extension (contrast test_messages, where the same flag queues it).
    _enable_messages_mirror(store)
    store.update_settings({"messenger_mirror": {"enabled": False, "dry_run": True}})  # isolate messages_mirror
    store.upsert_messages(MESSENGER_ACCOUNT, [_chat("m1", subject="hey")])
    summary = store.perform_action("archive", f"messenger:{_CID}")
    assert summary is not None
    assert summary["state"] == "local"  # NOT 'queued': the wrong switch
    assert "messenger" not in store.accounts_with_pending_actions()
    assert store.pending_actions("messenger") == []


def test_read_stays_local_even_with_the_messages_mirror_on(store: Store) -> None:
    _enable_messages_mirror(store)
    # messenger_mirror is on by default (a2870), so disable it here to prove the point: messages_mirror is
    # messenger's WRONG switch and alone must not queue a Messenger read.
    store.update_settings({"messenger_mirror": {"enabled": False, "dry_run": True}})
    store.upsert_messages(MESSENGER_ACCOUNT, [_chat("m1", subject="ping", unread=True)])
    summary = store.perform_action("read", f"messenger:{_CID}")
    assert summary is not None
    assert summary["state"] == "local"  # NOT 'queued': the wrong switch
    assert "messenger" not in store.accounts_with_pending_actions()
    assert store.pending_actions("messenger") == []
