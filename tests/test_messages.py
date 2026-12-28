# SPDX-License-Identifier: AGPL-3.0-or-later
"""The "messages" source (Google Messages / SMS-RCS), built to Slack parity.

A text conversation is stored, grouped, rendered DM-style and routed to the personal
provider exactly like a Slack DM -- never coerced to gmail and never summarised on Vertex.
These mirror the Slack/Gmail cases in test_store.py and test_models.py.
"""

from __future__ import annotations

import pytest

from bento import models
from bento.eml import IngestMessage, parse_eml
from bento.models import MESSAGES_ACCOUNT
from bento.store import Store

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


def _text(
    source_message_id: str,
    *,
    source_thread_id: str = _CID,
    from_name: str = "Alex",
    from_address: str = "alex",
    subject: str = "hi",
    chip: str = "DM",
    ts: float = _PAST_TS,
    unread: bool = False,
) -> IngestMessage:
    """One Google Messages text, as the collector saw it."""
    return IngestMessage(
        source="messages",
        source_message_id=source_message_id,
        source_thread_id=source_thread_id,
        from_name=from_name,
        from_address=from_address,
        subject=subject,
        chip=chip,
        ts=ts,
        unread=unread,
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
    assert store.count_threads("messages") == 1  # grouped on the conversation id, not split per message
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
