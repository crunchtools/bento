# SPDX-License-Identifier: AGPL-3.0-or-later
"""The "messenger" source (Facebook Messenger), modelled on the Messages source but READ-ONLY.

A Messenger chat is stored, grouped, rendered DM-style and routed to the personal provider
exactly like Google Messages -- never coerced to gmail and never summarised on Vertex. The one
difference is that Messenger is READ-ONLY: a messenger archive/read is always Bento-local and is
NEVER queued for the extension, even when the Messages archive/read mirror is enabled (there is no
messenger mirror -- unlike Messages). These mirror the relevant subset of test_messages.py.
"""

from __future__ import annotations

import pytest

from bento import models
from bento.eml import IngestMessage, parse_eml
from bento.models import MESSENGER_ACCOUNT
from bento.store import Store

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
    assert store.count_threads("messenger") == 1  # grouped on the conversation id, not split per message
    detail = store.get_thread(f"messenger:{_CID}")
    assert detail is not None
    assert len(detail.messages) == 2


# ---- 3. DM-style rendering (no email subject-title) --------------------------
def test_dm_renders_with_the_other_party_and_the_dm_chip(store: Store) -> None:
    store.upsert_messages(
        MESSENGER_ACCOUNT,
        [
            _chat("m1", from_name="Alex", from_address="alex", subject="Running late", ts=_PAST_TS),
            _chat("m2", from_name="me", from_address="self", subject="No worries", ts=_PAST_TS + 60),
        ],
    )
    detail = store.get_thread(f"messenger:{_CID}")
    assert detail is not None
    # DM-style, like a Messages/Slack DM: the other party's latest non-self line, prefixed "DM with <name>".
    assert detail.title == "DM with Alex — Running late"
    assert detail.participants == ("Alex", "me")
    # Not an email-style subject-title: the chip-prefixed title is not the bare latest subject.
    assert detail.subject == "No worries"
    assert detail.title != detail.subject


def test_group_dm_renders_with_every_other_party(store: Store) -> None:
    store.upsert_messages(
        MESSENGER_ACCOUNT,
        [
            _chat("m1", from_name="Alex", from_address="alex", subject="Can you review?", chip="Group DM", ts=_PAST_TS),
            _chat("m2", from_name="Bri", from_address="bri", subject="On it", chip="Group DM", ts=_PAST_TS + 60),
            _chat("m3", from_name="me", from_address="self", subject="thanks", chip="Group DM", ts=_PAST_TS + 120),
        ],
    )
    detail = store.get_thread(f"messenger:{_CID}")
    assert detail is not None
    # Group DM: the chip lists the other parties and the title carries the latest non-self line.
    assert detail.title == "Group DM: Alex, Bri — On it"
    assert detail.participants == ("Alex", "Bri", "me")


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


# ---- 8. Bento-local archive/read, and NEVER queued -- Messenger is READ-ONLY ----


def test_read_mark_applies_locally_and_stays_local(store: Store) -> None:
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


def test_archive_is_local_never_queued(store: Store) -> None:
    store.upsert_messages(MESSENGER_ACCOUNT, [_chat("m1", subject="hey")])
    summary = store.perform_action("archive", f"messenger:{_CID}")
    assert summary is not None
    assert summary["state"] == "local"
    assert "messenger" not in store.accounts_with_pending_actions()


def _enable_mirror(store: Store) -> None:
    store.update_settings({"messages_mirror": {"enabled": True}})


def test_archive_stays_local_even_with_the_messages_mirror_on(store: Store) -> None:
    # The crux of a2786: Messenger is READ-ONLY. The archive/read mirror is Messages-only, so even with
    # messages_mirror enabled a messenger archive is STILL Bento-local, never queued for the extension
    # (contrast test_messages, where the same flag flips the state to 'queued').
    _enable_mirror(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_chat("m1", subject="hey")])
    summary = store.perform_action("archive", f"messenger:{_CID}")
    assert summary is not None
    assert summary["state"] == "local"  # NOT 'queued' -- there is no messenger mirror
    assert "messenger" not in store.accounts_with_pending_actions()
    assert store.pending_actions("messenger") == []


def test_read_stays_local_even_with_the_messages_mirror_on(store: Store) -> None:
    _enable_mirror(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_chat("m1", subject="ping", unread=True)])
    summary = store.perform_action("read", f"messenger:{_CID}")
    assert summary is not None
    assert summary["state"] == "local"  # read-only: never queued, flag on or off
    assert "messenger" not in store.accounts_with_pending_actions()
    assert store.pending_actions("messenger") == []
