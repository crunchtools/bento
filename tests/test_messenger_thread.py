# SPDX-License-Identifier: AGPL-3.0-or-later
"""Messenger thread rendering (a2795 full-enablement).

Two defects Scott saw on live group threads, fixed here:

* a conversation's list-summary row ("messenger:L…") double-rendered as a message card beside the real
  bubbles ("messenger:M…"), and even showed a reaction-preview ("X reacted to a message") as a message;
* the thread title read the chip-folded, comma-split, duplicated member list and the latest preview line
  ("Group DM: Kim, Dana, Lee, Kim … — Dana: <preview>"), and the group's own name leaked in as a
  participant.

A list row is now the conversation's summary only: when the thread has real bubbles it is dropped from
the cards and the metadata, so the title is the conversation/header name (carried on every bubble's
to-line) and the participants are the distinct senders, deduped, never the group name.
"""

from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime

import pytest

from bento.eml import IngestMessage
from bento.store import Store

_PAST_TS = 1_700_000_000.0


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    yield s
    s.close()


def _bubble(
    mid: str,
    *,
    cid: str,
    conv: str,
    from_name: str,
    own: bool = False,
    subject: str = "hi",
    ts: float = _PAST_TS,
) -> IngestMessage:
    """One open-thread bubble ("messenger:M…"): the conversation name rides the to-line both ways."""
    return IngestMessage(
        source="messenger",
        source_message_id=f"M{cid}_{mid}",
        source_thread_id=cid,
        from_name="me" if own else from_name,
        from_address="self" if own else "",
        to=conv,
        chip="Group DM",
        subject=subject,
        ts=ts,
    )


def _summary(cid: str, *, conv: str, subject: str, from_name: str, ts: float = _PAST_TS) -> IngestMessage:
    """The conversation's list-summary row ("messenger:L…") -- a preview, never a real message."""
    return IngestMessage(
        source="messenger",
        source_message_id=f"L{cid}",
        source_thread_id=cid,
        from_name=from_name,
        from_address="",
        to=conv,
        chip="Group DM",
        subject=subject,
        ts=ts,
    )


def test_named_group_titles_from_the_header_name_not_the_preview(store: Store) -> None:
    cid = "1001"
    store.upsert_messages(
        "",
        [
            _summary(cid, conv="planning talks", from_name="planning talks", subject="Tom: still on for lunch"),
            _bubble("m1", cid=cid, conv="planning talks", from_name="Tom", subject="still on for lunch"),
            _bubble("m2", cid=cid, conv="planning talks", from_name="Tom", own=True, subject="sounds good to me"),
        ],
    )
    detail = store.get_thread(f"messenger:{cid}")
    assert detail is not None
    # the title is the header name, not "Group DM: … — <preview>"
    assert detail.title == "planning talks"
    # participants are the distinct senders, never the group name itself
    assert detail.participants == ("Tom", "me")
    # the list-summary row is gone from the cards: only the two real bubbles remain
    assert len(detail.messages) == 2
    assert all(not m.message_id.startswith("messenger:L") for m in detail.messages)


def test_unnamed_group_titles_from_its_member_list_name_and_drops_reaction_preview(store: Store) -> None:
    cid = "1000000000000004"
    conv = "Dana, Lee, Kim"
    store.upsert_messages(
        "",
        [
            # a reaction-preview summary row that must NEVER become a message card
            _summary(cid, conv=conv, from_name=conv, subject="Dana reacted to a message"),
            _bubble("m1", cid=cid, conv=conv, from_name="Dana", subject="lunch at noon works"),
        ],
    )
    detail = store.get_thread(f"messenger:{cid}")
    assert detail is not None
    assert detail.title == conv  # the member-list name is the header name
    assert detail.participants == ("Dana",)  # deduped senders, no group name, no comma-split dupes
    assert len(detail.messages) == 1  # the reaction-preview summary is not a card
    assert detail.messages[0].message_id == f"messenger:M{cid}_m1"


def test_group_participants_fold_first_names_into_full_names_and_drop_blanks(store: Store) -> None:
    # A bubble names the sender by first name ("Casey"); the title names them in full
    # ("Casey Morgan"). The raw distinct set used to show both, plus an empty entry for a blank
    # sender -- "Casey, Casey Morgan", "Dana,, Dana, …". Fold and drop the blanks.
    cid = "3003"
    conv = "weekend crew"
    store.upsert_messages(
        "",
        [
            _summary(cid, conv=conv, from_name=conv, subject="Casey: lunch?"),
            _bubble("m1", cid=cid, conv=conv, from_name="Casey"),
            _bubble("m2", cid=cid, conv=conv, from_name="Casey Morgan"),
            _bubble("m3", cid=cid, conv=conv, from_name="Robin Hayes"),
            _bubble("m4", cid=cid, conv=conv, from_name="Robin"),
            _bubble("m5", cid=cid, conv=conv, from_name="   "),  # a blank sender -> no empty entry
        ],
    )
    detail = store.get_thread(f"messenger:{cid}")
    assert detail is not None
    assert detail.participants == ("Casey Morgan", "Robin Hayes")
    assert "" not in detail.participants


def test_dm_participants_keep_the_contact_even_when_only_the_first_name_shows(store: Store) -> None:
    # A DM's contact only ever appears first-name ("Jordan") in bubbles; the full name "Jordan Lake"
    # is only the title. Folding "Jordan" into that title would leave just "me" and lose the other
    # party, so a title-echo that is the SOLE other party is kept. The header still shows the title.
    cid = "4004"
    conv = "Jordan Lake"
    store.upsert_messages(
        "",
        [
            _summary(cid, conv=conv, from_name=conv, subject="Jordan: hey"),
            _bubble("m1", cid=cid, conv=conv, from_name="Jordan"),
            _bubble("m2", cid=cid, conv=conv, from_name="Jordan", own=True),
        ],
    )
    detail = store.get_thread(f"messenger:{cid}")
    assert detail is not None
    assert detail.title == conv
    assert detail.participants == ("Jordan", "me")


def test_inbox_list_row_participants_fold_and_drop_the_conversation_name(store: Store) -> None:
    # The inbox name column used the generic path, which showed the L-row's sender (the conversation
    # name) and the un-folded first names: "Tom, Max, planning, planning talks, me". Fold there too.
    cid = "5005"
    conv = "planning talks"
    store.upsert_messages(
        "",
        [
            _summary(cid, conv=conv, from_name=conv, subject="Tom: hi"),
            _bubble("m1", cid=cid, conv=conv, from_name="Tom"),
            _bubble("m2", cid=cid, conv=conv, from_name="Max"),
            _bubble("m3", cid=cid, conv=conv, from_name="planning"),  # folds into "planning talks"
            _bubble("m4", cid=cid, conv=conv, from_name="Tom", own=True),
        ],
    )
    row = store.list_threads()[0]
    assert row.participants == ("Tom", "Max", "me")  # no conversation name, no first-name echo


def test_summary_row_is_kept_as_the_card_when_the_thread_has_no_bubbles(store: Store) -> None:
    cid = "2002"
    store.upsert_messages(
        "",
        [
            _summary(cid, conv="Jordan Lake", from_name="Jordan Lake", subject="see you tomorrow"),
        ],
    )
    detail = store.get_thread(f"messenger:{cid}")
    assert detail is not None
    # never opened -> the summary row is all we have, so it IS the single card, titled by its name
    assert len(detail.messages) == 1
    assert detail.title == "Jordan Lake"


def test_thread_detail_carries_the_sticky_e2ee_flag_for_the_toolbar(store: Store) -> None:
    # The open-thread toolbar greys "Report spam" off a non-e2ee chat, so the detail payload (what the web's
    # currentThread is built from) must carry e2ee the way the list row does (a2795 live-QE #8). Any one
    # e2ee-flagged bubble marks the whole conversation e2ee.
    enc = IngestMessage(
        source="messenger",
        source_message_id="Menc_1",
        source_thread_id="900",
        from_name="Tom",
        to="Tom",
        chip="DM",
        subject="hi",
        e2ee=True,
        ts=_PAST_TS,
    )
    plain = IngestMessage(
        source="messenger",
        source_message_id="Mplain_1",
        source_thread_id="901",
        from_name="Tom",
        to="Tom",
        chip="DM",
        subject="hi",
        ts=_PAST_TS,
    )
    store.upsert_messages("", [enc, plain])
    enc_detail = store.get_thread("messenger:900")
    plain_detail = store.get_thread("messenger:901")
    assert enc_detail is not None and enc_detail.e2ee is True
    assert plain_detail is not None and plain_detail.e2ee is False


def test_thread_detail_unread_follows_a_read_mark(store: Store) -> None:
    # The open-thread toolbar offers Mark read or Mark unread from this when the thread is not in the loaded list.
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="messenger",
                source_message_id="Mu_1",
                source_thread_id="902",
                from_name="Tom",
                to="Tom",
                chip="DM",
                subject="hi",
                unread=True,
                ts=_PAST_TS,
            )
        ],
    )
    before = store.get_thread("messenger:902")
    store.perform_action("read", "messenger:902")
    after = store.get_thread("messenger:902")
    assert before is not None and before.unread is True
    assert after is not None and after.unread is False


def test_thread_detail_e2ee_comes_from_the_list_row_when_the_bubbles_predate_the_flag(store: Store) -> None:
    # The live-QE #8 recheck: an /e2ee/t/ chat whose real bubbles were harvested BEFORE the e2ee flag existed
    # (so they are e2ee=0) still has its encryption recorded on the list-summary row (messenger:L…, from the
    # /e2ee/t/ link). get_thread drops the L row from the cards when real bubbles exist, so e2ee must be read
    # over the WHOLE thread (incl L) -- else spam greys on an encrypted chat.
    cid = "950"
    store.upsert_messages(
        "",
        [
            IngestMessage(  # the list-summary row, carrying e2ee from the /e2ee/t/ link
                source="messenger",
                source_message_id=f"L{cid}",
                source_thread_id=cid,
                from_name="Tom",
                to="Tom",
                chip="DM",
                subject="hi",
                e2ee=True,
                ts=_PAST_TS,
            ),
            IngestMessage(  # a real bubble harvested before the flag existed -> e2ee=0
                source="messenger",
                source_message_id=f"M{cid}_1",
                source_thread_id=cid,
                from_name="Tom",
                to="Tom",
                chip="DM",
                subject="hi",
                body_text="hey",
                ts=_PAST_TS,
            ),
        ],
    )
    detail = store.get_thread(f"messenger:{cid}")
    assert detail is not None
    # The L summary row is dropped from the cards (a real bubble exists), but e2ee is still True for the chat.
    assert all(not m.message_id.startswith("messenger:L") for m in detail.messages)
    assert detail.e2ee is True


def test_thread_detail_carries_harvested_bubble_reactions(store: Store) -> None:
    # #18: a bubble's harvested reaction badge (stored as the reactions JSON) must surface on the thread
    # detail so the reader can render the pills.
    cid = "960"
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="messenger",
                source_message_id=f"M{cid}_1",
                source_thread_id=cid,
                from_name="Tom",
                to="Tom",
                chip="DM",
                subject="hi",
                body_text="hey",
                reactions='[{"emoji": "\U0001f44d", "count": 1}]',
                ts=_PAST_TS,
            ),
        ],
    )
    detail = store.get_thread(f"messenger:{cid}")
    assert detail is not None and len(detail.messages) == 1
    assert list(detail.messages[0].reactions) == [{"emoji": "\U0001f44d", "count": 1}]


def test_ingest_refuses_a_batch_whose_bubbles_belong_to_another_thread(store: Store) -> None:
    # Batch 12: a fast tab-navigation harvest can read chat A's bubbles while the URL already names chat B,
    # submitting A's bubbles under B's thread id. The server refuses the WHOLE batch for B -- its good and
    # contaminated rows arrive together -- because one of B's bubble ids already belongs to A. Zero rows land
    # in B, and A is untouched.
    a, b = "100", "200"
    store.upsert_messages("", [_bubble("x1", cid=a, conv="Alice", from_name="Alice")])
    contaminated = IngestMessage(  # A's bubble id, now stamped under B (the contamination)
        source="messenger",
        source_message_id=f"M{a}_x1",
        source_thread_id=b,
        from_name="Alice",
        to="Bob",
        chip="DM",
        subject="hi",
        ts=_PAST_TS,
    )
    good_b = _bubble("y1", cid=b, conv="Bob", from_name="Bob")  # a genuine B bubble in the same batch
    store.upsert_messages("", [contaminated, good_b])
    detail_b = store.get_thread(f"messenger:{b}")
    assert detail_b is None or len(detail_b.messages) == 0  # nothing landed under B
    detail_a = store.get_thread(f"messenger:{a}")
    assert detail_a is not None and len(detail_a.messages) == 1  # A untouched


def test_ingest_refuses_a_reprefixed_bubble_suffix_from_another_thread(store: Store) -> None:
    # Sev1 a2795 -- the real failure the batch-12 backstop missed. A bubble's SUFFIX (its data-message-id hash)
    # is thread-independent, so a contaminated harvest re-prefixes the SAME suffix under the wrong thread:
    # "M<self>_dup" is stored again as "M<group>_dup". Comparing whole message_ids never collides (194 rows got
    # through that way); comparing the suffix does. The real thread holds it first, so the re-prefixed copy and
    # its whole batch are refused, and the group stays clean.
    real, group = "1000000000000001", "1000000000000002"
    store.upsert_messages("", [_bubble("dup", cid=real, conv="Scott McCarty", from_name="me", own=True)])
    reprefixed = _bubble("dup", cid=group, conv="BOOK CLUB", from_name="me", own=True)  # same suffix, wrong thread
    good = _bubble("g1", cid=group, conv="BOOK CLUB", from_name="Tom")  # a genuine group bubble in the batch
    store.upsert_messages("", [reprefixed, good])
    detail_group = store.get_thread(f"messenger:{group}")
    assert detail_group is None or len(detail_group.messages) == 0  # whole batch refused; nothing under the group
    detail_real = store.get_thread(f"messenger:{real}")
    assert detail_real is not None and len(detail_real.messages) == 1  # the real thread untouched
    assert store.count_contaminated_suffixes() == 0  # no suffix left under two threads


def test_count_contaminated_suffixes_flags_a_suffix_under_two_threads(store: Store) -> None:
    # The Nagios monitor (a2795 Sev1): a bubble suffix stored under two threads is contamination. Clean after a
    # normal ingest; simulate the legacy state the backstop now prevents (write the duplicate row directly) and
    # confirm the count reflects it, so the > 0 alarm fires.
    store.upsert_messages("", [_bubble("dup", cid="100", conv="Alice", from_name="Alice")])
    assert store.count_contaminated_suffixes() == 0
    with store._lock:
        store._conn.execute(
            "INSERT INTO messages (message_id, thread_id, source, eml, received_at)"
            " VALUES ('messenger:M200_dup', 'messenger:200', 'messenger', '', '2020-01-01')"
        )
        store._conn.commit()
    assert store.count_contaminated_suffixes() == 1


def test_messenger_self_chat_marks_own_lines_as_addressed_to_me(store: Store) -> None:
    # Batch 12: a message Scott sends to himself must read "to me" so is_self_addressed (bento#84) lands it in
    # the inbox. The self-chat is detected by IDENTITY -- no other participant AND named like him -- so a
    # contact who merely shares his name is never caught.
    store.upsert_account("gmail", "scott@example.com", "Personal Gmail")
    store.upsert_messages(
        "scott@example.com",
        [
            IngestMessage(
                source="gmail",
                from_address="scott@example.com",
                from_name="Scott McCarty",
                subject="x",
                source_thread_id="G1",
            ),
        ],
    )
    assert store.self_identity()["name"] == "Scott McCarty"

    selfcid = "1000000000000001"  # his self-chat: every message is his own, named like him
    line = _bubble("s1", cid=selfcid, conv="Scott McCarty", from_name="me", own=True)
    store.upsert_messages("", [replace(line, source_message_id=f"L{selfcid}"), line])
    own = store._conn.execute(
        "SELECT to_line, in_inbox, unread FROM messages WHERE thread_id = ? AND from_address = 'self'",
        (f"messenger:{selfcid}",),
    ).fetchall()
    assert own and all(str(r["to_line"]) == "me" for r in own)
    # Batch 13: self-addressed at INSERT, so its list row lands in the inbox, unread. The bubble is that line's copy.
    assert sorted((int(r["in_inbox"]), int(r["unread"])) for r in own) == [(0, 0), (1, 1)]

    dmcid = "9999"  # a DM with a namesake contact: the contact has spoken, so it is NOT the self-chat
    store.upsert_messages(
        "",
        [
            _bubble("d1", cid=dmcid, conv="Scott McCarty", from_name="Scott McCarty", own=False),
            _bubble("d2", cid=dmcid, conv="Scott McCarty", from_name="me", own=True),
        ],
    )
    own_dm = store._conn.execute(
        "SELECT to_line, in_inbox FROM messages WHERE thread_id = ? AND from_address = 'self'",
        (f"messenger:{dmcid}",),
    ).fetchall()
    assert own_dm and all(str(r["to_line"]) != "me" for r in own_dm)  # never marked, never force-inboxed
    assert all(int(r["in_inbox"]) == 0 for r in own_dm)


def test_self_chat_archived_then_re_ingested_is_not_dragged_back_into_the_inbox(store: Store) -> None:
    # Batch 13 "once": a self-chat lands in the inbox when it first becomes self-addressed, but after Scott
    # archives it a re-ingest (recipient already "me") must NOT force it back in.
    store.upsert_account("gmail", "scott@example.com", "Personal Gmail")
    store.upsert_messages(
        "scott@example.com",
        [
            IngestMessage(
                source="gmail",
                from_address="scott@example.com",
                from_name="Scott McCarty",
                subject="x",
                source_thread_id="G1",
            )
        ],
    )
    cid = "1000000000000001"
    tid = f"messenger:{cid}"
    line = _bubble("s1", cid=cid, conv="Scott McCarty", from_name="me", own=True)
    row = replace(line, source_message_id=f"L{cid}")
    store.upsert_messages("", [row])
    assert int(store._conn.execute("SELECT in_inbox FROM messages WHERE thread_id = ?", (tid,)).fetchone()[0]) == 1
    store._conn.execute("UPDATE messages SET in_inbox = 0 WHERE thread_id = ?", (tid,))  # Scott archives it
    store._conn.commit()
    store.upsert_messages("", [row, line])  # re-harvest
    assert int(store._conn.execute("SELECT MAX(in_inbox) FROM messages WHERE thread_id = ?", (tid,)).fetchone()[0]) == 0


def _self_chat(store: Store) -> None:
    """Teach the store Scott's name, so a Messenger chat under it is his own."""
    store.upsert_account("gmail", "scott@example.com", "Personal Gmail")
    mail = IngestMessage(source="gmail", from_address="scott@example.com", from_name="Scott McCarty", subject="x")
    store.upsert_messages("scott@example.com", [mail])


def _self_note(kind: str, words: str, ts: float = _PAST_TS) -> IngestMessage:
    """A line of the self-chat: "L" is its one list row, "M..." a message collected from the open chat."""
    note = _bubble("x", cid="77", conv="Scott McCarty", from_name="me", own=True, subject=words, ts=ts)
    mid = "L77" if kind == "L" else f"M77_{kind}"
    return replace(note, source_message_id=mid, snippet=words, body_text=words)


def _self_state(store: Store) -> tuple[bool, bool]:
    """(in the inbox, unread) for the self-chat."""
    row = next(r for r in store.list_threads(source="messenger") if r.thread_id == "messenger:77")
    listed = {r.thread_id for r in store.list_threads(source="messenger", inbox_only=True)}
    return "messenger:77" in listed, row.unread


def test_a_new_self_note_seen_only_in_the_list_makes_the_self_chat_unread(store: Store) -> None:
    _self_chat(store)
    store.upsert_messages("", [_self_note("L", "first"), _self_note("M1", "first")])
    assert _self_state(store) == (True, True)
    store.perform_action("read", "messenger:77")
    store.perform_action("archive", "messenger:77")
    assert _self_state(store) == (False, False)
    store.upsert_messages("", [_self_note("L", "second", _PAST_TS + 60)])  # sent from his phone
    assert _self_state(store) == (True, True)


def test_an_old_self_note_collected_for_the_first_time_changes_nothing(store: Store) -> None:
    _self_chat(store)
    store.upsert_messages("", [_self_note("L", "latest"), _self_note("M2", "latest")])
    store.perform_action("read", "messenger:77")
    store.upsert_messages("", [_self_note("M1", "old", _PAST_TS - 9e6)])
    assert _self_state(store) == (True, False)
    store.perform_action("archive", "messenger:77")
    store.upsert_messages("", [_self_note("M0", "older", _PAST_TS - 9e7)])
    assert _self_state(store) == (False, False)


def test_a_self_note_marked_read_stays_read_until_the_next_one(store: Store) -> None:
    _self_chat(store)
    store.upsert_messages("", [_self_note("L", "note")])
    store.perform_action("read", "messenger:77")
    # The message itself is collected, then both again; the list's rough time moves on under the same text.
    store.upsert_messages("", [_self_note("M1", "note")])
    store.upsert_messages("", [_self_note("L", "note", _PAST_TS + 3600), _self_note("M1", "note")])
    assert _self_state(store) == (True, False)
    store.upsert_messages("", [_self_note("M2", "next", _PAST_TS + 7200), _self_note("L", "next", _PAST_TS + 7200)])
    assert _self_state(store) == (True, True)


def _msgr_bubble(cid: str, sid: str, body: str, ts: float = _PAST_TS) -> IngestMessage:
    return IngestMessage(
        source="messenger",
        source_message_id=sid,
        source_thread_id=cid,
        from_name="me",
        from_address="self",
        to="Bob",
        chip="DM",
        subject="hi",
        body_text=body,
        ts=ts,
    )


def test_a_just_sent_bubble_pending_twin_is_collapsed(store: Store) -> None:
    # Batch 13/14: a pending render (no data-message-id -> a fallback "_~" id) and the real sent bubble hash to
    # different ids, storing the one message twice (same sender + body + ts). The real bubble collapses the
    # pending twin so the message shows once.
    cid = "555"
    tid = f"messenger:{cid}"
    store.upsert_messages("", [_msgr_bubble(cid, f"M{cid}_~pend", "hello there")])  # pending: fallback id
    store.upsert_messages("", [_msgr_bubble(cid, f"M{cid}_real", "hello there")])  # real: data-message-id
    rows = store._conn.execute(
        "SELECT message_id FROM messages WHERE thread_id = ? AND message_id LIKE 'messenger:M%'", (tid,)
    ).fetchall()
    assert [str(r["message_id"]) for r in rows] == [f"messenger:M{cid}_real"]  # only the real bubble survives


def test_two_genuine_identical_messages_in_one_minute_both_survive(store: Store) -> None:
    # Batch 14: Messenger ts is minute-resolution, so two real "ok"s a minute apart share body + ts. Both carry
    # real data-message-ids (no "_~"), so neither is a pending twin -- both must survive, never merged to one.
    cid = "556"
    tid = f"messenger:{cid}"
    store.upsert_messages("", [_msgr_bubble(cid, f"M{cid}_realA", "ok")])
    store.upsert_messages("", [_msgr_bubble(cid, f"M{cid}_realB", "ok")])  # same body + ts, a second real send
    rows = store._conn.execute(
        "SELECT message_id FROM messages WHERE thread_id = ? AND message_id LIKE 'messenger:M%' ORDER BY message_id",
        (tid,),
    ).fetchall()
    assert [str(r["message_id"]) for r in rows] == [f"messenger:M{cid}_realA", f"messenger:M{cid}_realB"]


def test_backstop_collapses_a_pending_twin_whose_ts_drifted_a_minute(store: Store) -> None:
    # Batch 15: the pending render can stamp the previous minute, so its ts differs from the settled bubble's.
    # The backstop still collapses the pending ("_~") twin when the two were first seen within ~5s and their ts
    # are within a minute -- keeping the real bubble.
    cid = "557"
    tid = f"messenger:{cid}"
    store.upsert_messages("", [_msgr_bubble(cid, f"M{cid}_~pend", "later today", ts=_PAST_TS)])  # pending, 18:20
    store.upsert_messages("", [_msgr_bubble(cid, f"M{cid}_real", "later today", ts=_PAST_TS + 60)])  # real, 18:21
    rows = store._conn.execute(
        "SELECT message_id FROM messages WHERE thread_id = ? AND message_id LIKE 'messenger:M%'", (tid,)
    ).fetchall()
    assert [str(r["message_id"]) for r in rows] == [f"messenger:M{cid}_real"]  # only the real bubble survives


def test_a_full_bubble_harvest_clears_a_reaction_that_was_removed(store: Store) -> None:
    # Batch 11 item 2: once a reaction is removed on Messenger, the open-thread harvest re-reads the bubble
    # with no badge (reactions_read=True, reactions="") and that authoritatively clears the stored pill -- it
    # no longer sticks and reappears on reload. A thinner scrape (reactions_read unset) still preserves it.
    cid = "961"

    def bubble(reactions: str, reactions_read: bool) -> IngestMessage:
        return IngestMessage(
            source="messenger",
            source_message_id=f"M{cid}_1",
            source_thread_id=cid,
            from_name="Tom",
            to="Tom",
            chip="DM",
            subject="hi",
            body_text="hey",
            reactions=reactions,
            reactions_read=reactions_read,
            ts=_PAST_TS,
        )

    store.upsert_messages("", [bubble('[{"emoji": "\U0001f44d", "count": 1}]', reactions_read=True)])
    # A flagless re-scrape with no reactions preserves the stored pill (it never looked).
    store.upsert_messages("", [bubble("", reactions_read=False)])
    detail = store.get_thread(f"messenger:{cid}")
    assert detail is not None and list(detail.messages[0].reactions) == [{"emoji": "\U0001f44d", "count": 1}]
    # A full bubble read with no reactions clears it.
    store.upsert_messages("", [bubble("", reactions_read=True)])
    detail = store.get_thread(f"messenger:{cid}")
    assert detail is not None and list(detail.messages[0].reactions) == []


def test_thread_detail_carries_the_reply_to_quote(store: Store) -> None:
    # #19: a bubble that replies to another carries the quoted text, surfaced on the detail for the reader's
    # small quote above the reply; a flagless re-scrape (body backfill) must not wipe it (sticky).
    cid = "970"
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="messenger",
                source_message_id=f"M{cid}_1",
                source_thread_id=cid,
                from_name="me",
                from_address="self",
                to="Tom",
                chip="DM",
                subject="hi",
                body_text="haha agreed",
                reply_to="the original boomer take",
                ts=_PAST_TS,
            ),
        ],
    )
    # A later flagless re-ingest of the same bubble (no reply_to) must not lose the quote.
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="messenger",
                source_message_id=f"M{cid}_1",
                source_thread_id=cid,
                from_name="me",
                from_address="self",
                to="Tom",
                chip="DM",
                subject="hi",
                body_text="haha agreed",
                ts=_PAST_TS,
            ),
        ],
    )
    detail = store.get_thread(f"messenger:{cid}")
    assert detail is not None and len(detail.messages) == 1
    assert detail.messages[0].reply_to == "the original boomer take"


# ---- a2795 rules 1 & 2: a self-sent reply / a read in Messenger must not leave a thread lit unread ----
#
# The thread rollup is MAX(unread) over a conversation's messages, so an older incoming bubble keeps the
# whole thread bold even after Scott replies (rule 1) or reads it in Messenger (rule 2). Store reconciles
# each touched Messenger thread's read state once per batch; these pin both rules.


def _incoming(cid: str, sid: str, *, who: str, subject: str, ts: float, unread: bool) -> IngestMessage:
    """An incoming Messenger bubble -- carries its sender as from_address (a2795), never 'self'."""
    return IngestMessage(
        source="messenger",
        source_message_id=f"M{cid}_{sid}",
        source_thread_id=cid,
        from_name=who,
        from_address=who,
        to=who,
        chip="DM",
        subject=subject,
        body_text=subject,
        ts=ts,
        unread=unread,
    )


def _own_reply(cid: str, sid: str, *, to: str, subject: str, ts: float) -> IngestMessage:
    """Scott's own reply bubble to a contact -- 'self', recipient the contact (never 'me', so not a note)."""
    return IngestMessage(
        source="messenger",
        source_message_id=f"M{cid}_{sid}",
        source_thread_id=cid,
        from_name="me",
        from_address="self",
        to=to,
        chip="DM",
        subject=subject,
        body_text=subject,
        ts=ts,
    )


def _list_row(cid: str, *, who: str, subject: str, ts: float, unread: bool) -> IngestMessage:
    """The conversation's list-summary row ('messenger:L…'), carrying the list's unread/bold state."""
    return IngestMessage(
        source="messenger",
        source_message_id=f"L{cid}",
        source_thread_id=cid,
        from_name=who,
        from_address="",
        to=who,
        chip="DM",
        subject=subject,
        body_text=subject,
        ts=ts,
        unread=unread,
    )


def _thread_unread(store: Store, cid: str) -> bool:
    rows = {r.thread_id: r for r in store.list_threads(source="messenger")}
    return rows[f"messenger:{cid}"].unread


def test_a_self_reply_clears_a_thread_an_incoming_message_left_unread(store: Store) -> None:
    cid = "1000000000000006"  # an ordinary one-to-one chat
    store.upsert_messages(
        "",
        [
            _list_row(cid, who="Drew Palmer", subject="you around?", ts=_PAST_TS, unread=True),
            _incoming(cid, "1", who="Drew Palmer", subject="you around?", ts=_PAST_TS, unread=True),
        ],
    )
    assert _thread_unread(store, cid) is True  # an incoming message lit it
    # Scott replies in Messenger: his own bubble lands newest. Rule 1: the thread is read for him now.
    store.upsert_messages("", [_own_reply(cid, "2", to="Drew Palmer", subject="yep", ts=_PAST_TS + 60)])
    assert _thread_unread(store, cid) is False


def test_reading_in_messenger_clears_an_older_unread_bubble_on_the_next_list_pass(store: Store) -> None:
    cid = "778"
    store.upsert_messages(
        "",
        [
            _list_row(cid, who="Alice", subject="ping", ts=_PAST_TS, unread=True),
            _incoming(cid, "1", who="Alice", subject="ping", ts=_PAST_TS, unread=True),
        ],
    )
    assert _thread_unread(store, cid) is True
    # Scott reads it in Messenger; the next list pass shows the row un-bold. Rule 2: clear the whole thread,
    # not just the list row -- the older bubble must not keep the MAX rollup lit.
    store.upsert_messages("", [_list_row(cid, who="Alice", subject="ping", ts=_PAST_TS, unread=False)])
    assert _thread_unread(store, cid) is False


def test_a_genuinely_unread_incoming_thread_stays_lit(store: Store) -> None:
    cid = "555"
    store.upsert_messages(
        "",
        [
            _list_row(cid, who="Bob", subject="hi", ts=_PAST_TS, unread=True),
            _incoming(cid, "1", who="Bob", subject="hi", ts=_PAST_TS, unread=True),
        ],
    )
    # Nothing says read -- newest line is Bob's, the list row is bold -- so the reconcile must leave it lit.
    assert _thread_unread(store, cid) is True


def test_a_newer_incoming_after_a_self_reply_keeps_the_thread_lit(store: Store) -> None:
    cid = "556"
    store.upsert_messages(
        "",
        [
            _list_row(cid, who="Bob", subject="later?", ts=_PAST_TS + 120, unread=True),
            _incoming(cid, "1", who="Bob", subject="hi", ts=_PAST_TS, unread=False),
            _own_reply(cid, "2", to="Bob", subject="yep", ts=_PAST_TS + 60),
            _incoming(cid, "3", who="Bob", subject="later?", ts=_PAST_TS + 120, unread=True),
        ],
    )
    # The newest line is Bob's, not Scott's, and the list row is bold -> rule 1 does not apply; stays lit.
    assert _thread_unread(store, cid) is True


def _row_line(words: str, *, own: bool, unread: bool, ts: float = _PAST_TS) -> IngestMessage:
    """Bob's list row as the extension sends it: "You: ..." is Scott's line, anything else has no sender."""
    row = _list_row("558", who="Bob", subject=words, ts=ts, unread=unread)
    return replace(row, snippet=words, from_address="self" if own else "", from_name="me" if own else "Bob")


def test_a_chat_marked_unread_stays_unread_when_the_last_line_is_his(store: Store) -> None:
    cid = "558"
    reply = _own_reply(cid, "1", to="Bob", subject="yep", ts=_PAST_TS)
    store.upsert_messages("", [_row_line("yep", own=True, unread=False), reply])
    store.update_settings({"messenger_mirror": {"enabled": True, "dry_run": False}})
    marked = store.perform_action("unread", f"messenger:{cid}")
    assert marked is not None
    store.complete_action(marked["id"], ok=True)
    # Messenger now labels the row unread. Neither that read, nor his reply collected again, undoes the mark.
    now = datetime.now(UTC).isoformat
    store.upsert_messages("", [_row_line("yep", own=True, unread=True), reply], observed_at=now())
    store.upsert_messages("", [reply], observed_at=now())
    assert _thread_unread(store, cid) is True
    store.upsert_messages("", [_row_line("yep", own=True, unread=False)], observed_at=now())  # read in Messenger
    assert _thread_unread(store, cid) is False


def test_a_new_line_of_his_is_never_unread_however_the_list_draws_it(store: Store) -> None:
    store.upsert_messages("", [_row_line("you around?", own=False, unread=True)])
    assert _thread_unread(store, "558") is True
    store.upsert_messages("", [_row_line("yep", own=True, unread=True, ts=_PAST_TS + 60)])
    assert _thread_unread(store, "558") is False


def test_an_answer_to_his_last_line_shows_unread_from_the_list_alone(store: Store) -> None:
    reply = _own_reply("558", "1", to="Bob", subject="yep", ts=_PAST_TS)
    store.upsert_messages("", [_row_line("yep", own=True, unread=False), reply])
    store.upsert_messages("", [_row_line("new question", own=False, unread=True, ts=_PAST_TS + 60)])
    assert _thread_unread(store, "558") is True


def test_a_queued_unread_mirror_is_not_reverted_by_the_read_reconcile(store: Store) -> None:
    cid = "557"
    store.upsert_messages(
        "",
        [
            _list_row(cid, who="Cara", subject="note", ts=_PAST_TS, unread=False),
            _incoming(cid, "1", who="Cara", subject="note", ts=_PAST_TS, unread=False),
        ],
    )
    # Scott marks it unread in Bento with the Messenger mirror on: a 'unread' action is queued and the row
    # is sticky-unread until Messenger applies it. A read-looking scrape in the meantime must not revert it.
    store.update_settings({"messenger_mirror": {"enabled": True, "dry_run": True}})
    store.perform_action("unread", f"messenger:{cid}")
    assert _thread_unread(store, cid) is True
    store.upsert_messages("", [_list_row(cid, who="Cara", subject="note", ts=_PAST_TS, unread=False)])
    assert _thread_unread(store, cid) is True  # the queued mirror holds; reconcile stands down


def test_a_local_read_is_not_reverted_by_the_next_list_scrape(store: Store) -> None:
    # a2859: opening a Messenger chat in Bento marks it read. With the mirror off (the default) that read stays
    # Bento-local -- Messenger is never told, so no "Seen" -- and its list row keeps scraping unread. A re-scrape
    # of that still-unread row must NOT re-light the thread, or an opened chat flips back to bold the instant you
    # navigate away. Symmetric to the queued-unread guard above. (messenger_mirror is on by default since
    # a2870, so disable it here to exercise the Bento-local read path.)
    store.update_settings({"messenger_mirror": {"enabled": False, "dry_run": True}})
    cid = "559"
    store.upsert_messages(
        "",
        [
            _list_row(cid, who="Dana", subject="you about?", ts=_PAST_TS, unread=True),
            _incoming(cid, "1", who="Dana", subject="you about?", ts=_PAST_TS, unread=True),
        ],
    )
    assert _thread_unread(store, cid) is True  # an incoming message lit it
    read = store.perform_action("read", f"messenger:{cid}")
    assert read is not None and read["state"] == "local"  # mirror off: Bento-local, nothing driven to Messenger
    assert _thread_unread(store, cid) is False
    # Messenger still shows the row unread (it never heard of the read); the next list pass must leave it read.
    store.upsert_messages(
        "",
        [
            _list_row(cid, who="Dana", subject="you about?", ts=_PAST_TS, unread=True),
            _incoming(cid, "1", who="Dana", subject="you about?", ts=_PAST_TS, unread=True),
        ],
    )
    assert _thread_unread(store, cid) is False  # the local read holds; the stale list row no longer re-lights it


def test_a_genuinely_new_line_still_lights_a_locally_read_chat(store: Store) -> None:
    # The local-read guard must not deafen a chat to new mail: a brand-new incoming bubble after the read still
    # lights it (only a bare re-scrape of the already-seen state is held). A new line carries a new list preview,
    # so the list row's snippet differs from the one the read covered and the guard rightly stands aside.
    cid = "560"
    first_row = replace(_list_row(cid, who="Erin", subject="hi", ts=_PAST_TS, unread=True), snippet="hi")
    store.upsert_messages("", [first_row, _incoming(cid, "1", who="Erin", subject="hi", ts=_PAST_TS, unread=True)])
    store.perform_action("read", f"messenger:{cid}")
    assert _thread_unread(store, cid) is False
    next_row = replace(
        _list_row(cid, who="Erin", subject="still there?", ts=_PAST_TS + 60, unread=True), snippet="still there?"
    )
    store.upsert_messages(
        "", [next_row, _incoming(cid, "2", who="Erin", subject="still there?", ts=_PAST_TS + 60, unread=True)]
    )
    assert _thread_unread(store, cid) is True  # a new line after the read re-lights it


def test_the_copy_stored_while_a_message_was_sending_is_dropped_once_it_settles(store: Store) -> None:
    """a2795 M19: Messenger renames an encrypted bubble as it settles, which stored one message twice."""
    store.upsert_messages("", [_msgr_bubble("42", "M42_bare", "on my way")])
    settled = replace(_msgr_bubble("42", "M42_real", "on my way"), supersedes="M42_bare")
    store.upsert_messages("", [settled])
    detail = store.get_thread("messenger:42")
    assert [m.message_id for m in detail.messages] == ["messenger:M42_real"]


@pytest.mark.parametrize(
    "stray",
    [
        _msgr_bubble("42", "M42_bare", "different words"),
        _msgr_bubble("43", "M42_bare", "on my way"),
        replace(_msgr_bubble("42", "M42_bare", "on my way"), from_name="Sam", from_address="Sam"),
    ],
    ids=["other-text", "other-thread", "not-his"],
)
def test_a_supersedes_hint_never_removes_any_other_message(store: Store, stray: IngestMessage) -> None:
    store.upsert_messages("", [stray])
    store.upsert_messages("", [replace(_msgr_bubble("42", "M42_real", "on my way"), supersedes="M42_bare")])
    kept = store.get_thread(f"messenger:{stray.source_thread_id}")
    assert "messenger:M42_bare" in [m.message_id for m in kept.messages]


def test_media_is_kept_cleaned_and_survives_a_thinner_scrape(store: Store) -> None:
    raw = {
        "source": "messenger",
        "source_message_id": "M42_v",
        "source_thread_id": "42",
        "from_name": "Sam",
        "from_address": "Sam",
        "body_text": "One rich content attachment attached",
        "ts": _PAST_TS,
        "media": [
            {"kind": "link", "url": "https://example.com/a", "title": "A page"},
            {"kind": "link", "url": "javascript:alert(1)", "title": "bad"},
            {"kind": "exe", "url": "https://example.com/b"},
            "junk",
        ],
    }
    store.upsert_messages("", [IngestMessage.from_json(raw)])
    store.upsert_messages("", [IngestMessage.from_json({**raw, "media": None})])
    assert store.get_thread("messenger:42").messages[0].media == (
        {"kind": "link", "url": "https://example.com/a", "title": "A page"},
        {"kind": "link", "url": "", "title": "bad"},
    )


def test_a_share_read_before_its_card_drew_never_loses_the_stored_link(store: Store) -> None:
    line = "One rich content attachment attached"
    early = replace(_msgr_bubble("42", "M42_s", line), media=({"kind": "link", "url": "", "title": ""},))
    link = {"kind": "link", "url": "https://example.com/a", "title": "A page"}
    for media, stored in ((early.media, early.media), ((link,), (link,)), (early.media, (link,))):
        store.upsert_messages("", [replace(early, media=media)])
        assert store.get_thread("messenger:42").messages[0].media == stored
