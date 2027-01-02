# SPDX-License-Identifier: AGPL-3.0-or-later
"""Slack native archive (a2870): archiving a DM or group DM in Bento closes it in Slack too
(conversations.close), and unarchive reopens it (conversations.open). A CHANNEL is NEVER closed --
in a channel /close means /leave -- so a channel's archive stays Bento-local, queued for nothing.

No mirror toggle: like Slack's read marks, a DM/group-DM archive goes out live once queued. The gate is
BOTH the DM/group-DM id shape (no root-ts dot) AND a DM/Group DM chip, so a channel -- even one stored
under a bare conversation id -- can never slip through to a close.
"""

from __future__ import annotations

import pytest

from bento.eml import IngestMessage
from bento.store import Store

_ACCOUNT = "workspace"
_PAST_TS = 1_700_000_000.0


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    yield s
    s.close()


def _msg(cid: str, *, chip: str, unread: bool = False) -> IngestMessage:
    """One Slack message in conversation ``cid`` with the descriptor ``chip`` ('DM' / 'Group DM' / '#name').
    The thread id becomes ``slack:<cid>``; a DM/group DM uses the bare conversation id, a channel its ts."""
    return IngestMessage(
        source="slack",
        source_message_id=f"slack:{cid}:m1",
        source_thread_id=cid,
        from_name="Tom",
        to="me",
        chip=chip,
        subject="hey",
        unread=unread,
        ts=_PAST_TS,
    )


def _archive(store: Store, cid: str, *, chip: str) -> dict:
    store.upsert_messages(_ACCOUNT, [_msg(cid, chip=chip)])
    summary = store.perform_action("archive", f"slack:{cid}")
    assert summary is not None
    return summary


def test_dm_archive_queues_a_close_for_the_extension(store: Store) -> None:
    summary = _archive(store, "D0ABC123", chip="DM")
    assert summary["state"] == "queued"
    assert _ACCOUNT in store.accounts_with_pending_actions()
    [entry] = store.pending_actions(_ACCOUNT)
    assert entry["action"] == "archive"
    assert entry["source"] == "slack"
    assert entry["slack_conv_id"] == "D0ABC123"  # the conversation id, no "slack:" prefix
    assert entry["gmail_thread_ids"] == []


def test_group_dm_archive_queues_a_close(store: Store) -> None:
    # A group DM's id is C-prefixed on Enterprise Grid, like a channel's -- the 'Group DM' chip is what tells
    # them apart, so it must still queue a close.
    summary = _archive(store, "C0GROUP1", chip="Group DM")
    assert summary["state"] == "queued"
    [entry] = store.pending_actions(_ACCOUNT)
    assert entry["action"] == "archive"
    assert entry["source"] == "slack"
    assert entry["slack_conv_id"] == "C0GROUP1"


def test_unarchive_queues_an_open(store: Store) -> None:
    store.upsert_messages(_ACCOUNT, [_msg("D0ABC123", chip="DM")])
    store.perform_action("archive", "slack:D0ABC123")
    store.pending_actions(_ACCOUNT)  # hand the close out
    summary = store.perform_action("unarchive", "slack:D0ABC123")
    assert summary is not None
    assert summary["state"] == "queued"
    [entry] = store.pending_actions(_ACCOUNT)
    assert entry["action"] == "unarchive"
    assert entry["source"] == "slack"
    assert entry["slack_conv_id"] == "D0ABC123"


def test_channel_thread_archive_stays_bento_local(store: Store) -> None:
    # A channel message/thread is keyed by its ts (it holds a "."), so _slack_conversation_id screens it out:
    # the archive drops it from Bento's inbox but queues nothing, and the channel is never left.
    summary = _archive(store, "1735241234.001200", chip="#general")
    assert summary["state"] == "local"
    assert _ACCOUNT not in store.accounts_with_pending_actions()
    assert store.pending_actions(_ACCOUNT) == []


def test_channel_under_a_bare_id_still_stays_local(store: Store) -> None:
    # Belt and suspenders: even a channel stored under a bare, dot-free conversation id (so the id-shape test
    # alone would pass it) is held back by the '#' chip -- a channel is NEVER closed.
    summary = _archive(store, "C0CHAN99", chip="#general")
    assert summary["state"] == "local"
    assert _ACCOUNT not in store.accounts_with_pending_actions()
    assert store.pending_actions(_ACCOUNT) == []


def test_unarchive_supersedes_a_pending_close(store: Store) -> None:
    # archive then unarchive before the first goes out: only the latest (the open) is queued, so the tab is not
    # driven twice to opposite ends.
    store.upsert_messages(_ACCOUNT, [_msg("D0ABC123", chip="DM")])
    first = store.perform_action("archive", "slack:D0ABC123")
    assert first is not None and first["state"] == "queued"
    store.perform_action("unarchive", "slack:D0ABC123")
    actions = [e["action"] for e in store.pending_actions(_ACCOUNT)]
    assert actions == ["unarchive"]
