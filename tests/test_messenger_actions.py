# SPDX-License-Identifier: AGPL-3.0-or-later
"""Messenger write mirror (a2795): archive / mark-unread queued for the extension, behind a flag.

Modelled on the Messages mirror. Both default ENABLED (a2870) so a Messenger archive/mark-unread is queued
rather than left Bento-local, but ride in dry-run (the extension finds and label-checks the conversation's
row control but does not click) until dry_run is turned off; disabling the mirror keeps them Bento-local.
"""

from __future__ import annotations

import json
import re
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

import pytest

from bento.eml import IngestMessage
from bento.models import MESSENGER_ACCOUNT
from bento.store import ACTION_MAX_ATTEMPTS, CountScope, Store
from bento.webserver import BentoApp

_CID = "7700441122"
_PAST_TS = 1_700_000_000.0


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    yield s
    s.close()


def _bubble(
    mid: str,
    *,
    unread: bool = False,
    own: bool = False,
    cid: str = _CID,
    request: str = "",
    e2ee: bool = False,
) -> IngestMessage:
    return IngestMessage(
        source="messenger",
        source_message_id=f"M{cid}_{mid}",
        source_thread_id=cid,
        from_name="me" if own else "Tom",
        from_address="self" if own else "",
        to="weekend crew",
        chip="Group DM",
        subject="hey",
        unread=unread,
        request=request,
        e2ee=e2ee,
        ts=_PAST_TS,
    )


def _enable(store: Store, *, dry_run: bool = True) -> None:
    store.update_settings({"messenger_mirror": {"enabled": True, "dry_run": dry_run}})


def _disable(store: Store) -> None:
    store.update_settings({"messenger_mirror": {"enabled": False, "dry_run": True}})


def test_messenger_mirror_defaults_on_and_dry_run(store: Store) -> None:
    # ENABLED, dry-run ON out of the box (a2870): a mirrored archive is queued-and-probed, not left Bento-local,
    # and no real click lands until dry_run is turned off.
    assert store.get_settings()["messenger_mirror"] == {"enabled": True, "dry_run": True}


def test_archive_stays_bento_local_when_the_mirror_is_off(store: Store) -> None:
    _disable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    summary = store.perform_action("archive", f"messenger:{_CID}")
    assert summary is not None
    assert summary["state"] == "local"  # Bento's own archive applied; nothing queued for Messenger
    assert MESSENGER_ACCOUNT not in store.accounts_with_pending_actions()


def test_archive_queues_for_the_extension_when_the_mirror_is_on(store: Store) -> None:
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    summary = store.perform_action("archive", f"messenger:{_CID}")
    assert summary is not None
    assert summary["state"] == "queued"
    assert MESSENGER_ACCOUNT in store.accounts_with_pending_actions()
    pending = store.pending_actions(MESSENGER_ACCOUNT)
    assert len(pending) == 1
    entry = pending[0]
    assert entry["action"] == "archive"
    assert entry["source"] == "messenger"
    assert entry["messenger_thread_id"] == _CID  # the conversation id, no "messenger:" prefix
    assert entry["dry_run"] is True  # dry-run by default until confirmed live
    assert entry["gmail_thread_ids"] == []  # not a Gmail action


def _inbox_and_archived(store: Store, cid: str) -> tuple[int, str]:
    row = store._conn.execute(
        "SELECT in_inbox, archived_at FROM messages WHERE thread_id = ? LIMIT 1", (f"messenger:{cid}",)
    ).fetchone()
    return int(row["in_inbox"]), str(row["archived_at"] or "")


def test_unarchive_restores_the_inbox_and_clears_the_archive_stamp(store: Store) -> None:
    # "Move to Inbox" undoes a chat-source archive: back in the inbox AND archived_at cleared, or the next
    # inbox-truth sweep (which honours archived_at) would drop it straight back out.
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    store.perform_action("archive", f"messenger:{_CID}")
    in_inbox, archived = _inbox_and_archived(store, _CID)
    assert in_inbox == 0 and archived != ""  # archived: out of the inbox, stamped
    assert store.perform_action("unarchive", f"messenger:{_CID}") is not None
    in_inbox, archived = _inbox_and_archived(store, _CID)
    assert in_inbox == 1 and archived == ""  # back in the inbox, stamp cleared


def test_unarchive_queues_for_the_extension_when_the_mirror_is_on(store: Store) -> None:
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    store.perform_action("archive", f"messenger:{_CID}")
    summary = store.perform_action("unarchive", f"messenger:{_CID}")
    assert summary is not None
    assert summary["state"] == "queued"
    pending = store.pending_actions(MESSENGER_ACCOUNT)
    assert pending[-1]["action"] == "unarchive"
    assert pending[-1]["dry_run"] is True  # dry-run until confirmed live, like the other Messenger mirrors


def _queued_count(store: Store, action: str) -> int:
    row = store._conn.execute(
        "SELECT COUNT(*) AS n FROM actions WHERE action = ? AND state IN ('queued', 'sent')", (action,)
    ).fetchone()
    return int(row["n"])


def test_duplicate_queued_messenger_action_collapses_into_the_one_in_flight(store: Store) -> None:
    # A second unarchive (or mute, archive, ...) on the same thread while one is still pending must not queue a
    # second mirror -- each would drive the tab (unarchive re-navigates it to /archived/ forever). The dup is
    # collapsed into the id already in flight (a2795, Prime live-QE: harmful 439 retry-loop).
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    store.perform_action("archive", f"messenger:{_CID}")
    first = store.perform_action("unarchive", f"messenger:{_CID}")
    assert first is not None and first["state"] == "queued"
    assert _queued_count(store, "unarchive") == 1
    second = store.perform_action("unarchive", f"messenger:{_CID}")
    assert second is not None
    assert second["id"] == first["id"]  # merged into the in-flight action, not a new one
    assert second["state"] == "queued"
    assert _queued_count(store, "unarchive") == 1  # still exactly one queued, no duplicate


def _pending_by_action(store: Store) -> dict[str, dict]:
    return {p["action"]: p for p in store.pending_actions(MESSENGER_ACCOUNT)}


def test_confirm_live_arms_a_single_messenger_delete_without_flipping_the_global_dry_run(store: Store) -> None:
    # M24: an explicit "Delete chat" confirm runs THIS mirror live even while the global mirror is still in
    # dry-run; every other queued action keeps probing, and the global flag is untouched (a2795, Prime live-QE).
    _enable(store)  # mirror on, global dry_run = True
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", e2ee=True)])
    assert store.perform_action("delete", f"messenger:{_CID}", confirm_live=True) is not None
    assert store.perform_action("mute", f"messenger:{_CID}") is not None  # a normal, un-armed mirror
    pend = _pending_by_action(store)
    assert pend["delete"]["dry_run"] is False  # armed: live despite the global dry_run
    assert pend["mute"]["dry_run"] is True  # everything else still probes
    assert store.get_settings()["messenger_mirror"]["dry_run"] is True  # global flag never flipped


def test_confirm_live_arms_a_messenger_spam_report(store: Store) -> None:
    # M25: the same arm for "Report spam" on an e2ee chat.
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", e2ee=True)])
    assert store.perform_action("spam", f"messenger:{_CID}", confirm_live=True) is not None
    assert _pending_by_action(store)["spam"]["dry_run"] is False


def test_confirm_live_is_ignored_for_a_non_destructive_verb(store: Store) -> None:
    # The arm only lifts dry-run for the irreversible delete/spam; a confirm_live on an archive is ignored.
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", e2ee=True)])
    assert store.perform_action("archive", f"messenger:{_CID}", confirm_live=True) is not None
    assert _pending_by_action(store)["archive"]["dry_run"] is True


def test_re_confirming_arms_an_already_queued_delete(store: Store) -> None:
    # A probe delete already queued, then a live confirm: the collapse upgrades the in-flight action to live
    # rather than swallowing the confirm.
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", e2ee=True)])
    first = store.perform_action("delete", f"messenger:{_CID}")  # queued, un-armed (probe)
    assert first is not None
    second = store.perform_action("delete", f"messenger:{_CID}", confirm_live=True)
    assert second is not None and second["id"] == first["id"]  # collapsed into the in-flight one
    assert _queued_count(store, "delete") == 1
    assert _pending_by_action(store)["delete"]["dry_run"] is False  # ...and upgraded to live


def test_unarchive_is_refused_where_nothing_could_put_the_thread_back(store: Store) -> None:
    # A Gmail thread with no Gmail id can't be moved there, so the next inbox sweep would only take it out again.
    unnamed = IngestMessage(source="gmail", from_address="a@b.com", subject="hi", body_text="x")
    _, threads, _ = store.upsert_messages("you@example.com", [unnamed])
    assert store.perform_action("unarchive", next(iter(threads))) is None


def _unread(store: Store) -> int:
    row = store._conn.execute("SELECT MAX(unread) FROM messages WHERE thread_id = ?", (f"messenger:{_CID}",)).fetchone()
    return int(row[0])


def _list_row(words: str, *, unread: bool = True, cid: str = _CID, ts: float = _PAST_TS) -> IngestMessage:
    # The conversation's ONE list/summary row ("L"), as the Chats-list scrape sends it: its preview line and the
    # site's own unread flag for the whole chat. Not a real bubble.
    return IngestMessage(
        source="messenger",
        source_message_id=f"L{cid}",
        source_thread_id=cid,
        from_name="Tom",
        from_address="",
        to="weekend crew",
        chip="Group DM",
        subject=words,
        snippet=words,
        body_text=words,
        unread=unread,
        ts=ts,
    )


def test_opening_a_chat_whose_only_unread_row_is_the_summary_stays_read_across_scrapes(store: Store) -> None:
    # a2873: a group chat whose bubbles are all read but whose list SUMMARY row ("L") is unread. Opening it marks the
    # chat read in Bento AND mirrors the read to Messenger; but Messenger keeps the chat bold on its own Chats list,
    # so the next scrape re-sends the L row unread. The landed Bento read must still hold that L row read.
    _enable(store)
    tid = f"messenger:{_CID}"
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", unread=False), _list_row("see you then", unread=True)])
    assert _unread(store) == 1  # the L summary row is the one lit row

    queued = store.perform_action("read", tid)  # opening the chat
    assert queued is not None
    assert queued["state"] == "queued"  # the L row was unread, so the read mirrors to Messenger
    assert _unread(store) == 0
    store.complete_action(queued["id"], ok=True)  # Messenger applied the mark-read

    # Messenger still shows the chat unread on its Chats list (its summary stays bold), so a scrape re-sends the L
    # row unread with the SAME preview. Without the fix this re-lights the thread's one remaining unread row.
    store.upsert_messages(MESSENGER_ACCOUNT, [_list_row("see you then", unread=True)])
    assert _unread(store) == 0

    # A genuinely newer line (a changed preview) does re-light it -- the read only held the line it was made on.
    store.upsert_messages(MESSENGER_ACCOUNT, [_list_row("one more thing", unread=True)])
    assert _unread(store) == 1


def test_a_repeated_line_with_a_newer_timestamp_relights_even_when_the_preview_matches(store: Store) -> None:
    # gatehouse r5111657554: a new message whose text happens to match the read line (a short reply, the same
    # emoji sent again) carries a later timestamp -- that is a genuinely new line and must re-light, not be held read.
    _enable(store)
    tid = f"messenger:{_CID}"
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", unread=False), _list_row("👍", unread=True, ts=_PAST_TS)])
    read = store.perform_action("read", tid)
    store.complete_action(read["id"], ok=True)
    assert _unread(store) == 0
    # Same preview text, a minute later: the same emoji sent anew. The newer ts tells it from a stale re-scrape.
    store.upsert_messages(MESSENGER_ACCOUNT, [_list_row("👍", unread=True, ts=_PAST_TS + 60)])
    assert _unread(store) == 1


def test_marking_the_summary_row_unread_again_is_not_overridden_by_the_read_survival(store: Store) -> None:
    # The a2873 survival holds a READ; a later explicit "mark unread" must win, not be forced back to read.
    _enable(store)
    tid = f"messenger:{_CID}"
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", unread=False), _list_row("see you then", unread=True)])
    read = store.perform_action("read", tid)
    store.complete_action(read["id"], ok=True)
    assert _unread(store) == 0

    unread = store.perform_action("unread", tid)  # Scott marks it unread again
    assert unread is not None
    assert _unread(store) == 1
    # A scrape with the same preview must not drag it back to read: the latest mark is now 'unread'.
    store.upsert_messages(MESSENGER_ACCOUNT, [_list_row("see you then", unread=True)])
    assert _unread(store) == 1


def test_read_and_unread_both_reach_messenger_and_only_the_latest_goes_out(store: Store) -> None:
    _enable(store)
    tid = f"messenger:{_CID}"
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", unread=True)])
    assert store.perform_action("unread", tid)["state"] == "local"  # it already was: nothing to send
    assert store.perform_action("read", tid)["state"] == "queued"
    assert store.perform_action("unread", tid)["state"] == "queued"
    assert store.perform_action("read", tid)["state"] == "queued"
    assert [e["action"] for e in store.pending_actions(MESSENGER_ACCOUNT)] == ["read"]


def test_bento_set_read_is_sticky_until_messenger_has_it(store: Store) -> None:
    # A list read before Messenger applied the mark still shows the chat unread: that must not light it again.
    _enable(store)
    tid = f"messenger:{_CID}"
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", unread=True)])
    queued = store.perform_action("read", tid)
    assert queued is not None
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", unread=True)])
    assert _unread(store) == 0
    store.complete_action(queued["id"], ok=True)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", unread=True)])  # nor does one that may be as old
    assert _unread(store) == 0
    line = replace(_bubble("m1"), source_message_id=f"L{_CID}_x")
    for unread, words in ((False, "hi"), (True, "hi again")):  # Messenger shows it read, then a new line
        batch = [replace(line, unread=unread, snippet=words), _bubble("m1", unread=unread)]
        store.upsert_messages(MESSENGER_ACCOUNT, batch, observed_at=datetime.now(UTC).isoformat())
        assert _unread(store) == int(unread)


def test_a_read_messenger_refuses_comes_back_unread(store: Store) -> None:
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", unread=True)])
    queued = store.perform_action("read", f"messenger:{_CID}")
    assert queued is not None
    for _ in range(3):
        store.pending_actions(MESSENGER_ACCOUNT)
        store.complete_action(queued["id"], ok=False, error="the menu has no such item: read")
    assert _unread(store) == 1


def test_star_stays_local_and_trash_is_refused_on_messenger(store: Store) -> None:
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    # Star applies locally but is never mirrored (Messenger has no stars); trash is refused outright (no Trash).
    assert store.perform_action("star", f"messenger:{_CID}")["state"] == "local"
    assert store.perform_action("trash", f"messenger:{_CID}") is None
    assert MESSENGER_ACCOUNT not in store.accounts_with_pending_actions()


def test_mute_queues_for_messenger_but_is_unsupported_elsewhere(store: Store) -> None:
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    assert store.perform_action("mute", f"messenger:{_CID}")["state"] == "queued"
    assert store.pending_actions(MESSENGER_ACCOUNT)[0]["action"] == "mute"
    # Mute exists only on Messenger; a Slack (or any non-Messenger) thread has no such control.
    store.upsert_messages(
        "team",
        [
            IngestMessage(
                source="slack",
                source_message_id="s1",
                source_thread_id="chan",
                from_name="x",
                subject="hi",
                ts=_PAST_TS,
            )
        ],
    )
    assert store.perform_action("mute", "slack:chan") is None


def test_dry_run_off_tells_the_extension_to_click(store: Store) -> None:
    _enable(store, dry_run=False)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    store.perform_action("archive", f"messenger:{_CID}")
    assert store.pending_actions(MESSENGER_ACCOUNT)[0]["dry_run"] is False


def test_delete_chat_queues_messenger_only_and_leaves_the_inbox_locally(store: Store) -> None:
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    summary = store.perform_action("delete", f"messenger:{_CID}")
    assert summary is not None
    assert summary["state"] == "queued"
    pending = store.pending_actions(MESSENGER_ACCOUNT)
    assert [e["action"] for e in pending] == ["delete"]
    assert pending[0]["messenger_thread_id"] == _CID
    assert pending[0]["dry_run"] is True  # the irreversible delete rides dry-run until confirmed live
    # Locally the chat has left the inbox (reversible), like archive -- the destructive part is the mirror.
    assert store.list_threads(inbox_only=True) == []


def test_delete_stays_local_when_the_mirror_is_off(store: Store) -> None:
    _disable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    assert store.perform_action("delete", f"messenger:{_CID}")["state"] == "local"
    assert MESSENGER_ACCOUNT not in store.accounts_with_pending_actions()


def test_react_queues_the_emoji_for_the_target_message_when_the_mirror_is_on(store: Store) -> None:
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    smid = f"M{_CID}_m1"
    summary = store.queue_messenger_react(f"messenger:{_CID}", smid, "👍")
    assert summary is not None
    assert summary["state"] == "queued"
    assert summary["emoji"] == "👍"
    pending = store.pending_actions(MESSENGER_ACCOUNT)
    assert len(pending) == 1
    assert pending[0]["action"] == "react"
    assert pending[0]["messenger_thread_id"] == _CID
    assert pending[0]["source_message_id"] == smid
    assert pending[0]["emoji"] == "👍"
    assert pending[0]["dry_run"] is True
    assert pending[0]["remove"] is False  # a plain react is an add, not an un-react


def test_react_remove_queues_an_unreact_the_extension_can_read_back(store: Store) -> None:
    # Batch 10: toggling Scott's own reaction off queues a react carrying remove=True, which the extension
    # reads back off the pending action to click the checked emoji off instead of adding it.
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    smid = f"M{_CID}_m1"
    summary = store.queue_messenger_react(f"messenger:{_CID}", smid, "👍", remove=True)
    assert summary is not None
    assert summary["remove"] is True
    pending = store.pending_actions(MESSENGER_ACCOUNT)
    assert len(pending) == 1
    assert pending[0]["action"] == "react"
    assert pending[0]["emoji"] == "👍"
    assert pending[0]["remove"] is True


def test_react_writes_the_pill_locally_at_once(store: Store) -> None:
    # Batch 11 item 1: queuing a react/unreact changes the stored pill immediately (local-first), before the
    # mirror confirms, and marks it Scott's own -- so a page reload shows his pick, not the old state.
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    smid = f"M{_CID}_m1"
    store.queue_messenger_react(f"messenger:{_CID}", smid, "👍")
    detail = store.get_thread(f"messenger:{_CID}")
    assert detail is not None
    assert any(r["emoji"] == "👍" and r.get("mine") for r in detail.messages[0].reactions)
    # Toggling it off drops the pill locally at once too.
    store.queue_messenger_react(f"messenger:{_CID}", smid, "👍", remove=True)
    detail = store.get_thread(f"messenger:{_CID}")
    assert detail is not None
    assert all(r["emoji"] != "👍" for r in detail.messages[0].reactions)


def test_react_rolls_the_local_pill_back_when_the_mirror_fails(store: Store) -> None:
    # A mirror failure (result 10 / any ok:false) restores the pre-queue reactions via the undo snapshot.
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    smid = f"M{_CID}_m1"
    summary = store.queue_messenger_react(f"messenger:{_CID}", smid, "❤")
    assert summary is not None and summary["state"] == "queued"
    detail = store.get_thread(f"messenger:{_CID}")
    assert detail is not None and any(r["emoji"] == "❤" for r in detail.messages[0].reactions)
    out = None
    for _ in range(10):
        store.pending_actions(MESSENGER_ACCOUNT)
        out = store.complete_action(summary["id"], ok=False, error="reaction still shown after removal")
        if out is not None and out["state"] == "failed":
            break
    assert out is not None and out["state"] == "failed"
    detail = store.get_thread(f"messenger:{_CID}")
    assert detail is not None and all(r["emoji"] != "❤" for r in detail.messages[0].reactions)


def _pill(store: Store) -> list[str]:
    detail = store.get_thread(f"messenger:{_CID}")
    assert detail is not None
    return [str(r["emoji"]) for r in detail.messages[0].reactions]


@pytest.mark.parametrize("newer_lands", [True, False])
def test_an_older_reaction_never_goes_out_again_after_a_newer_one(store: Store, newer_lands: bool) -> None:
    # Live actions 955-957 (a2899): a refused reaction was tried again after a newer one had landed, and undid it.
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    thread, smid = f"messenger:{_CID}", f"M{_CID}_m1"
    first = store.queue_messenger_react(thread, smid, "❤")
    assert first is not None
    store.pending_actions(MESSENGER_ACCOUNT)
    second = store.queue_messenger_react(thread, smid, "👍")
    assert second is not None
    refused = store.complete_action(first["id"], ok=False, error="reaction not offered")
    assert refused is not None and refused["state"] == "done"
    assert [a["id"] for a in store.pending_actions(MESSENGER_ACCOUNT)] == [second["id"]]
    assert _pill(store) == ["👍"]
    if newer_lands:
        store.complete_action(second["id"], ok=True)
        assert _pill(store) == ["👍"]
    else:
        for _ in range(3):
            store.pending_actions(MESSENGER_ACCOUNT)
            store.complete_action(second["id"], ok=False, error="reaction not offered")
        assert _pill(store) == []  # neither landed, so back to before both


def test_a_refused_reaction_is_tried_again_when_the_newer_one_is_on_another_message(store: Store) -> None:
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1"), _bubble("m2")])
    first = store.queue_messenger_react(f"messenger:{_CID}", f"M{_CID}_m1", "❤")
    assert first is not None
    store.pending_actions(MESSENGER_ACCOUNT)
    assert store.queue_messenger_react(f"messenger:{_CID}", f"M{_CID}_m2", "❤") is not None
    refused = store.complete_action(first["id"], ok=False, error="reaction not offered")
    assert refused is not None and refused["state"] == "queued"


def test_messenger_trash_is_refused(store: Store) -> None:
    # Messenger has no Trash (its destructive action is Delete chat); a 'trash' has no meaning and is refused,
    # so it can never stamp a Trash label onto the conversation and strand it (a2795).
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    assert store.perform_action("trash", f"messenger:{_CID}") is None


def test_archived_view_ignores_a_trash_label_on_a_summary_row(store: Store) -> None:
    # a2795: a stale Trash label on a conversation's 'messenger:L…' summary row (a list preview, not a real
    # message) must NOT hide the thread from the Archived view -- it judges Trash/Spam by the real (M) messages.
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    lrow = f"messenger:L{_CID}_abc"
    store._conn.execute(
        "INSERT INTO messages (message_id, thread_id, source, account, from_address, from_name, subject,"
        " to_line, eml, received_at, ts_utc, in_inbox) VALUES (?,?,'messenger',?,'','weekend crew','preview',"
        "'weekend crew','{}','2026-12-20','2026-12-20T00:00:00+00:00',0)",
        (lrow, f"messenger:{_CID}", MESSENGER_ACCOUNT),
    )
    trash_id = store.label_id_by_path("Trash") or store.create_label("Trash").id
    store._conn.execute("INSERT INTO message_labels (message_id, label_id) VALUES (?, ?)", (lrow, trash_id))
    store._conn.commit()
    rows = store.list_threads(view="archived", accounts=[MESSENGER_ACCOUNT])
    assert any(r.thread_id == f"messenger:{_CID}" for r in rows)


def test_a_failed_messenger_mirror_action_surfaces_in_the_failures_feed(store: Store) -> None:
    # M19: a Messenger mirror action the extension couldn't actuate (here a mute whose control wasn't found)
    # must reach the SAME /api/actions/failures feed a Gmail refusal does, so the UI can tell Scott it didn't
    # go through rather than leaving the optimistic "Muted" toast standing. The feed is source-agnostic.
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    summary = store.perform_action("mute", f"messenger:{_CID}")
    assert summary is not None and summary["state"] == "queued"
    out = None
    for _ in range(10):
        store.pending_actions(MESSENGER_ACCOUNT)
        out = store.complete_action(summary["id"], ok=False, error="messenger control not actuated")
        if out is not None and out["state"] == "failed":
            break
    assert out is not None and out["state"] == "failed"
    assert any(f["action"] == "mute" for f in store.failed_actions_since("2000-01-01"))


def test_react_stays_local_when_the_mirror_is_off(store: Store) -> None:
    _disable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    summary = store.queue_messenger_react(f"messenger:{_CID}", f"M{_CID}_m1", "❤")
    assert summary is not None
    assert summary["state"] == "local"
    assert MESSENGER_ACCOUNT not in store.accounts_with_pending_actions()


def test_react_rejects_an_unsupported_emoji_or_a_non_messenger_thread(store: Store) -> None:
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    assert store.queue_messenger_react(f"messenger:{_CID}", f"M{_CID}_m1", "🤯") is None  # not an offered reaction
    store.upsert_messages(
        "team",
        [
            IngestMessage(
                source="slack",
                source_message_id="s1",
                source_thread_id="chan",
                from_name="x",
                subject="hi",
                ts=_PAST_TS,
            )
        ],
    )
    assert store.queue_messenger_react("slack:chan", "s1", "👍") is None  # reactions are a Messenger write


def test_react_will_not_cross_threads(store: Store) -> None:
    # Security (r5089327077): a bubble id only reacts within its own thread. A request naming another
    # thread's id is refused outright -- it never reaches, or rewrites, the row that owns that id.
    _enable(store)
    other = "9900112233"
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1"), _bubble("x1", cid=other)])
    smid = f"M{_CID}_m1"
    assert store.queue_messenger_react(f"messenger:{other}", smid, "👍") is None
    detail = store.get_thread(f"messenger:{_CID}")
    assert detail is not None
    assert all(r["emoji"] != "👍" for r in detail.messages[0].reactions)


def _gmail_bubble(mid: str, thread: str) -> IngestMessage:
    return IngestMessage(
        source="gmail",
        source_message_id=mid,
        source_thread_id=thread,
        from_name="Tom",
        subject="hey",
        ts=_PAST_TS,
    )


def _end_undo_window(store: Store) -> None:
    """Have every action waiting out its time go out now."""
    store._conn.execute("UPDATE actions SET retry_after = '' WHERE state = 'queued'")
    store._conn.commit()


def _shown(store: Store, thread: str) -> list[str]:
    detail = store.get_thread(f"gmail:{thread}")
    assert detail is not None
    return [str(r["emoji"]) for r in detail.messages[0].reactions]


def test_gmail_react_is_handed_out_as_gmails(store: Store) -> None:
    # a2902: unmarked, the worker asked the Gmail tab for a Messenger reaction and nothing answered.
    store.upsert_messages("someone@example.com", [_gmail_bubble("19c2", "19c1")])
    assert store.queue_messenger_react("gmail:19c1", "19c2", "🎉") is not None
    _end_undo_window(store)
    [entry] = store.pending_actions("someone@example.com")
    assert (entry["source"], entry["thread_id"], entry["source_message_id"]) == ("gmail", "gmail:19c1", "19c2")
    assert re.fullmatch(r"msg-a:r\d+", entry["gmail_id"])
    # Tried again, it names the same message in Gmail.
    store.hold_action_not_ready(entry["id"], "react timed out", turn=entry["turn"])
    _end_undo_window(store)
    [again] = store.pending_actions("someone@example.com")
    assert again["gmail_id"] == entry["gmail_id"]


def test_gmail_react_changed_in_the_undo_window_goes_out_once_as_the_last_pick(store: Store) -> None:
    # a2902: Gmail can't change a sent reaction, so it waits, and the changed one takes its place.
    store.upsert_messages("someone@example.com", [_gmail_bubble("19c2", "19c1")])
    first = store.queue_messenger_react("gmail:19c1", "19c2", "👍")
    assert first is not None and first["due"] > datetime.now(UTC).isoformat()
    assert store.pending_actions("someone@example.com") == []
    second = store.queue_messenger_react("gmail:19c1", "19c2", "🎉")
    assert second is not None
    assert _shown(store, "19c1") == ["🎉"]
    _end_undo_window(store)
    [entry] = store.pending_actions("someone@example.com")
    assert (entry["id"], entry["emoji"]) == (second["id"], "🎉")
    # Refused for good, Bento goes back to before the first pick, which Gmail never had either.
    for _ in range(ACTION_MAX_ATTEMPTS):
        store.complete_action(second["id"], ok=False, error="HTTP 400")
        store.pending_actions("someone@example.com")
    assert [f["id"] for f in store.failed_actions_since("")] == [second["id"]]
    assert _shown(store, "19c1") == []


def test_gmail_react_that_missed_gives_way_to_a_newer_one(store: Store) -> None:
    # While the tab has the first it may be in Gmail already, so it can't be changed (a2924). Once it is known not to
    # have landed it can, and isn't tried again beside the second.
    store.upsert_messages("someone@example.com", [_gmail_bubble("19c2", "19c1")])
    store.queue_messenger_react("gmail:19c1", "19c2", "👍")
    _end_undo_window(store)
    [first] = store.pending_actions("someone@example.com")
    assert store.queue_messenger_react("gmail:19c1", "19c2", "🎉") == {"refused": "Gmail can't remove a sent reaction"}
    store.hold_action_not_ready(first["id"], "no Gmail session seen yet", turn=first["turn"])
    assert store.gmail_react_refusals("gmail:19c1") == {}
    second = store.queue_messenger_react("gmail:19c1", "19c2", "🎉")
    assert second is not None
    _end_undo_window(store)
    [entry] = store.pending_actions("someone@example.com")
    assert entry["id"] == second["id"]
    for _ in range(ACTION_MAX_ATTEMPTS):
        store.complete_action(second["id"], ok=False, error="HTTP 400")
        store.pending_actions("someone@example.com")
    assert _shown(store, "19c1") == []


def test_gmail_react_that_has_gone_out_can_not_be_changed(store: Store) -> None:
    # a2924: Gmail kept both emoji while Bento showed only the new one.
    store.upsert_messages("someone@example.com", [_gmail_bubble("19c2", "19c1"), _gmail_bubble("19c3", "19c1")])
    store.queue_messenger_react("gmail:19c1", "19c2", "👍")
    assert store.gmail_react_refusals("gmail:19c1") == {}  # still his to change
    _end_undo_window(store)
    [entry] = store.pending_actions("someone@example.com")
    store.complete_action(entry["id"], ok=True, turn=entry["turn"])
    assert store.gmail_react_refusals("gmail:19c1") == {"gmail:19c2": "Gmail can't remove a sent reaction"}
    assert store.queue_messenger_react("gmail:19c1", "19c2", "🎉") == {"refused": "Gmail can't remove a sent reaction"}
    assert _shown(store, "19c1") == ["👍"]
    # The other message in the conversation is not affected, nor is one Gmail refused for good.
    assert store.queue_messenger_react("gmail:19c1", "19c3", "🎉") is not None
    for _ in range(ACTION_MAX_ATTEMPTS):
        _end_undo_window(store)
        [entry] = store.pending_actions("someone@example.com")
        store.complete_action(entry["id"], ok=False, error="HTTP 400", turn=entry["turn"])
    assert store.gmail_react_refusals("gmail:19c1") == {"gmail:19c2": "Gmail can't remove a sent reaction"}


def test_gmail_react_nobody_reported_on_can_not_be_changed(store: Store) -> None:
    # a2926: a worker stopped while the Gmail tab had the reaction says nothing, and it may have landed.
    store.upsert_messages("someone@example.com", [_gmail_bubble("19c2", "19c1")])
    store.queue_messenger_react("gmail:19c1", "19c2", "👍")
    _end_undo_window(store)
    [first] = store.pending_actions("someone@example.com")
    store._conn.execute("UPDATE actions SET updated_at = '2020-01-01T00:00:00+00:00'")
    store._conn.commit()
    assert store.accounts_with_pending_actions() == ["someone@example.com"]  # to be tried again
    assert store.queue_messenger_react("gmail:19c1", "19c2", "🎉") == {
        "refused": "Gmail may already have your reaction, and can't change it"
    }
    [again] = store.pending_actions("someone@example.com")
    assert (again["id"], again["emoji"]) == (first["id"], "👍")
    # Refused for good after that, the first try may still have landed.
    for _ in range(ACTION_MAX_ATTEMPTS):
        store.complete_action(first["id"], ok=False, error="HTTP 400")
        store.pending_actions("someone@example.com")
    assert [f["id"] for f in store.failed_actions_since("")] == [first["id"]]
    assert "refused" in (store.queue_messenger_react("gmail:19c1", "19c2", "🎉") or {})


def test_gmail_react_takes_any_single_emoji_and_queues_it(store: Store) -> None:
    # S21: Gmail is not a fixed offered set -- any one emoji grapheme is accepted and queued for the
    # extension's sync send, even one no other source offers.
    thread = "gmail-thread-1"
    store.upsert_messages("someone@example.com", [_gmail_bubble("gm1", thread)])
    summary = store.queue_messenger_react(f"gmail:{thread}", "gm1", "🦄")
    assert summary is not None
    assert summary["action"] == "react"
    assert summary["state"] == "queued"
    _end_undo_window(store)
    pending = store.pending_actions("someone@example.com")
    assert len(pending) == 1 and pending[0]["action"] == "react"
    # A string that is not exactly one emoji is refused outright.
    assert store.queue_messenger_react(f"gmail:{thread}", "gm1", "nope") is None


def test_gmail_react_refuses_a_remove(store: Store) -> None:
    # S21: Gmail has no native remove/change of a sent reaction, so the store refuses one with a reason
    # the webserver turns into a 409 (a cancel inside Bento's undo window never reaches here).
    thread = "gmail-thread-2"
    store.upsert_messages("someone@example.com", [_gmail_bubble("gm1", thread)])
    refusal = store.queue_messenger_react(f"gmail:{thread}", "gm1", "👍", remove=True)
    assert refusal == {"refused": "Gmail can't remove a sent reaction"}


def test_delete_is_unsupported_on_a_non_messenger_thread(store: Store) -> None:
    _enable(store)
    store.upsert_messages(
        "team",
        [
            IngestMessage(
                source="slack",
                source_message_id="s1",
                source_thread_id="chan",
                from_name="x",
                subject="hi",
                ts=_PAST_TS,
            )
        ],
    )
    # "Delete chat" is a Messenger-only control; a Slack thread has no such thing.
    assert store.perform_action("delete", "slack:chan") is None


def test_spam_report_queues_only_for_an_e2ee_chat_and_leaves_the_inbox_locally(store: Store) -> None:
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", e2ee=True)])
    summary = store.perform_action("spam", f"messenger:{_CID}")
    assert summary is not None
    assert summary["state"] == "queued"
    pending = store.pending_actions(MESSENGER_ACCOUNT)
    assert [e["action"] for e in pending] == ["spam"]
    assert pending[0]["messenger_thread_id"] == _CID
    assert pending[0]["dry_run"] is True  # the outbound report rides dry-run until confirmed live
    # Locally the reported chat has left the inbox (reversible), like archive.
    assert store.list_threads(inbox_only=True) == []


def test_a_messenger_hold_names_the_messenger_tab_not_the_gmail_tab(store: Store) -> None:
    # The hold handler is shared by every mirror; a Messenger (not Gmail) tab-not-ready hold must say so
    # (a2795 live-QE #12). Queue a real Messenger action, then hold it and read the surfaced result.
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    queued = store.perform_action("archive", f"messenger:{_CID}")
    assert queued is not None
    action_id = store.pending_actions(MESSENGER_ACCOUNT)[0]["id"]
    held = store.hold_action_not_ready(action_id)
    assert held is not None and held["state"] == "queued"
    result = store._conn.execute("SELECT result FROM actions WHERE id = ?", (action_id,)).fetchone()["result"]
    assert "Messenger tab" in result
    assert "Gmail" not in result


def test_clean_cross_thread_contamination_drops_shared_rows_once(store: Store) -> None:
    # The fixture already ran the one-shot at init (and set user_version=1); reset the gate so the repair
    # runs on the rows we seed here.
    store._conn.execute("PRAGMA user_version = 0")
    store.upsert_messages(
        MESSENGER_ACCOUNT,
        [
            # The SAME (body, ts) under two different threads: the contamination residue.
            IngestMessage(
                source="messenger",
                source_message_id="MA",
                source_thread_id="100",
                body_text="see you at 8",
                ts=_PAST_TS,
            ),
            IngestMessage(
                source="messenger",
                source_message_id="MB",
                source_thread_id="200",
                body_text="see you at 8",
                ts=_PAST_TS,
            ),
            # A unique line in its own thread: must survive.
            IngestMessage(
                source="messenger", source_message_id="MC", source_thread_id="300", body_text="unique line", ts=_PAST_TS
            ),
        ],
    )
    assert store.clean_cross_thread_contamination() == 2
    rows = store._conn.execute("SELECT message_id FROM messages WHERE source='messenger'")
    assert {str(r["message_id"]) for r in rows} == {"messenger:MC"}
    # Gated: a second run is a no-op even though another identical pair could legitimately arrive later.
    assert store.clean_cross_thread_contamination() == 0
    assert int(store._conn.execute("PRAGMA user_version").fetchone()[0]) == 1


def test_bento_set_unread_is_sticky_until_the_mirror_confirms(store: Store) -> None:
    # #6: marking a Messenger chat unread in Bento must not revert to read on the next scrape (which still
    # sees Messenger's read state until the mirror lands). Sticky while the 'unread' action is queued/sent;
    # once it is confirmed done, the scrape governs again.
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])  # read by default
    mid = f"messenger:M{_CID}_m1"
    assert store.perform_action("unread", f"messenger:{_CID}")["state"] == "queued"  # local unread + mirror
    # A re-scrape reads the chat as READ (the mirror hasn't applied yet) -> the Bento-set unread sticks.
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    assert int(store._conn.execute("SELECT unread FROM messages WHERE message_id = ?", (mid,)).fetchone()[0]) == 1
    # Once the mirror action is confirmed done, a scrape that reads it as read governs again.
    store._conn.execute("UPDATE actions SET state = 'done' WHERE action = 'unread'")
    store._conn.commit()
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])
    assert int(store._conn.execute("SELECT unread FROM messages WHERE message_id = ?", (mid,)).fetchone()[0]) == 0


def test_clean_placeholder_sender_rows_drops_a_participant_bubbles_once(store: Store) -> None:
    # The fixture's init already ran the one-shot (user_version is at 2); reset to 1 (contamination done, this
    # repair's gate still open) so it runs on the rows we seed.
    store._conn.execute("PRAGMA user_version = 1")
    store.upsert_messages(
        MESSENGER_ACCOUNT,
        [
            IngestMessage(
                source="messenger",
                source_message_id="Msys",
                source_thread_id="100",
                from_name="a participant",
                body_text="Now messages are secured",
                ts=_PAST_TS,
            ),
            IngestMessage(
                source="messenger",
                source_message_id="Mreal",
                source_thread_id="100",
                from_name="Drew Palmer",
                body_text="see you then",
                ts=_PAST_TS,
            ),
        ],
    )
    assert store.clean_placeholder_sender_rows() == 1
    rows = store._conn.execute("SELECT message_id FROM messages WHERE source='messenger'")
    assert {str(r["message_id"]) for r in rows} == {"messenger:Mreal"}  # the real sender survives
    assert store.clean_placeholder_sender_rows() == 0  # gated: a second run is a no-op
    assert int(store._conn.execute("PRAGMA user_version").fetchone()[0]) == 2


def test_spam_report_is_refused_on_a_non_e2ee_messenger_thread(store: Store) -> None:
    # Spam is a general action (Gmail reports spam too), but on MESSENGER it is e2ee-only: a plain /t/ chat
    # is refused at the store, matching the web's grey-out. (Non-Messenger sources are gated in the UI, not
    # here -- the store applies the generic Spam-label behaviour for them.)
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1")])  # a plain /t/ Messenger chat, not e2ee
    assert store.perform_action("spam", f"messenger:{_CID}") is None


def test_message_requests_stay_out_of_the_inbox_and_counts_but_list_under_requests(store: Store) -> None:
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", cid="100")])
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("r1", cid="200", request="request", unread=True)])
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("s1", cid="300", request="spam", unread=True)])
    # All three are "in the inbox" by membership; the request/spam flag is the ONLY thing that should
    # keep the latter two out of the inbox view and the counts.
    store.set_inbox_truth(
        MESSENGER_ACCOUNT, "messenger", {"M100_m1", "M200_r1", "M300_s1"}, floor="2020-01-01T00:00:00"
    )
    inbox = store.list_threads(inbox_only=True)
    assert [r.thread_id for r in inbox] == ["messenger:100"]  # only the ordinary one
    # Unread counts ignore the request/spam threads even though both are unread.
    assert store.count_threads(CountScope(inbox_only=True)) == 1
    # M22 placement: "You may know" requests list under Requests; spam requests list under Spam (Prime).
    reqs = store.list_threads(source="messenger", view="requests")
    assert [r.thread_id for r in reqs] == ["messenger:200"]
    assert reqs[0].request == "request"
    spam = store.list_threads(source="messenger", view="spam")
    assert [r.thread_id for r in spam] == ["messenger:300"]
    assert spam[0].request == "spam"


def test_request_flag_is_sticky_across_a_flagless_rescrape(store: Store) -> None:
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("r1", cid="200", request="request")])
    # The open-thread scrape re-ingests the same message with no request field; the flag must persist.
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("r1", cid="200")])
    store.set_inbox_truth(MESSENGER_ACCOUNT, "messenger", {"M200_r1"}, floor="2020-01-01T00:00:00")
    reqs = store.list_threads(source="messenger", view="requests")
    assert [r.thread_id for r in reqs] == ["messenger:200"]
    assert store.list_threads(inbox_only=True) == []  # still kept out of the inbox despite membership


def test_e2ee_flag_surfaces_on_the_thread_row_and_is_sticky(store: Store) -> None:
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", cid="100", e2ee=True)])
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m2", cid="200")])  # a plain /t/ chat
    store.set_inbox_truth(MESSENGER_ACCOUNT, "messenger", {"M100_m1", "M200_m2"}, floor="2020-01-01T00:00:00")
    by_thread = {r.thread_id: r.e2ee for r in store.list_threads(inbox_only=True)}
    assert by_thread == {"messenger:100": True, "messenger:200": False}
    # A later flagless re-scrape (the open thread, a body backfill) must not un-encrypt the chat.
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1", cid="100")])
    still = {r.thread_id: r.e2ee for r in store.list_threads(inbox_only=True)}
    assert still["messenger:100"] is True


def test_a_delete_that_fails_after_newer_actions_is_still_reported_and_restored(store: Store, tmp_path: Path) -> None:
    # a2795 M24: the failure feed was read by action id. By the time a delete used up its tries, the page had
    # already read past its id to newer actions, so Scott was never told and the chat stayed out of his list.
    app = BentoApp(store, web_dir=tmp_path, extension_dir=tmp_path, version="9.9.9")

    def poll(cursor: str) -> dict[str, Any]:
        query = f"?since={quote(cursor)}" if cursor else ""
        return dict(json.loads(app.handle("GET", "/api/actions/failures" + query, None, b"").body))

    def in_inbox() -> bool:
        return tid in {t.thread_id for t in store.list_threads(inbox_only=True)}

    tid = f"messenger:{_CID}"
    _enable(store)
    store.upsert_messages(MESSENGER_ACCOUNT, [_bubble("m1"), _bubble("m2", cid="88")])
    store._conn.execute("UPDATE messages SET in_inbox = 1")
    store._conn.commit()
    seed = poll("")
    assert seed["failures"] == []
    deleted = store.perform_action("delete", tid, confirm_live=True)
    assert deleted is not None
    assert deleted["state"] == "queued"
    assert not in_inbox()
    store.perform_action("mute", "messenger:88")  # newer than the delete
    before = poll(seed["cursor"])
    assert before["failures"] == []
    for _ in range(3):
        store.pending_actions(MESSENGER_ACCOUNT)
        store.complete_action(deleted["id"], ok=False, error="the chat's menu did not open: delete")
    after = poll(before["cursor"])
    assert [(f["id"], f["action"]) for f in after["failures"]] == [(deleted["id"], "delete")]
    assert in_inbox()
    assert poll(after["cursor"])["failures"] == []  # told once
