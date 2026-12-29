# SPDX-License-Identifier: AGPL-3.0-or-later
"""The recipient ('to') line on chat rows (a2792).

Every Slack channel post reads "to #channel", Slack DMs / group DMs name the participants, and every
Messages / Messenger row names the other party or reads "me" as Gmail would -- both at ingest and via
the one-off backfill that repairs rows stored before the rule existed, so no chat row is left with an
empty to-line (the header rendered "to …").
"""

from __future__ import annotations

import pytest

from bento.eml import IngestMessage
from bento.models import MESSAGES_ACCOUNT
from bento.store import Store

_PAST_TS = 1_700_000_000.0


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    yield s
    s.close()


def _slack(
    mid: str,
    *,
    thread: str = "C1",
    from_name: str = "Lee Sample",
    from_address: str = "",
    to: str = "",
    chip: str = "#forum",
    ts: float = _PAST_TS,
) -> IngestMessage:
    """One Slack message as a collector saw it; ``from_address='self'`` marks Scott's own."""
    return IngestMessage(
        source="slack",
        source_message_id=mid,
        source_thread_id=thread,
        from_name=from_name,
        from_name_sourced=True,
        from_address=from_address,
        to=to,
        chip=chip,
        subject="hi",
        ts=ts,
    )


def _text(
    mid: str,
    *,
    thread: str = "cid1",
    from_name: str = "Alex",
    from_address: str = "",
    to: str = "",
    chip: str = "DM",
    ts: float = _PAST_TS,
    source: str = "messages",
) -> IngestMessage:
    """One Google Messages / Messenger text; ``from_address='self'`` marks Scott's own send."""
    return IngestMessage(
        source=source,
        source_message_id=mid,
        source_thread_id=thread,
        from_name=from_name,
        from_address=from_address,
        to=to,
        chip=chip,
        subject="hi",
        ts=ts,
    )


def _tos(store: Store, thread_id: str) -> list[str]:
    detail = store.get_thread(thread_id)
    assert detail is not None
    return [m.to for m in detail.messages]


def _blank_all_to_lines(store: Store) -> None:
    """Simulate the pre-rule state: every stored row with an empty to-line."""
    with store._lock:
        store._conn.execute("UPDATE messages SET to_line = ''")
        if store._fts:
            store._conn.execute("UPDATE messages_fts SET to_line = ''")
        store._conn.commit()


# ---- ingest: Slack ----------------------------------------------------------


def test_channel_post_is_addressed_to_the_channel(store: Store) -> None:
    store.upsert_messages("", [_slack("s1", chip="#forum-hummingbird", to="")])
    assert _tos(store, "slack:C1") == ["#forum-hummingbird"]


def test_channel_post_without_a_name_falls_back_to_the_bare_chip(store: Store) -> None:
    store.upsert_messages("", [_slack("s1", chip="#channel", to="")])
    assert _tos(store, "slack:C1") == ["#channel"]


def test_dm_keeps_the_resolved_participants(store: Store) -> None:
    # A Slack DM / group DM already carries resolved members from the API; ingest never clobbers them.
    store.upsert_messages("", [_slack("s1", chip="DM", to="Max Placeholder, me")])
    assert _tos(store, "slack:C1") == ["Max Placeholder, me"]


def test_slack_group_dm_without_members_is_left_empty_at_ingest(store: Store) -> None:
    # No #chip and no resolved members: ingest leaves it empty rather than guess -- the one-off
    # migration (and the next API sync) name it from the resolved members.
    store.upsert_messages("", [_slack("s1", chip="Group DM", to="", from_address="")])
    assert _tos(store, "slack:C1") == [""]


# ---- ingest: Messages / Messenger ------------------------------------------


def test_incoming_text_is_addressed_to_me(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", from_name="Alex", from_address="", to="")])
    assert _tos(store, "messages:cid1") == ["me"]


def test_sent_text_names_the_other_party(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", from_name="me", from_address="self", to="Alex")])
    assert _tos(store, "messages:cid1") == ["Alex"]


def test_incoming_messenger_chat_is_addressed_to_me(store: Store) -> None:
    store.upsert_messages("", [_text("x1", source="messenger", from_name="Pat", from_address="", to="")])
    assert _tos(store, "messenger:cid1") == ["me"]


# ---- the one-off backfill ---------------------------------------------------


def test_backfill_names_a_channel_by_its_chip(store: Store) -> None:
    store.upsert_messages("", [_slack("s1", chip="#forum", to="was-filled")])
    _blank_all_to_lines(store)
    assert store.backfill_chat_to_lines() == 1
    assert _tos(store, "slack:C1") == ["#forum"]


def test_backfill_names_a_group_dm_by_its_participants(store: Store) -> None:
    # A group DM the API could not resolve: two contacts and Scott, all stored with an empty to-line.
    store.upsert_messages(
        "",
        [
            _slack("s1", chip="Group DM", from_name="Alex", from_address="", to="", ts=_PAST_TS),
            _slack("s2", chip="Group DM", from_name="Bri", from_address="", to="", ts=_PAST_TS + 60),
            _slack("s3", chip="Group DM", from_name="me", from_address="self", to="", ts=_PAST_TS + 120),
        ],
    )
    assert store.backfill_chat_to_lines() == 3
    tos = _tos(store, "slack:C1")
    assert tos[0] == "Bri, me"  # received from Alex -> the other members, then me
    assert tos[1] == "Alex, me"  # received from Bri -> the other members, then me
    assert tos[2] == "Alex, Bri"  # Scott's own -> the other parties, no "me"


def test_backfill_names_a_one_to_one_dm(store: Store) -> None:
    store.upsert_messages(
        "",
        [
            _slack("s1", chip="DM", from_name="Dana", from_address="", to="", ts=_PAST_TS),
            _slack("s2", chip="DM", from_name="me", from_address="self", to="", ts=_PAST_TS + 60),
        ],
    )
    store.backfill_chat_to_lines()
    tos = _tos(store, "slack:C1")
    assert tos[0] == "me"  # received -> me
    assert tos[1] == "Dana"  # Scott's own -> the other party


def test_backfill_incoming_text_reads_me(store: Store) -> None:
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", from_name="Alex", from_address="", to="Alex")])
    _blank_all_to_lines(store)
    store.backfill_chat_to_lines()
    assert _tos(store, "messages:cid1") == ["me"]


def test_backfill_sent_text_names_the_contact(store: Store) -> None:
    store.upsert_messages(
        MESSAGES_ACCOUNT,
        [
            _text("m1", from_name="Alex", from_address="", to="Alex", ts=_PAST_TS),
            _text("m2", from_name="me", from_address="self", to="Alex", ts=_PAST_TS + 60),
        ],
    )
    _blank_all_to_lines(store)
    store.backfill_chat_to_lines()
    tos = _tos(store, "messages:cid1")
    assert tos[0] == "me"  # received from Alex
    assert tos[1] == "Alex"  # Scott's own -> the contact


def test_backfill_is_idempotent_and_leaves_no_empty_chat_row(store: Store) -> None:
    store.upsert_messages(
        "",
        [
            _slack("s1", chip="#forum", to=""),
            _slack("s2", thread="C2", chip="Group DM", from_name="Alex", from_address="", to=""),
        ],
    )
    store.upsert_messages(MESSAGES_ACCOUNT, [_text("m1", from_name="Alex", from_address="", to="")])
    _blank_all_to_lines(store)
    first = store.backfill_chat_to_lines()
    second = store.backfill_chat_to_lines()
    assert first >= 1
    assert second == 0  # nothing left to fill
    with store._lock:
        empty = store._conn.execute(
            "SELECT COUNT(*) FROM messages WHERE source IN ('slack', 'messages', 'messenger')"
            " AND TRIM(COALESCE(to_line, '')) = ''"
        ).fetchone()[0]
    assert empty == 0


def test_backfill_never_leaves_a_self_row_blank_without_a_chip(store: Store) -> None:
    # Pathological: Scott's own Slack line whose conversation type was unknown (so no chip) and whose
    # thread reveals no other party. The migration must still fill it, never leave a bare "to …".
    store.upsert_messages("", [_slack("s1", chip="", from_name="me", from_address="self", to="")])
    store.backfill_chat_to_lines()
    assert _tos(store, "slack:C1") == ["me"]


def test_backfill_leaves_a_resolved_to_line_untouched(store: Store) -> None:
    store.upsert_messages("", [_slack("s1", chip="DM", to="Max Placeholder, me")])
    assert store.backfill_chat_to_lines() == 0  # the row is already filled; nothing to do
    assert _tos(store, "slack:C1") == ["Max Placeholder, me"]
