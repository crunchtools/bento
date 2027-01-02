# SPDX-License-Identifier: AGPL-3.0-or-later
"""The SQLite store: grouping, idempotency, ordering, FTS."""

from __future__ import annotations

import json
import sqlite3
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from email.message import EmailMessage
from pathlib import Path
from typing import Any

import pytest

from bento.eml import IngestMessage, list_attachments
from bento.store import DEFAULT_SETTINGS, CountScope, Press, SourceLabel, Store, ThreadRow, derive_message_id
from bento.store._rows import adds_attachment


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    yield s
    s.close()


def _msg(
    subject: str = "Hi",
    from_address: str = "a@example.com",
    snippet: str = "",
    date: str = "",
    source_thread_id: str | None = None,
) -> IngestMessage:
    return IngestMessage(
        subject=subject,
        from_address=from_address,
        snippet=snippet,
        date=date,
        source_thread_id=source_thread_id,
    )


def test_upsert_counts_and_threads(store: Store) -> None:
    stored, threads, new_count = store.upsert_messages(
        "you@example.com",
        [
            _msg(subject="Lunch?", source_thread_id="T1"),
            _msg(subject="Re: Lunch?", source_thread_id="T1"),
            _msg(subject="Invoice", from_address="b@example.com"),
        ],
    )
    assert stored == 3
    assert len(threads) == 2
    assert new_count == 3  # all three rows are brand new
    assert store.count_messages() == 3


def test_messages_without_thread_id_are_their_own_thread(store: Store) -> None:
    store.upsert_messages(
        "",
        [_msg(subject="A", snippet="one"), _msg(subject="B", snippet="two")],
    )
    assert len(store.list_threads()) == 2


def test_reingest_is_idempotent(store: Store) -> None:
    payload = [_msg(subject="Same", snippet="x", date="Dec 24")]
    store.upsert_messages("", payload)
    store.upsert_messages("", payload)
    assert store.count_messages() == 1


def test_list_threads_shows_latest_message_and_count(store: Store) -> None:
    store.upsert_messages(
        "you@example.com",
        [
            _msg(subject="Lunch?", source_thread_id="T1"),
            _msg(subject="Re: Lunch?", source_thread_id="T1"),
        ],
    )
    rows = store.list_threads()
    assert len(rows) == 1
    assert rows[0].message_count == 2
    assert rows[0].subject == "Re: Lunch?"  # latest wins for the display row


def test_get_thread_returns_messages_oldest_first(store: Store) -> None:
    store.upsert_messages(
        "",
        [
            _msg(subject="first", snippet="1", source_thread_id="T1"),
            _msg(subject="second", snippet="2", source_thread_id="T1"),
        ],
    )
    tid = store.list_threads()[0].thread_id
    detail = store.get_thread(tid)
    assert detail is not None
    assert [m.subject for m in detail.messages] == ["first", "second"]
    assert detail.summary is None  # no summariser yet
    assert detail.messages[0].eml.startswith("From:")


def test_get_thread_unknown_is_none(store: Store) -> None:
    assert store.get_thread("nope") is None


def _seed_long_thread(store: Store, n: int = 5) -> str:
    """Ingest ``n`` messages into one thread, oldest-first (m0 is the root), and return its id."""
    store.upsert_messages(
        "",
        [_msg(subject=f"m{i}", snippet=str(i), source_thread_id="T1") for i in range(n)],
    )
    return store.list_threads()[0].thread_id


def test_get_thread_unpaged_loads_all_with_no_cursor(store: Store) -> None:
    tid = _seed_long_thread(store, 5)
    detail = store.get_thread(tid)
    assert detail is not None
    assert [m.subject for m in detail.messages] == ["m0", "m1", "m2", "m3", "m4"]
    assert detail.message_count == 5
    assert detail.older_cursor == ""  # a whole thread reaches its start


def test_get_thread_limit_returns_newest_page_and_cursor(store: Store) -> None:
    tid = _seed_long_thread(store, 5)
    detail = store.get_thread(tid, limit=2)
    assert detail is not None
    # The newest two messages, still oldest-first within the page.
    assert [m.subject for m in detail.messages] == ["m3", "m4"]
    assert detail.message_count == 5  # the full count, not the page length
    assert detail.older_cursor  # older messages remain


def test_get_thread_before_cursor_pages_older(store: Store) -> None:
    tid = _seed_long_thread(store, 5)
    first = store.get_thread(tid, limit=2)
    assert first is not None
    second = store.get_thread(tid, limit=2, before=first.older_cursor)
    assert second is not None
    assert [m.subject for m in second.messages] == ["m1", "m2"]
    assert second.message_count == 5
    assert second.older_cursor  # one older message (m0) still remains
    last = store.get_thread(tid, limit=2, before=second.older_cursor)
    assert last is not None
    assert [m.subject for m in last.messages] == ["m0"]
    assert last.older_cursor == ""  # the start of the thread


def test_get_thread_limit_at_or_above_count_has_no_cursor(store: Store) -> None:
    tid = _seed_long_thread(store, 3)
    detail = store.get_thread(tid, limit=3)
    assert detail is not None
    assert [m.subject for m in detail.messages] == ["m0", "m1", "m2"]
    assert detail.older_cursor == ""


def test_get_thread_bad_cursor_falls_back_to_newest_page(store: Store) -> None:
    tid = _seed_long_thread(store, 5)
    detail = store.get_thread(tid, limit=2, before="not-a-cursor")
    assert detail is not None
    assert [m.subject for m in detail.messages] == ["m3", "m4"]  # treated as no cursor


def test_list_threads_limit_is_clamped(store: Store) -> None:
    store.upsert_messages("", [_msg(subject=f"m{i}", snippet=str(i)) for i in range(5)])
    assert len(store.list_threads(limit=0)) == 1  # clamped up to at least 1
    assert len(store.list_threads(limit=10_000)) == 5  # clamp does not inflate results


def test_fts_is_available_in_this_build(store: Store) -> None:
    # The bundled CPython SQLite ships FTS5; assert we actually indexed, so a build
    # that silently lost FTS5 is caught rather than degrading unnoticed.
    assert store.has_fts is True


def test_sources_do_not_collide_and_are_stored(store: Store) -> None:
    store.upsert_messages(
        "",
        [
            IngestMessage(
                subject="Lunch?",
                from_address="a@example.com",
                source="gmail",
                source_thread_id="X1",
            ),
            IngestMessage(subject="#general", from_name="Dana", source="slack", source_thread_id="X1"),
        ],
    )
    rows = {r.source: r for r in store.list_threads()}
    assert set(rows) == {"gmail", "slack"}  # same thread id, different source -> two threads
    assert rows["gmail"].thread_id == "gmail:X1"
    assert rows["slack"].thread_id == "slack:X1"


_RAW_EML = (
    "From: Alice Example <alice@example.com>\r\n"
    "To: you@example.com\r\n"
    "Subject: The Real Subject\r\n"
    "Date: Wed, 24 Dec 2025 10:00:00 +0000\r\n"
    'Content-Type: text/plain; charset="utf-8"\r\n'
    "\r\n"
    "The real body from the full source.\r\n"
)


def test_full_eml_is_stored_verbatim_and_parsed(store: Store) -> None:
    # Scraped fields left empty; everything must come from the full .eml source.
    store.upsert_messages(
        "",
        [IngestMessage(source="gmail", source_message_id="g1", eml=_RAW_EML)],
    )
    detail = store.get_thread("gmail:g1")
    assert detail is not None
    message = detail.messages[0]
    assert message.eml == _RAW_EML  # stored verbatim, not recomposed
    assert "The real body from the full source." in message.body_text
    assert message.from_address == "alice@example.com"  # header projection backfilled
    assert detail.subject == "The Real Subject"


def test_scraped_fields_win_over_eml_backfill(store: Store) -> None:
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="gmail",
                source_message_id="g2",
                subject="Scraped Subject",
                eml=_RAW_EML,
            )
        ],
    )
    detail = store.get_thread("gmail:g2")
    assert detail is not None
    assert detail.subject == "Scraped Subject"  # present scraped field is not overwritten


def test_absent_eml_still_composes(store: Store) -> None:
    store.upsert_messages("", [_msg(subject="Composed")])
    detail = store.get_thread(store.list_threads()[0].thread_id)
    assert detail is not None
    assert detail.messages[0].eml.startswith("From:")  # composed from fields


def test_reingest_same_source_message_id_is_one_row(store: Store) -> None:
    store.upsert_messages(
        "",
        [IngestMessage(source="gmail", source_message_id="g9", subject="First", snippet="a")],
    )
    store.upsert_messages(
        "",
        [IngestMessage(source="gmail", source_message_id="g9", subject="Updated", snippet="b")],
    )
    assert store.count_messages() == 1  # same id updates in place, not a second row
    rows = store.list_threads()
    assert len(rows) == 1  # and the inbox shows it once
    assert rows[0].subject == "Updated"


def test_thin_rescrape_does_not_wipe_stored_content(store: Store) -> None:
    # First ingest carries the full source; a later re-scrape of the same message
    # comes back empty (e.g. the "show original" fetch failed). The richer content
    # must survive rather than be clobbered by the empty values.
    store.upsert_messages(
        "",
        [IngestMessage(source="gmail", source_message_id="g1", eml=_RAW_EML)],
    )
    store.upsert_messages(
        "",
        [IngestMessage(source="gmail", source_message_id="g1", eml="")],
    )
    detail = store.get_thread("gmail:g1")
    assert detail is not None
    message = detail.messages[0]
    assert message.eml == _RAW_EML  # the full source is preserved
    assert "The real body from the full source." in message.body_text
    assert detail.subject == "The Real Subject"


def test_slack_row_reingest_takes_new_to_and_name(store: Store) -> None:
    # A slack row carries a COMPOSED eml (no real source). Re-ingesting it with a new sender name and
    # a new "to" line must apply: the old source-wins rule treated the composed eml as real source and
    # pinned identity, so a slack update (the API backfill) could never change the sender or fill the
    # to-line -- every slack row stayed at from_name='...'/to_line=''.
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="slack",
                source_message_id="s1",
                source_thread_id="C1",
                from_name="lsample",
                from_name_sourced=True,
            )
        ],
    )
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="slack",
                source_message_id="s1",
                source_thread_id="C1",
                from_name="Lee Sample",
                from_name_sourced=True,
                to="Max Placeholder, me",
            )
        ],
    )
    detail = store.get_thread("slack:C1")
    assert detail is not None
    assert detail.messages[0].from_name == "Lee Sample"
    assert detail.messages[0].to == "Max Placeholder, me"


def test_slack_scrape_never_overwrites_api_resolved_name(store: Store) -> None:
    # The API backfill resolves the real name (from_name_sourced) and fills the to-line; a later DOM
    # scrape carries a rendered name and no to-line. It must not flip the sender back to a handle or
    # blank who else is in the conversation -- the authoritative name wins, the to-line is preserved.
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="slack",
                source_message_id="s1",
                source_thread_id="C1",
                from_name="Lee Sample",
                from_name_sourced=True,
                to="Max Placeholder, me",
            )
        ],
    )
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="slack",
                source_message_id="s1",
                source_thread_id="C1",
                from_name="lsample",  # a DOM scrape: not sourced, no to-line
            )
        ],
    )
    detail = store.get_thread("slack:C1")
    assert detail is not None
    assert detail.messages[0].from_name == "Lee Sample"  # API name wins
    assert detail.messages[0].to == "Max Placeholder, me"  # to-line preserved


def test_linkedin_row_reingest_rewrites_attribution(store: Store) -> None:
    # The a2820 direction leftover: a LinkedIn list row stored BEFORE the self-fix carried a from_name that
    # was the joined participant list (with Scott) and a to-line that named Scott. Re-observing the same row
    # with the corrected attribution -- the actual sender, Scott excluded -- must REWRITE it in place, not be
    # pinned by the merge rule (which kept any stored non-empty name for a non-gmail source, an insert-or-
    # ignore on attribution). LinkedIn names are never from_name_sourced (observed, not API-resolved).
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="linkedin",
                source_message_id="L2-abc_h1",
                source_thread_id="2-abc",
                from_name="Ned Porter, Owen Keller",  # the buggy joined list
                to="me",
                subject="Ned Porter, Owen Keller",
                snippet="see you then",
                ts=1_700_000_000.0,
            )
        ],
    )
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="linkedin",
                source_message_id="L2-abc_h1",
                source_thread_id="2-abc",
                from_name="Ned Porter",  # corrected: the actual sender, Scott excluded
                to="Ned Porter",
                subject="see you then",
                snippet="see you then",
                ts=1_700_000_000.0,
            )
        ],
    )
    detail = store.get_thread("linkedin:2-abc")
    assert detail is not None
    assert detail.messages[0].from_name == "Ned Porter"  # the corrected sender wins
    assert detail.messages[0].to == "Ned Porter"  # Scott no longer on the to-line
    assert "Owen Keller" not in (detail.title or "")  # and the thread title is the counterpart only


def test_linkedin_shared_post_keeps_its_author_once_known(store: Store) -> None:
    link = "https://www.linkedin.com/feed/update/urn:li:activity:77/"
    known = f"Look\n[Shared post by Dee Dunn: Ten rules]\n{link}"

    def observe(body: str) -> tuple[str, str]:
        row = IngestMessage(
            source="linkedin",
            source_message_id="M2-abc_h1",
            source_thread_id="2-abc",
            from_name="Ned Porter",
            to="me",
            subject="Look",
            snippet=body.replace("\n", " "),
            body_text=body,
            ts=1_700_000_000.0,
        )
        store.upsert_messages("", [row])
        detail = store.get_thread("linkedin:2-abc")
        assert detail is not None
        assert len(detail.messages) == 1
        snippet = store._conn.execute("SELECT snippet FROM messages").fetchone()[0]
        return detail.messages[0].body_text, str(snippet)

    assert observe("Look\n[Shared post]")[0] == "Look\n[Shared post]"
    assert observe(known)[0] == known  # the card has been drawn
    assert observe(f"Look\n[Shared post]\n{link}") == (known, known.replace("\n", " "))  # heard again without it
    fuller = known.replace("Ten rules", "Ten rules for tidy kitchens")
    assert observe(fuller)[0] == fuller


@pytest.mark.parametrize("order", [("Look", "Look\n[Photo]"), ("Look\n[Photo]", "Look")])
def test_linkedin_message_heard_with_and_without_its_picture_is_kept_once(store: Store, order: tuple[str, str]) -> None:
    """Its id is made from its words, so the two readings arrive as two messages (a2913)."""

    def hear(body: str, mid: str, photos: tuple[dict[str, str], ...] = ()) -> None:
        row = IngestMessage(
            source="linkedin",
            source_message_id=f"M2-abc_{mid}",
            source_thread_id="2-abc",
            from_name="Ned Porter",
            to="me",
            subject="Look",
            snippet=body.replace("\n", " "),
            body_text=body,
            ts=1_700_000_000.0,
            photos=photos,
        )
        store.upsert_messages("", [row])

    picture = {"id": "P1", "mime": "image/png", "data": "QUJD"}
    for body in order:
        hear(body, "full" if "[" in body else "thin", photos=(picture,) if body == "Look" else ())
    hear("Look here", "other")
    detail = store.get_thread("linkedin:2-abc")
    assert detail is not None
    assert sorted(m.body_text for m in detail.messages) == ["Look\n[Photo]", "Look here"]
    [kept] = [m for m in detail.messages if "[Photo]" in m.body_text]
    assert [p["id"] for p in kept.photos] == ["P1"]  # what only the other copy had


def test_adds_attachment_wants_the_same_words_and_only_labels_after_them() -> None:
    assert adds_attachment("Look\n[Photo]\n[File: plan.pdf]", "Look")
    for fuller, thinner in [("Look", "Look"), ("Look\nhere", "Look"), ("Looks\n[Photo]", "Look"), ("\n[Photo]", "")]:
        assert not adds_attachment(fuller, thinner), (fuller, thinner)


def test_slack_to_handle_resolves_from_mail_senders(store: Store) -> None:
    # Grid refuses conversations.members, so a group-DM member known only by the handle in the
    # conversation's "mpdm-" name arrives as "@handle". The server names it from mail it has seen
    # from handle@…; a handle with no mail stays a bare handle.
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source_message_id="g1",
                from_name="Max Placeholder",
                from_address="mplaceholder@example.com",
                subject="Hello",
            )
        ],
    )
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="slack",
                source_message_id="s1",
                source_thread_id="C1",
                from_name="Lee Sample",
                from_name_sourced=True,
                to="@mplaceholder, @nobody, me",
            )
        ],
    )
    detail = store.get_thread("slack:C1")
    assert detail is not None
    assert detail.messages[0].to == "Max Placeholder, nobody, me"


def test_snooze_hides_from_inbox_until_new_mail(store: Store) -> None:
    # A snoozed thread leaves the inbox list and count and shows under Snoozed; a message newer than
    # the snooze wakes it early, as in Gmail; unsnooze returns it at once.
    old = IngestMessage(source_message_id="a1", source_thread_id="t1", subject="Hi", ts=1_700_000_000.0)
    store.upsert_messages("", [old])
    store._conn.execute("UPDATE messages SET in_inbox = 1")  # membership is owned by the inbox sweep
    store._conn.commit()
    assert [r.thread_id for r in store.list_threads(inbox_only=True)] == ["gmail:t1"]
    assert store.snooze_thread("gmail:t1", "2099-01-04T08:00:00-05:00")
    assert store.snoozed_until("gmail:t1") == "2099-01-04T13:00:00+00:00"
    assert store.list_threads(inbox_only=True) == []
    assert store.count_threads(CountScope(inbox_only=True)) == 0
    assert [r.thread_id for r in store.list_snoozed_threads([""])] == ["gmail:t1"]
    store.upsert_messages("", [old])  # a re-sync of old mail doesn't wake it
    assert store.snoozed_until("gmail:t1")
    new = IngestMessage(
        source_message_id="a2", source_thread_id="t1", subject="Re: Hi", ts=4_000_000_000.0, in_inbox=True
    )
    store.upsert_messages("", [new])
    assert store.snoozed_until("gmail:t1") == ""
    assert [r.thread_id for r in store.list_threads(inbox_only=True)] == ["gmail:t1"]
    assert store.snooze_thread("gmail:t1", "2099-01-04T08:00:00+00:00")
    assert store.unsnooze_thread("gmail:t1")
    assert store.count_threads(CountScope(inbox_only=True)) == 1
    assert not store.snooze_thread("gmail:nope", "2099-01-04T08:00:00+00:00")


def test_count_snoozed_threads_unread_only_counts_unread(store: Store) -> None:
    # The Snoozed badge counts UNREAD conversations only (a2882); the Snoozed list still shows all.
    store.upsert_messages(
        "",
        [
            IngestMessage(source_message_id="su", source_thread_id="tu", subject="u", ts=1_700_000_000.0, unread=True),
            IngestMessage(source_message_id="sr", source_thread_id="tr", subject="r", ts=1_700_000_000.0, unread=False),
        ],
    )
    assert store.snooze_thread("gmail:tu", "2099-01-04T08:00:00+00:00")
    assert store.snooze_thread("gmail:tr", "2099-01-04T08:00:00+00:00")
    assert store.count_snoozed_threads("") == 2
    assert store.count_snoozed_threads("", unread_only=True) == 1


def test_count_threads_by_source(store: Store) -> None:
    store.upsert_messages(
        "",
        [
            IngestMessage(source="gmail", source_thread_id="T1", subject="a"),
            IngestMessage(source="gmail", source_thread_id="T2", subject="b"),
            IngestMessage(source="slack", source_thread_id="C1", subject="c"),
        ],
    )
    assert store.count_threads(CountScope()) == 3
    assert store.count_threads(CountScope(source="gmail")) == 2
    assert store.count_threads(CountScope(source="slack")) == 1


def test_count_threads_unread_only_counts_only_unread_conversations(store: Store) -> None:
    # The Gmail-style nav badge counts UNREAD conversations, not every one (a2882).
    store.upsert_messages(
        "",
        [
            IngestMessage(source="gmail", source_thread_id="T1", subject="unread one", unread=True),
            IngestMessage(source="gmail", source_thread_id="T2", subject="read one", unread=False),
        ],
    )
    assert store.count_threads(CountScope(source="gmail")) == 2
    assert store.count_threads(CountScope(source="gmail", unread_only=True)) == 1


def test_list_threads_filters_by_source(store: Store) -> None:
    store.upsert_messages(
        "",
        [
            IngestMessage(source="gmail", source_thread_id="T1", subject="g"),
            IngestMessage(source="slack", source_thread_id="C1", subject="s"),
        ],
    )
    assert {r.source for r in store.list_threads(source="gmail")} == {"gmail"}
    assert {r.source for r in store.list_threads(source="slack")} == {"slack"}
    assert len(store.list_threads()) == 2  # no filter -> all


def test_list_name_names_the_slack_dm_contact_when_the_only_line_is_mine(store: Store) -> None:
    # a2771: a Slack DM whose one stored line is Scott's own still names who it is with.
    store.upsert_messages(
        "slack",
        [
            IngestMessage(
                source="slack",
                source_thread_id="D1",
                from_address="self",
                from_name="me",
                to="Quinn",
                chip="DM",
                subject="ping",
            ),
        ],
    )
    assert store.list_threads()[0].participants == ("Quinn", "me")


def test_list_name_falls_back_to_the_channel_for_a_solo_slack_post(store: Store) -> None:
    # A channel only Scott posted in has no other party on the line, so the channel chip
    # stands in for the conversation name -- never a bare "me".
    store.upsert_messages(
        "slack",
        [
            IngestMessage(
                source="slack",
                source_thread_id="C9",
                from_address="self",
                from_name="me",
                chip="#general",
                subject="heads up",
            ),
        ],
    )
    assert store.list_threads()[0].participants == ("#general", "me")


def test_settings_defaults_when_empty(store: Store) -> None:
    settings = store.get_settings()
    assert settings == DEFAULT_SETTINGS
    # A deep copy, so a caller mutating the result never corrupts the module default.
    settings["sources"]["gmail"] = False
    assert DEFAULT_SETTINGS["sources"]["gmail"] is True


def test_update_settings_merges_and_persists(store: Store) -> None:
    store.update_settings({"sources": {"gmail": False}})
    store.update_settings({"model": {"project": "p1"}, "sync_interval_seconds": 60})
    settings = store.get_settings()
    # siblings untouched
    assert settings["sources"] == {
        "gmail": False,
        "slack": True,
        "messages": True,
        "messenger": True,
        "linkedin": True,
    }
    assert settings["model"]["project"] == "p1"
    assert settings["model"]["backend"] == "vertex"  # default kept
    assert settings["sync_interval_seconds"] == 60


def _message_id(store: Store, subject: str = "Hi", source_message_id: str = "m1") -> str:
    """Ingest one message and return its stored id, for the message_labels tests."""
    msg = IngestMessage(source="gmail", source_message_id=source_message_id, subject=subject)
    store.upsert_messages("", [msg])
    return derive_message_id("", msg)


# ---- labels ----------------------------------------------------------------


def test_create_label_and_list_with_count(store: Store) -> None:
    label = store.create_label("Customers", color="#f00")
    assert label.path == "Customers"
    assert label.parent_id is None
    assert label.color == "#f00"
    assert label.count == 0
    labels = store.list_labels()
    assert [(c.name, c.path) for c in labels] == [("Customers", "Customers")]


def test_create_label_nests_under_parent(store: Store) -> None:
    parent = store.create_label("Customers")
    child = store.create_label("Acme", parent_id=parent.id)
    assert child.path == "Customers/Acme"
    assert child.parent_id == parent.id


def test_create_label_rejects_blank_and_duplicate(store: Store) -> None:
    with pytest.raises(ValueError, match="name is required"):
        store.create_label("   ")
    store.create_label("Dup")
    with pytest.raises(ValueError, match="already exists"):
        store.create_label("Dup")


def test_update_label_rename_moves_descendants(store: Store) -> None:
    parent = store.create_label("Customers")
    child = store.create_label("Acme", parent_id=parent.id)
    grand = store.create_label("Invoices", parent_id=child.id)
    updated = store.update_label(parent.id, name="Clients")
    assert updated is not None
    assert updated.path == "Clients"
    paths = {c.id: c.path for c in store.list_labels()}
    assert paths[child.id] == "Clients/Acme"  # descendant path recomputed
    assert paths[grand.id] == "Clients/Acme/Invoices"


def test_update_label_move_reparents_and_recomputes(store: Store) -> None:
    a = store.create_label("A")
    b = store.create_label("B")
    child = store.create_label("Leaf", parent_id=a.id)
    moved = store.update_label(child.id, parent_id=b.id)
    assert moved is not None
    assert moved.path == "B/Leaf"


def test_update_label_rejects_self_as_parent_and_cycle(store: Store) -> None:
    parent = store.create_label("P")
    child = store.create_label("C", parent_id=parent.id)
    with pytest.raises(ValueError, match="own parent"):
        store.update_label(parent.id, parent_id=parent.id)
    with pytest.raises(ValueError, match="own descendant"):
        store.update_label(parent.id, parent_id=child.id)


def test_update_label_missing_is_none(store: Store) -> None:
    assert store.update_label(999, name="x") is None


def test_delete_label_cascades(store: Store) -> None:
    parent = store.create_label("Customers")
    child = store.create_label("Acme", parent_id=parent.id)
    message_id = _message_id(store)
    store.set_message_labels(message_id, [child.id], [])
    store.find_or_create_source_label(
        SourceLabel(source="gmail", source_label_id="L1", name="Acme", path="Customers/Acme")
    )
    assert store.delete_label(parent.id) is True
    assert store.list_labels() == []  # parent and descendant both gone
    assert store.labels_for_message(message_id) == []  # message_labels cleared
    # The source mapping is gone too: a re-sync creates a fresh label rather than a dangle.
    store.sync_message_source_labels(message_id, "gmail", ["L1"])
    assert store.labels_for_message(message_id) == []


def test_delete_label_missing_is_false(store: Store) -> None:
    assert store.delete_label(999) is False


def test_set_message_labels_add_remove_and_count(store: Store) -> None:
    message_id = _message_id(store)
    red = store.create_label("Red")
    blue = store.create_label("Blue")
    assert store.set_message_labels(message_id, [red.id, blue.id], []) == sorted([red.id, blue.id])
    assert store.set_message_labels(message_id, [], [red.id]) == [blue.id]
    counts = {c.id: c.count for c in store.list_labels()}
    assert counts[blue.id] == 1
    assert counts[red.id] == 0


def test_set_message_labels_unknown_message_is_none(store: Store) -> None:
    label = store.create_label("X")
    assert store.set_message_labels("nope", [label.id], []) is None


def test_find_or_create_source_label_creates_ancestors_and_maps(store: Store) -> None:
    spec = SourceLabel(source="gmail", source_label_id="Label_7", name="Acme", path="Customers/Acme", color="#0f0")
    label = store.find_or_create_source_label(spec)
    assert label.path == "Customers/Acme"
    assert label.color == "#0f0"
    paths = {c.path for c in store.list_labels()}
    assert paths == {"Customers", "Customers/Acme"}  # ancestor created, nesting preserved


def test_find_or_create_source_label_reuses_mapping(store: Store) -> None:
    spec = SourceLabel(source="gmail", source_label_id="Label_7", name="Acme", path="Customers/Acme")
    first = store.find_or_create_source_label(spec)
    # Same source id, a different path later -> still resolves to the first Bento label.
    again = store.find_or_create_source_label(
        SourceLabel(source="gmail", source_label_id="Label_7", name="Renamed", path="Renamed")
    )
    assert again.id == first.id
    assert again.path == "Customers/Acme"  # the existing mapping wins; no new label


def test_sync_message_source_labels_replaces_only_this_source(store: Store) -> None:
    message_id = _message_id(store)
    store.find_or_create_source_label(SourceLabel(source="gmail", source_label_id="G1", name="Work", path="Work"))
    store.find_or_create_source_label(SourceLabel(source="gmail", source_label_id="G2", name="Later", path="Later"))
    store.find_or_create_source_label(SourceLabel(source="slack", source_label_id="S1", name="Team", path="Team"))
    manual = store.create_label("Pinned")
    store.set_message_labels(message_id, [manual.id], [])
    store.sync_message_source_labels(message_id, "slack", ["S1"])

    store.sync_message_source_labels(message_id, "gmail", ["G1"])
    paths = {c.path for c in store.labels_for_message(message_id)}
    assert paths == {"Pinned", "Team", "Work"}  # manual + slack + gmail all present

    # Re-sync gmail to a different label: the old gmail label drops, manual and slack survive.
    store.sync_message_source_labels(message_id, "gmail", ["G2"])
    paths = {c.path for c in store.labels_for_message(message_id)}
    assert paths == {"Pinned", "Team", "Later"}


def test_labels_for_thread_unions_messages(store: Store) -> None:
    store.upsert_messages(
        "",
        [
            IngestMessage(source="gmail", source_message_id="a", subject="1", source_thread_id="T"),
            IngestMessage(source="gmail", source_message_id="b", subject="2", source_thread_id="T"),
        ],
    )
    red = store.create_label("Red")
    blue = store.create_label("Blue")
    store.set_message_labels("gmail:a", [red.id], [])
    store.set_message_labels("gmail:b", [blue.id], [])
    thread_labels = {c.name for c in store.labels_for_thread("gmail:T")}
    assert thread_labels == {"Red", "Blue"}


def test_label_tables_upgrade_an_existing_db(tmp_path: Path) -> None:
    # A store opened on a path twice must not fail the idempotent CREATE TABLE IF NOT EXISTS.
    path = tmp_path / "bento.db"
    first = Store(path)
    first.create_label("Keep")
    first.close()
    second = Store(path)
    try:
        assert [c.name for c in second.list_labels()] == ["Keep"]
    finally:
        second.close()


# ---- timestamps and ordering -----------------------------------------------


def test_ts_utc_from_slack_ts(store: Store) -> None:
    store.upsert_messages("", [IngestMessage(source="slack", source_message_id="s1", subject="hi", ts=1_700_000_000)])
    detail = store.get_thread("slack:s1")
    assert detail is not None
    # Unix epoch 1_700_000_000 is 2023-11-14T22:13:20 UTC.
    assert detail.messages[0].timestamp == "2023-11-14T22:13:20+00:00"


def test_ts_utc_from_eml_date(store: Store) -> None:
    store.upsert_messages("", [IngestMessage(source="gmail", source_message_id="g1", eml=_RAW_EML)])
    detail = store.get_thread("gmail:g1")
    assert detail is not None
    # _RAW_EML's Date header is Wed, 24 Dec 2025 10:00:00 +0000.
    assert detail.messages[0].timestamp == "2025-12-24T10:00:00+00:00"


def test_ts_utc_falls_back_to_received_at(store: Store) -> None:
    # No ts, and a Gmail DOM date string that does not parse -> ts_utc is '' and the
    # timestamp falls back to the ingest time (received_at).
    store.upsert_messages("", [_msg(subject="x", date="3:14 PM", source_thread_id="T1")])
    row = store.list_threads()[0]
    assert row.timestamp == row.last_received  # fell back to ingest time
    assert row.timestamp  # and it is a real ISO string, not blank


def test_thin_rescrape_keeps_good_ts_utc(store: Store) -> None:
    store.upsert_messages("", [IngestMessage(source="gmail", source_message_id="g1", eml=_RAW_EML)])
    # A later thin re-scrape carries no ts and no date: the good ts_utc must survive.
    store.upsert_messages("", [IngestMessage(source="gmail", source_message_id="g1")])
    detail = store.get_thread("gmail:g1")
    assert detail is not None
    assert detail.messages[0].timestamp == "2025-12-24T10:00:00+00:00"


def test_list_threads_orders_newest_by_latest_ts(store: Store) -> None:
    store.upsert_messages(
        "",
        [
            IngestMessage(source="slack", source_thread_id="OLD", subject="old", ts=100),
            IngestMessage(source="slack", source_thread_id="NEW", subject="new", ts=9_000),
            IngestMessage(source="slack", source_thread_id="MID", subject="mid", ts=5_000),
        ],
    )
    assert [r.subject for r in store.list_threads()] == ["new", "mid", "old"]


def test_list_threads_latest_is_by_ts_not_ingest_order(store: Store) -> None:
    # Two messages in one thread; the one with the later ts is ingested first, so an
    # ingest-order "latest" would pick the wrong row. The ts-based latest must win.
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="slack",
                source_thread_id="T",
                source_message_id="b",
                subject="later",
                ts=9_000,
            ),
            IngestMessage(
                source="slack",
                source_thread_id="T",
                source_message_id="a",
                subject="earlier",
                ts=100,
            ),
        ],
    )
    rows = store.list_threads()
    assert len(rows) == 1
    assert rows[0].subject == "later"  # the latest message by ts, not by ingest order


def test_get_thread_orders_oldest_first_by_ts(store: Store) -> None:
    # Ingest newest-first; get_thread must still return oldest-first by ts.
    store.upsert_messages(
        "",
        [
            IngestMessage(
                source="slack",
                source_thread_id="T",
                source_message_id="c",
                subject="third",
                ts=9_000,
            ),
            IngestMessage(source="slack", source_thread_id="T", source_message_id="a", subject="first", ts=100),
            IngestMessage(
                source="slack",
                source_thread_id="T",
                source_message_id="b",
                subject="second",
                ts=5_000,
            ),
        ],
    )
    detail = store.get_thread("slack:T")
    assert detail is not None
    assert [m.subject for m in detail.messages] == ["first", "second", "third"]


def test_ts_utc_migration_adds_column_to_existing_db(tmp_path: Path) -> None:
    # An old db whose messages table predates ts_utc: opening a Store must ALTER it in and
    # the old row must fall back to its received_at for ordering.
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,"
        " source TEXT NOT NULL DEFAULT 'gmail', account TEXT NOT NULL DEFAULT '',"
        " from_name TEXT NOT NULL DEFAULT '', from_address TEXT NOT NULL DEFAULT '',"
        " to_line TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '',"
        " date_raw TEXT NOT NULL DEFAULT '', snippet TEXT NOT NULL DEFAULT '',"
        " body_text TEXT NOT NULL DEFAULT '', body_html TEXT NOT NULL DEFAULT '',"
        " eml TEXT NOT NULL, summary TEXT, received_at TEXT NOT NULL)"
    )
    conn.execute(
        "INSERT INTO messages (message_id, thread_id, eml, received_at)"
        " VALUES ('gmail:g1', 'gmail:T', 'x', '2020-01-01T00:00:00+00:00')"
    )
    conn.commit()
    conn.close()

    store = Store(path)
    try:
        columns = {r["name"] for r in store._conn.execute("PRAGMA table_info(messages)")}
        assert "ts_utc" in columns  # migrated in
        detail = store.get_thread("gmail:T")
        assert detail is not None
        assert detail.messages[0].timestamp == "2020-01-01T00:00:00+00:00"  # fell back
    finally:
        store.close()
    # Idempotent: opening the same path again must not fail on the already-present column.
    reopened = Store(path)
    reopened.close()


# ---- read-time body recovery from the stored .eml ---------------------------


def test_get_thread_recovers_body_from_eml_at_read_time(store: Store) -> None:
    # Simulate an old row: a good .eml but empty bodies (stored before body projection).
    store.upsert_messages("", [IngestMessage(source="gmail", source_message_id="g1", eml=_RAW_EML)])
    store._conn.execute("UPDATE messages SET body_text = '', body_html = '' WHERE message_id = 'gmail:g1'")
    store._conn.commit()
    detail = store.get_thread("gmail:g1")
    assert detail is not None
    # The returned object has the body recovered from the .eml, without a re-ingest.
    assert "The real body from the full source." in detail.messages[0].body_text


def test_get_thread_body_recovery_leaves_populated_rows_alone(store: Store) -> None:
    store.upsert_messages(
        "",
        [IngestMessage(source="gmail", source_message_id="g1", subject="x", body_text="scraped")],
    )
    detail = store.get_thread("gmail:g1")
    assert detail is not None
    assert detail.messages[0].body_text == "scraped"  # not overwritten from a composed eml


# ---- derived-id duplicate collapse -----------------------------------------


def test_real_id_collapses_old_derived_duplicate(store: Store) -> None:
    # First the message is stored under a derived id (no source id was available yet).
    derived = IngestMessage(source="gmail", subject="Weekly report", from_address="boss@example.com", snippet="a")
    store.upsert_messages("you@example.com", [derived])
    derived_id = derive_message_id("you@example.com", derived)
    assert derived_id.startswith("gmail:derived:")

    # Then the same message arrives with its real source id, same account/from/subject.
    store.upsert_messages(
        "you@example.com",
        [
            IngestMessage(
                source="gmail",
                source_message_id="real1",
                subject="Weekly report",
                from_address="boss@example.com",
                snippet="b",
            )
        ],
    )
    ids = {m.message_id for d in [store.get_thread("gmail:real1")] if d for m in d.messages}
    assert ids == {"gmail:real1"}
    assert store.count_messages() == 1  # the derived twin is gone
    assert store.get_thread(derived_id) is None


def test_real_id_leaves_unrelated_derived_rows(store: Store) -> None:
    unrelated = IngestMessage(source="gmail", subject="Different", from_address="other@example.com", snippet="x")
    store.upsert_messages("you@example.com", [unrelated])
    unrelated_id = derive_message_id("you@example.com", unrelated)
    store.upsert_messages(
        "you@example.com",
        [
            IngestMessage(
                source="gmail",
                source_message_id="real1",
                subject="Weekly report",
                from_address="boss@example.com",
            )
        ],
    )
    assert store.get_thread(unrelated_id) is not None  # unrelated derived row survives
    assert store.count_messages() == 2


def test_derived_collapse_also_clears_labels_and_fts(store: Store) -> None:
    derived = IngestMessage(source="gmail", subject="Weekly report", from_address="boss@example.com")
    store.upsert_messages("you@example.com", [derived])
    derived_id = derive_message_id("you@example.com", derived)
    label = store.create_label("Keep")
    store.set_message_labels(derived_id, [label.id], [])
    store.upsert_messages(
        "you@example.com",
        [
            IngestMessage(
                source="gmail",
                source_message_id="real1",
                subject="Weekly report",
                from_address="boss@example.com",
            )
        ],
    )
    assert store.labels_for_message(derived_id) == []  # label rows for the twin are gone
    assert {c.id: c.count for c in store.list_labels()}[label.id] == 0  # count reflects it


def test_store_works_without_fts5(monkeypatch: pytest.MonkeyPatch) -> None:
    # Simulate a SQLite built without the FTS5 module: the virtual-table create raises
    # OperationalError, and the store must keep working, just unindexed.
    import bento.store as store_module

    monkeypatch.setattr(store_module, "_FTS_SCHEMA", "CREATE VIRTUAL TABLE t USING no_such_mod(a);")
    s = Store(":memory:")
    try:
        assert s.has_fts is False
        s.upsert_messages("", [_msg(subject="still works", snippet="x")])
        assert s.count_messages() == 1
        assert s.list_threads()[0].subject == "still works"
    finally:
        s.close()


def test_migrate_rehomes_split_grid_group_dm(tmp_path: Path) -> None:
    """#27: an mpim whose messages an old extension split under their own ts (because the Grid
    C-prefixed id was read as a channel) is re-homed to one conversation keyed on its cid."""
    db = tmp_path / "bento.db"
    s = Store(str(db))
    try:
        for ts in ("1797365940.996679", "1797365941.100000"):
            s.upsert_messages(
                "",
                [
                    IngestMessage(
                        from_name="lsample",
                        subject="hi",
                        source="slack",
                        source_message_id=ts,
                        source_thread_id=ts,  # the bug: each message under its own ts
                        chip="#mpdm-lsample--mplaceholder--mccarty-1",
                        permalink=f"https://x.slack.com/archives/C0CHAN77/p{ts.replace('.', '')}",
                    )
                ],
            )
        # Each landed in its own one-message thread.
        assert len({t.thread_id for t in s.list_threads()}) == 2
    finally:
        s.close()
    # Re-open: _migrate re-homes the split rows under the real conversation.
    s2 = Store(str(db))
    try:
        rows = s2._conn.execute("SELECT thread_id, chip FROM messages WHERE source = 'slack'").fetchall()
        assert {r["thread_id"] for r in rows} == {"slack:C0CHAN77"}
        assert {r["chip"] for r in rows} == {"Group DM"}
    finally:
        s2.close()


def _slack_row(ts: str, thread: str, chip: str, cid: str = "", **kw: str) -> IngestMessage:
    link = f"https://x.slack.com/archives/{cid}/p{ts.replace('.', '')}" if cid else ""
    return IngestMessage(
        from_name="Alex Rivera",
        subject="hi",
        source="slack",
        source_message_id=ts,
        source_thread_id=thread,
        chip=chip,
        permalink=link,
        **kw,
    )


_SPLIT = ("1797365940.996679", "1797365941.100000")  # a group DM's messages, each filed as a channel's
_CHANNEL_POST = "1797365942.000100"
_UNLINKED = "1797365943.000100"


def _split_group(s: Store) -> None:
    """What an extension that took a group DM for a channel left, beside a real channel's post and one with no
    permalink to say where it is from."""
    s.upsert_messages("", [_slack_row(ts, ts, "#example", "C0GROUP1") for ts in _SPLIT])
    s.upsert_messages("", [_slack_row(_CHANNEL_POST, _CHANNEL_POST, "#example", "C0CHAN77")])
    s.upsert_messages("", [_slack_row(_UNLINKED, _UNLINKED, "#example")])


def _slack_threads(s: Store) -> dict[str, tuple[str, str, str]]:
    rows = s._conn.execute("SELECT message_id, thread_id, chip, to_line FROM messages WHERE source = 'slack'")
    return {
        r["message_id"].removeprefix("slack:"): (r["thread_id"].removeprefix("slack:"), r["chip"], r["to_line"])
        for r in rows
    }


def test_split_group_dm_folds_once_slack_says_it_is_one(tmp_path: Path) -> None:
    """a2842: messages filed as a channel's come home when their conversation arrives as a group DM, on every
    device; a real channel's post, and one that doesn't say where it is from, are left alone."""
    s = Store(str(tmp_path / "bento.db"))
    try:
        _split_group(s)
        before = _slack_threads(s)
        s.upsert_messages("", [_slack_row("1797365950.000100", "C0OTHER1", "Group DM", "C0OTHER1", to="me")])
        assert {ts: before[ts] for ts in before} == {ts: _slack_threads(s)[ts] for ts in before}  # another group's
        cursor = datetime.now(UTC).isoformat()
        s.upsert_messages("", [_slack_row("1797365951.000100", "C0GROUP1", "Group DM", "C0GROUP1", to="me")])
        after = _slack_threads(s)
        assert {after[ts] for ts in _SPLIT} == {("C0GROUP1", "Group DM", "")}
        assert after[_CHANNEL_POST] == before[_CHANNEL_POST]
        assert after[_UNLINKED] == before[_UNLINKED]
        gone = s._conn.execute("SELECT thread_id FROM thread_tombstones WHERE deleted_at > ?", (cursor,))
        assert {r["thread_id"] for r in gone} == {f"slack:{ts}" for ts in _SPLIT}
    finally:
        s.close()


@pytest.mark.parametrize(
    ("archived_at", "inbox"),
    [
        ("", {_SPLIT[0]: 1, _SPLIT[1]: 1}),  # an active group: its strays stay in the inbox
        ("2026-12-15T20:19:00.996679+00:00", {_SPLIT[0]: 0, _SPLIT[1]: 1}),  # between the two strays
        ("2099-01-01T00:00:00+00:00", {_SPLIT[0]: 0, _SPLIT[1]: 0}),
    ],
)
def test_split_group_dm_folds_at_start_and_takes_the_groups_state(
    tmp_path: Path, archived_at: str, inbox: dict[str, int]
) -> None:
    """a2842: strays already beside their group are folded when Bento starts. They read as the group does, and
    only the ones from before it was archived leave the inbox. A second start moves nothing."""
    db = tmp_path / "bento.db"
    s = Store(str(db))
    try:
        s.upsert_messages("", [_slack_row("1797365951.000100", "C0GROUP1", "Group DM", "C0GROUP1", to="me")])
        _split_group(s)
        s._conn.execute("UPDATE messages SET in_inbox = 1, unread = 1 WHERE thread_id LIKE 'slack:1%'")
        for ts, when in zip(_SPLIT, ("2026-12-15T20:19:00", "2026-12-15T20:19:01.1"), strict=True):
            s._conn.execute("UPDATE messages SET ts_utc = ? WHERE message_id = ?", (f"{when}+00:00", f"slack:{ts}"))
        s._conn.execute(
            "UPDATE messages SET in_inbox = 0, unread = 0, archived_at = ? WHERE thread_id = 'slack:C0GROUP1'",
            (archived_at,),
        )
        s._conn.commit()
    finally:
        s.close()
    s = Store(str(db))
    try:
        for ts, expected in inbox.items():
            row = s._conn.execute(
                "SELECT thread_id, in_inbox, unread, archived_at FROM messages WHERE message_id = ?", (f"slack:{ts}",)
            ).fetchone()
            assert tuple(row) == ("slack:C0GROUP1", expected, 0, "" if expected else archived_at)
        kept = s._conn.execute("SELECT in_inbox, unread FROM messages WHERE thread_id = ?", (f"slack:{_CHANNEL_POST}",))
        assert tuple(kept.fetchone()) == (1, 1)
        with s._tx():
            assert s._fold_split_slack_groups_locked() == 0
    finally:
        s.close()


@pytest.mark.parametrize("chip", ["Group DM", "#mpdm-alex--sam--me-1"])
def test_split_group_dm_named_by_its_own_chip_folds_with_no_group_there(tmp_path: Path, chip: str) -> None:
    """a2842: with no thread for the group yet, a stray's own chip can still say it is one. A channel's can't."""
    db = tmp_path / "bento.db"
    s = Store(str(db))
    try:
        s.upsert_messages("", [_slack_row(ts, ts, chip, "C0GROUP1") for ts in _SPLIT])
        s.upsert_messages("", [_slack_row(_CHANNEL_POST, _CHANNEL_POST, "#example", "C0CHAN77")])
    finally:
        s.close()
    s = Store(str(db))
    try:
        after = _slack_threads(s)
        assert {after[ts][:2] for ts in _SPLIT} == {("C0GROUP1", "Group DM")}
        assert after[_CHANNEL_POST][:2] == (_CHANNEL_POST, "#example")
    finally:
        s.close()


# --- Multi-message Gmail thread: each message stored with its OWN source --------------------
#
# The live case (crunchtools/bento#31): a 3-message conversation where each reply quotes the one
# before it, the messages carry three different UTC offsets (+0000, -0500, +0800), and one of them
# is the mailbox owner's own reply. Each must be stored as its own row with its own sender,
# recipients, timestamp and body -- not the thread's first message copied onto every row.

_THREAD_HEX = "1a284131cbe52824"

_EML_MSG1 = (
    "From: Rae Placeholder <rae@example.net>\r\n"
    'To: "worker@example.com" <worker@example.com>\r\n'
    'Cc: "hello.rae@example.com" <hello.rae@example.com>\r\n'
    "Subject: Compiler-enforced security for applications on RHEL\r\n"
    "Date: Thu, 17 Dec 2026 12:55:58 +0000\r\n"
    "Message-ID: <msg1@example.net>\r\n"
    'Content-Type: text/plain; charset="utf-8"\r\n'
    "\r\n"
    "Hi Casey,\r\n\r\nI'm Rae Placeholder. Would you be available for a quick chat?\r\n\r\nBest,\r\nRae\r\n"
)

_EML_MSG2 = (
    "From: Casey Jordan <worker@example.com>\r\n"
    "To: Rae Placeholder <rae@example.net>\r\n"
    'Cc: "hello.rae@example.com" <hello.rae@example.com>\r\n'
    "Subject: Re: Compiler-enforced security for applications on RHEL\r\n"
    "Date: Sat, 19 Dec 2026 22:08:55 -0500\r\n"
    "Message-ID: <msg2@example.com>\r\n"
    "In-Reply-To: <msg1@example.net>\r\n"
    "References: <msg1@example.net>\r\n"
    'Content-Type: text/plain; charset="utf-8"\r\n'
    "\r\n"
    "Rae,\r\n    Do you have an open source repository?\r\n\r\nKind Regards\r\nCasey M\r\n\r\n"
    "On Thu, Dec 17, 2026 at 7:56 AM Rae Placeholder <rae@example.net> wrote:\r\n"
    "> Hi Casey,\r\n> Would you be available for a quick chat?\r\n> Best,\r\n> Rae\r\n"
)

_EML_MSG3 = (
    'From: "Rae.P" <rae.p@example.com>\r\n'
    "To: Casey Jordan <worker@example.com>\r\n"
    "Cc: Rae Placeholder <rae@example.net>\r\n"
    "Subject: Re: Compiler-enforced security for applications on RHEL\r\n"
    "Date: Sun, 27 Dec 2026 10:21:31 +0800\r\n"
    "Message-ID: <msg3@example.com>\r\n"
    "In-Reply-To: <msg2@example.com>\r\n"
    "References: <msg1@example.net> <msg2@example.com>\r\n"
    'Content-Type: text/plain; charset="utf-8"\r\n'
    "\r\n"
    "HI Casey,\r\nSorry for the late reply. We don't have an open-source repository yet.\r\n\r\nBest,\r\nRae\r\n\r\n"
    "On Sun, Dec 20, 2026 at 11:09 AM Casey Jordan <worker@example.com> wrote:\r\n"
    "> Rae,\r\n>     Do you have an open source repository?\r\n"
)


def _gmail_eml_msg(mid: str, eml: str) -> IngestMessage:
    return IngestMessage(source="gmail", source_message_id=mid, source_thread_id=_THREAD_HEX, eml=eml)


def test_multimessage_thread_stores_each_message_with_its_own_source(store: Store) -> None:
    store.upsert_messages(
        "worker@example.com",
        [
            _gmail_eml_msg("m1", _EML_MSG1),
            _gmail_eml_msg("m2", _EML_MSG2),
            _gmail_eml_msg("m3", _EML_MSG3),
        ],
    )
    detail = store.get_thread(f"gmail:{_THREAD_HEX}")
    assert detail is not None
    msgs = detail.messages
    assert len(msgs) == 3  # one row per message, not collapsed to one

    # Oldest-first, each with its OWN sender -- including the owner's own reply in the middle.
    assert [m.from_address for m in msgs] == [
        "rae@example.net",
        "worker@example.com",
        "rae.p@example.com",
    ]
    # Each with its OWN recipients (the list scrape has none; these come from the per-message source).
    assert "worker@example.com" in msgs[0].to
    assert "rae@example.net" in msgs[1].to
    assert "worker@example.com" in msgs[2].to

    # Each with its OWN timestamp, honouring the three different offsets (+0000/-0500/+0800).
    assert msgs[0].timestamp == "2026-12-17T12:55:58+00:00"
    assert msgs[1].timestamp == "2026-12-20T03:08:55+00:00"
    assert msgs[2].timestamp == "2026-12-27T02:21:31+00:00"

    # Each with its OWN body -- distinct, and the reply quotes the message before it.
    assert msgs[0].body_text != msgs[1].body_text != msgs[2].body_text
    assert "Do you have an open source repository?" in msgs[1].body_text
    assert "> Hi Casey," in msgs[1].body_text  # the reply quotes the original
    assert "Sorry for the late reply" in msgs[2].body_text


def test_set_message_body_derives_recipients_sender_and_time(store: Store) -> None:
    # A row ingested from the list view: no recipients, no real time, no source yet.
    store.upsert_messages(
        "worker@example.com",
        [IngestMessage(source="gmail", source_message_id="b1", source_thread_id=_THREAD_HEX)],
    )
    assert store.set_message_body("gmail:b1", _EML_MSG1) is True
    detail = store.get_thread(f"gmail:{_THREAD_HEX}")
    assert detail is not None
    msg = detail.messages[0]
    assert msg.from_address == "rae@example.net"  # sender from the real source
    assert "worker@example.com" in msg.to  # recipients the list view never had
    assert msg.timestamp == "2026-12-17T12:55:58+00:00"  # the real Date header, not a locale string
    assert "quick chat" in msg.body_text


def test_repair_duplicated_gmail_bodies(store: Store) -> None:
    # Simulate the bug: three rows of one thread all carry the SAME (first message's) source.
    store.upsert_messages(
        "worker@example.com",
        [
            _gmail_eml_msg("d1", _EML_MSG1),
            _gmail_eml_msg("d2", _EML_MSG1),
            _gmail_eml_msg("d3", _EML_MSG1),
        ],
    )
    result = store.repair_duplicated_gmail_bodies()
    assert result == {"multi_message_threads": 1, "repaired_rows": 3}
    # Cleared rows re-enter the backfill worklist so the per-message fetch can refill each.
    pending = {b["message_id"] for b in store.messages_needing_body("worker@example.com", limit=50)}
    assert {"gmail:d1", "gmail:d2", "gmail:d3"} <= pending
    # Idempotent: nothing left to repair on a second pass.
    assert store.repair_duplicated_gmail_bodies()["repaired_rows"] == 0


def test_messages_needing_body_exposes_bare_message_hex(store: Store) -> None:
    # The backfill must key the om permmsgid on the BARE legacy hex. The DB key is prefixed
    # ("gmail:<hex>") and is NOT hex, so handing only that made the extension fall back to the
    # thread id and fetch the thread's first message for every row (the live regression).
    store.upsert_messages(
        "worker@example.com",
        [IngestMessage(source="gmail", source_message_id="1a2b54e5e967d76a", source_thread_id=_THREAD_HEX)],
    )
    pending = store.messages_needing_body("worker@example.com", limit=50)
    assert len(pending) == 1
    assert pending[0]["message_id"] == "gmail:1a2b54e5e967d76a"  # DB key, used to report the body back
    assert pending[0]["message_hex"] == "1a2b54e5e967d76a"  # bare hex, used for the om permmsgid


def test_set_message_body_heals_a_stale_sibling(store: Store) -> None:
    # The live deadlock: the old thread-fallback fetch left two rows with each other's source, so
    # each row's Message-ID sits on its sibling. A correct per-message fetch (keyed on the row's own
    # id) is authoritative, so when its Message-ID collides with a sibling the SIBLING is the stale
    # one: clear it for a correct refetch and accept this row, rather than refuse and loop forever.
    store.upsert_messages(
        "worker@example.com",
        [
            _gmail_eml_msg("r1", _EML_MSG3),  # r1 wrongly holds msg3's source
            _gmail_eml_msg("r3", _EML_MSG1),  # r3 wrongly holds msg1's source (the swap)
        ],
    )
    # r1's own correct source is msg1 -- its Message-ID is on sibling r3, so r3 is healed (cleared).
    assert store.set_message_body("gmail:r1", _EML_MSG1) is True
    pending = {b["message_id"] for b in store.messages_needing_body("worker@example.com", limit=50)}
    assert "gmail:r3" in pending  # the stale sibling is cleared and re-enters the worklist
    assert "gmail:r1" not in pending  # r1 now holds its own correct source
    # r3's correct source is msg3; it no longer collides with anyone, so it is accepted normally.
    assert store.set_message_body("gmail:r3", _EML_MSG3) is True
    detail = store.get_thread(f"gmail:{_THREAD_HEX}")
    assert detail is not None
    assert "quick chat" in detail.messages[0].body_text  # r1 = msg1
    assert "Sorry for the late reply" in detail.messages[1].body_text  # r3 = msg3


def test_colliding_duplicate_row_backs_off_the_worklist(store: Store) -> None:
    # A true duplicate: the same message stored under two keys, so a fetch for one keeps resolving to
    # the other's Message-ID no matter how often the sibling is refetched. After _BODY_COLLISION_LIMIT
    # heals the row backs off instead of retrying every cycle.
    from bento.store import _BODY_COLLISION_LIMIT

    store.upsert_messages(
        "worker@example.com",
        [
            _gmail_eml_msg("dup_a", _EML_MSG1),
            IngestMessage(source="gmail", source_message_id="dup_b", source_thread_id=_THREAD_HEX),
        ],
    )
    outcomes = []
    for _ in range(_BODY_COLLISION_LIMIT + 1):
        # Re-seed the sibling so dup_a's fetch collides again (the extension re-supplies the source).
        store._conn.execute("UPDATE messages SET eml = ? WHERE message_id = 'gmail:dup_a'", (_EML_MSG1,))
        store._conn.commit()
        outcomes.append(store.set_message_body("gmail:dup_b", _EML_MSG1))
    assert outcomes[:_BODY_COLLISION_LIMIT] == [True] * _BODY_COLLISION_LIMIT  # each heal accepted
    assert outcomes[-1] is False  # past the limit: backed off, loop stopped

    # A bodyless row that has hit the limit is dropped from the worklist so it stops being handed out.
    store.upsert_messages(
        "worker@example.com",
        [IngestMessage(source="gmail", source_message_id="stuck", source_thread_id=_THREAD_HEX)],
    )
    store._conn.execute(
        "UPDATE messages SET body_collisions = ? WHERE message_id = 'gmail:stuck'", (_BODY_COLLISION_LIMIT,)
    )
    store._conn.commit()
    assert "gmail:stuck" not in {b["message_id"] for b in store.messages_needing_body("worker@example.com", limit=50)}


def test_resync_identity_from_eml_rederives_sender_and_thread_size(store: Store) -> None:
    # A row backfilled by an earlier build: it holds real source (msg2, Casey's own reply) but kept the
    # list scrape's conversation-level sender and expected_count 0. The startup resync re-derives both
    # from the stored source -- the From wins (and renders "me"), and the reference chain is counted.
    store.upsert_messages(
        "worker@example.com",
        [
            IngestMessage(
                source="gmail",
                source_message_id="old",
                source_thread_id=_THREAD_HEX,
                from_name="Rae",
                from_address="rae@example.net",
            )
        ],
    )
    # Stamp the real source directly with the stale list identity and no thread-size estimate, the way
    # the old backfill left the row (bypassing set_message_body, which would already re-derive it).
    store._conn.execute(
        "UPDATE messages SET eml = ?, from_name = 'Rae', from_address = 'rae@example.net',"
        " expected_count = 0 WHERE message_id = 'gmail:old'",
        (_EML_MSG2,),
    )
    store._conn.commit()
    result = store._resync_identity_from_eml()
    assert result["updated_rows"] == 1
    msg = store.get_thread(f"gmail:{_THREAD_HEX}").messages[0]
    assert msg.from_address == "worker@example.com"  # the source's From won over the stale list value
    assert msg.from_name == "me"  # the owner's own reply now renders as "me"
    # expected_count is now msg2's chain (msg1 + itself) = 2 > 1 row, so the thread is enumerable.
    assert store.threads_needing_enumeration("worker@example.com", limit=50) != []
    # Idempotent: a second pass re-derives the same values, so nothing is rewritten.
    assert store._resync_identity_from_eml()["updated_rows"] == 0


def test_threads_needing_enumeration_detects_a_missing_reply(store: Store) -> None:
    # The live gap: we hold message 1 and message 3, but message 3's References name messages 1 and 2,
    # so its headers imply a 3-message thread -- message 2 (Casey's own reply) was never a list row.
    store.upsert_messages(
        "worker@example.com",
        [_gmail_eml_msg("m1", _EML_MSG1), _gmail_eml_msg("m3", _EML_MSG3)],
    )
    pending = store.threads_needing_enumeration("worker@example.com", limit=50)
    assert [t["thread_hex"] for t in pending] == [_THREAD_HEX]  # one message short -> flagged

    # The extension reads all three ids off the conversation and reports them; only the missing one
    # becomes a new row.
    added = store.add_enumerated_messages("worker@example.com", _THREAD_HEX, ["m1", "m2", "m3"])
    assert added == 1  # m1 and m3 already exist; only m2 is new
    assert "gmail:m2" in {b["message_id"] for b in store.messages_needing_body("worker@example.com", limit=50)}

    # With the row present, the thread is no longer short, so it stops being flagged (idempotent).
    assert store.threads_needing_enumeration("worker@example.com", limit=50) == []


def test_futile_enumeration_is_held_back(store: Store) -> None:
    # A conversation the extension opened but read nothing new from must not be offered again at once:
    # re-opening the same short threads every few seconds got the Gmail account locked.
    store.upsert_messages(
        "worker@example.com",
        [_gmail_eml_msg("m1", _EML_MSG1), _gmail_eml_msg("m3", _EML_MSG3)],
    )
    added = store.add_enumerated_messages("worker@example.com", _THREAD_HEX, ["m1", "m3"])
    store.note_enumeration(_THREAD_HEX, added)
    assert added == 0
    assert store.threads_needing_enumeration("worker@example.com", limit=50) == []
    assert store.accounts_needing_enumeration() == []

    # A pass that does find something clears the hold.
    store.note_enumeration(_THREAD_HEX, 1)
    assert [t["thread_hex"] for t in store.threads_needing_enumeration("worker@example.com", limit=50)] == [_THREAD_HEX]


def test_pending_actions_carry_each_threads_gmail_message_ids(store: Store) -> None:
    # Gmail applies a label change only to the messages it names, so a queued archive must hand the
    # extension every message of the thread, not just the thread id.
    store.upsert_messages(
        "worker@example.com",
        [_gmail_eml_msg("m1", _EML_MSG1), _gmail_eml_msg("m3", _EML_MSG3)],
    )
    store.perform_action("archive", f"gmail:{_THREAD_HEX}")
    actions = store.pending_actions("worker@example.com")
    assert [a["gmail_thread_ids"] for a in actions] == [[_THREAD_HEX]]
    assert actions[0]["gmail_messages"] == {_THREAD_HEX: ["m1", "m3"]}


def test_failed_action_is_retried_then_rolled_back(store: Store) -> None:
    # A Gmail write that fails (no session in the tab yet, a network error) goes back in the queue
    # with the delete still applied in Bento; only the last attempt fails it and rolls Bento back.
    from bento.store import ACTION_MAX_ATTEMPTS

    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.perform_action("trash", f"gmail:{_THREAD_HEX}")
    states = []
    for _ in range(ACTION_MAX_ATTEMPTS):
        [action] = store.pending_actions("worker@example.com")
        summary = store.complete_action(action["id"], ok=False, error="Gmail session not ready")
        assert summary is not None
        states.append(summary["state"])
    assert states == ["queued"] * (ACTION_MAX_ATTEMPTS - 1) + ["failed"]
    assert store.pending_actions("worker@example.com") == []


def _rearm(store: Store, action_id: int) -> dict[str, object]:
    """Clear a held action's backoff (so pending_actions offers it again without waiting) and hand
    it back out, mimicking the next drain after the backoff elapsed."""
    store._conn.execute("UPDATE actions SET retry_after = '' WHERE id = ?", (action_id,))
    store._conn.commit()
    [action] = store.pending_actions("worker@example.com")
    return action


def test_not_ready_tab_holds_the_action_without_spending_a_refusal_try(store: Store) -> None:
    # "Gmail tab not ready" means the batch was never attempted. It must NOT burn one of the three
    # terminal refusal tries: the action stays queued (backing off) and Bento is never rolled back,
    # so the mail does not bounce back into the inbox while the tab is still loading.
    from bento.store import ACTION_MAX_ATTEMPTS

    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.perform_action("trash", f"gmail:{_THREAD_HEX}")
    [action] = store.pending_actions("worker@example.com")
    for _ in range(ACTION_MAX_ATTEMPTS + 2):  # far more than the refusal budget
        summary = store.hold_action_not_ready(action["id"])
        assert summary is not None and summary["state"] == "queued"
        # Backing off: not handed out again until retry_after passes.
        assert store.pending_actions("worker@example.com") == []
        action = _rearm(store, action["id"])
    # The tab comes up and the write lands: done, and no refusal try was ever spent.
    assert store.complete_action(action["id"], ok=True)["state"] == "done"


def test_not_ready_holds_do_not_eat_the_refusal_budget(store: Store) -> None:
    # After holding for a not-ready tab, a genuine Gmail refusal still gets the FULL refusal budget.
    from bento.store import ACTION_MAX_ATTEMPTS

    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.perform_action("trash", f"gmail:{_THREAD_HEX}")
    [action] = store.pending_actions("worker@example.com")
    store.hold_action_not_ready(action["id"])
    action = _rearm(store, action["id"])
    states = []
    for _ in range(ACTION_MAX_ATTEMPTS):
        states.append(store.complete_action(action["id"], ok=False, error="Gmail refused")["state"])
        if states[-1] == "queued":
            [action] = store.pending_actions("worker@example.com")
    assert states == ["queued"] * (ACTION_MAX_ATTEMPTS - 1) + ["failed"]


def test_not_ready_action_eventually_fails_after_max_retries(store: Store) -> None:
    # A tab that never comes ready can't hold the action forever: after ACTION_MAX_RETRIES holds it
    # fails and rolls Bento back, surfacing a clear reason for the UI to show.
    from bento.store import ACTION_MAX_RETRIES

    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.perform_action("trash", f"gmail:{_THREAD_HEX}")
    [action] = store.pending_actions("worker@example.com")
    final = None
    for _ in range(ACTION_MAX_RETRIES):
        final = store.hold_action_not_ready(action["id"])
        if final["state"] == "queued":
            action = _rearm(store, action["id"])
    assert final is not None and final["state"] == "failed"
    assert store.pending_actions("worker@example.com") == []
    [(result,)] = store._conn.execute("SELECT result FROM actions WHERE id = ?", (action["id"],)).fetchall()
    assert "ready" in result


def test_not_ready_action_aged_past_the_window_is_failed(store: Store) -> None:
    # A tab that is never ready can't hold mail forever: once the action has been HOLDING for
    # ACTION_RETRY_WINDOW -- measured from its first hold, not from when it was created -- the next
    # hold gives up, even though it is nowhere near ACTION_MAX_RETRIES holds.
    from bento.store import ACTION_MAX_RETRIES, ACTION_RETRY_WINDOW

    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.perform_action("trash", f"gmail:{_THREAD_HEX}")
    [action] = store.pending_actions("worker@example.com")
    # The first hold starts the clock; it survives. Then backdate the holding start past the window,
    # as if the tab had stayed not-ready for over an hour of real holds.
    assert store.hold_action_not_ready(action["id"])["state"] == "queued"
    aged = (datetime.now(UTC) - ACTION_RETRY_WINDOW - timedelta(minutes=1)).isoformat()
    store._conn.execute("UPDATE actions SET held_since = ? WHERE id = ?", (aged, action["id"]))
    store._conn.commit()
    action = _rearm(store, action["id"])
    summary = store.hold_action_not_ready(action["id"])
    assert summary is not None and summary["state"] == "failed"
    [(retries,)] = store._conn.execute("SELECT retries FROM actions WHERE id = ?", (action["id"],)).fetchall()
    assert retries < ACTION_MAX_RETRIES  # it aged out, it did not run out of tries
    assert store.pending_actions("worker@example.com") == []


def test_transport_hold_does_not_age_fail_an_action_that_only_waited_on_a_tab(store: Store) -> None:
    # An action can sit queued for hours with the tab never even tried: the Messages mirror on dry_run,
    # or no Messages tab open -- a "transport hold". Aging keys on the FIRST tab hold (held_since), not
    # created_at, so such an old action survives its first hold rather than being failed the instant it
    # finally waits on a tab. This is the behaviour the aged-from-created_at window used to break.
    from bento.store import ACTION_RETRY_WINDOW

    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.perform_action("trash", f"gmail:{_THREAD_HEX}")
    [action] = store.pending_actions("worker@example.com")
    # Created well over the retry window ago, but never held yet (held_since stays '').
    old = (datetime.now(UTC) - ACTION_RETRY_WINDOW - timedelta(hours=2)).isoformat()
    store._conn.execute("UPDATE actions SET created_at = ? WHERE id = ?", (old, action["id"]))
    store._conn.commit()
    summary = store.hold_action_not_ready(action["id"])
    assert summary is not None and summary["state"] == "queued"  # survived -- not age-failed
    # The first hold stamps the clock, so the window now runs from here.
    [(held_since,)] = store._conn.execute("SELECT held_since FROM actions WHERE id = ?", (action["id"],)).fetchall()
    assert held_since


def test_held_action_returns_to_the_queue_once_its_backoff_elapses(store: Store) -> None:
    # The backoff boundary: a held action is withheld while retry_after is in the future (so a
    # not-ready tab is not re-hammered every drain) and handed out again the moment it has passed.
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.perform_action("trash", f"gmail:{_THREAD_HEX}")
    [action] = store.pending_actions("worker@example.com")
    store.hold_action_not_ready(action["id"])

    future = (datetime.now(UTC) + timedelta(seconds=30)).isoformat()
    store._conn.execute("UPDATE actions SET retry_after = ? WHERE id = ?", (future, action["id"]))
    store._conn.commit()
    assert store.pending_actions("worker@example.com") == []
    assert store.accounts_with_pending_actions() == []

    past = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
    store._conn.execute("UPDATE actions SET retry_after = ? WHERE id = ?", (past, action["id"]))
    store._conn.commit()
    assert store.accounts_with_pending_actions() == ["worker@example.com"]
    assert [a["id"] for a in store.pending_actions("worker@example.com")] == [action["id"]]


def test_inbox_read_lagging_a_trash_does_not_bring_the_thread_back(store: Store) -> None:
    # Trashed in Bento while it knew only m1; the next read lists the thread (Gmail's search lags the
    # trash) and brings m3, a row Bento has not seen. m3 must not put the thread back in the inbox.
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.perform_action("trash", f"gmail:{_THREAD_HEX}")
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m3", _EML_MSG3)])
    added, _ = store.set_inbox_truth("worker@example.com", "gmail", {"m1", "m3"}, floor="2000-01-01", remove=False)
    assert added == 0


def _age_bento_archive(store: Store) -> None:
    """Push every Bento archive/trash stamp and its action so far back that Bento no longer waits for Gmail to
    confirm it, so a complete pass has its say."""
    store._conn.execute(
        "UPDATE messages SET inbox_changed_at = '2026-01-01T00:00:00+00:00' WHERE inbox_reason LIKE 'user:%'"
    )
    store._conn.execute(
        "UPDATE actions SET created_at = '2026-01-01T00:00:01+00:00', landed_at = '2026-01-01T00:00:01+00:00'"
    )
    store._conn.commit()


def test_stale_bento_archive_yields_to_gmail_inbox_truth(store: Store) -> None:
    # Scott archived in Bento; Gmail accepted it (ok) but kept the thread in the inbox. A confirmed,
    # complete in:inbox pass that still lists it, once Bento has stopped waiting for Gmail to confirm the
    # archive, is Gmail's truth: let Gmail win and put the thread back (a2800).
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.set_inbox_truth("worker@example.com", "gmail", {"m1"}, floor="2000-01-01", remove=False)
    store.perform_action("archive", f"gmail:{_THREAD_HEX}")
    [act] = store.pending_actions("worker@example.com")
    store.complete_action(act["id"], ok=True)

    # Until then the archive is respected: the pass must not resurrect it.
    added, _ = store.set_inbox_truth("worker@example.com", "gmail", {"m1"}, floor="2000-01-01", remove=True)
    assert added == 0
    [(in_inbox, reason)] = store._conn.execute("SELECT in_inbox, inbox_reason FROM messages").fetchall()
    assert (in_inbox, reason) == (0, "user:archive")

    # Past that, Gmail's listing wins.
    _age_bento_archive(store)
    added, _ = store.set_inbox_truth("worker@example.com", "gmail", {"m1"}, floor="2000-01-01", remove=True)
    assert added == 1
    [(in_inbox, reason)] = store._conn.execute("SELECT in_inbox, inbox_reason FROM messages").fetchall()
    assert (in_inbox, reason) == (1, "inbox-truth")


def test_gmail_truth_does_not_resurrect_while_an_archive_is_in_flight(store: Store) -> None:
    # The archive is still queued for Gmail (Bento has not given up making it stick). Even past the lag
    # window, a listing pass must leave it archived rather than fight the pending action.
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.set_inbox_truth("worker@example.com", "gmail", {"m1"}, floor="2000-01-01", remove=False)
    store.perform_action("archive", f"gmail:{_THREAD_HEX}")  # leaves a 'queued' archive action
    store._conn.execute("UPDATE messages SET inbox_changed_at = '2026-01-01T00:00:00+00:00'")
    store._conn.commit()
    added, _ = store.set_inbox_truth("worker@example.com", "gmail", {"m1"}, floor="2000-01-01", remove=True)
    assert added == 0
    [(in_inbox,)] = store._conn.execute("SELECT in_inbox FROM messages").fetchall()
    assert in_inbox == 0


# --- Gmail's search index lags its Inbox label view: the Inbox VIEW is a second, add-only truth (a2862) ----

_OTHER_THREAD_HEX = "beef1234beef1234"


def _membership(store: Store, message_id: str) -> tuple[int, str]:
    """(in_inbox, inbox_reason) for one stored message."""
    row = store._conn.execute(
        "SELECT in_inbox, inbox_reason FROM messages WHERE message_id = ?", (message_id,)
    ).fetchone()
    return (int(row["in_inbox"]), str(row["inbox_reason"]))


def _gmail_other_thread(mid: str) -> IngestMessage:
    """A second Gmail thread, so a search pass can list other mail while omitting the thread under test."""
    return IngestMessage(source="gmail", source_message_id=mid, source_thread_id=_OTHER_THREAD_HEX, eml=_EML_MSG1)


def test_inbox_view_restores_a_thread_the_in_inbox_search_omits(store: Store) -> None:
    # Scott archived in Bento; Gmail answered 200 but never actually archived, and a later full in:inbox
    # SEARCH never lists the thread (Gmail's search index lags its own Inbox label view, a2862). So
    # set_inbox_truth can't bring it back -- its id is never in the seen set. But Gmail's Inbox VIEW still
    # renders the thread, which is Gmail's own word that it is in the inbox: restore it from there.
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.set_inbox_truth("worker@example.com", "gmail", {"m1"}, floor="2000-01-01", remove=False)
    store.perform_action("archive", f"gmail:{_THREAD_HEX}")
    [act] = store.pending_actions("worker@example.com")
    store.complete_action(act["id"], ok=True)
    _age_bento_archive(store)

    # A full search pass that lists only OTHER mail leaves the stranded thread out: its id is not seen,
    # so the archive guard in set_inbox_truth never fires for it.
    store.upsert_messages("worker@example.com", [_gmail_other_thread("m9")])
    store.set_inbox_truth("worker@example.com", "gmail", {"m9"}, floor="2000-01-01", remove=True)
    assert _membership(store, "gmail:m1") == (0, "user:archive")

    # Gmail's Inbox VIEW lists the thread: that IS Gmail's inbox, so bring it back.
    restored = store.restore_inbox_from_view("worker@example.com", "gmail", {f"gmail:{_THREAD_HEX}"}, "2000-01-01")
    assert restored == 1
    assert _membership(store, "gmail:m1") == (1, "inbox-view")


def test_inbox_view_restore_leaves_a_fresh_archive_alone(store: Store) -> None:
    # The Inbox VIEW scrape may have been read before Scott's archive reached Gmail, so within the lag
    # window -- and while the archive is still on its way -- the view must not undo it.
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.set_inbox_truth("worker@example.com", "gmail", {"m1"}, floor="2000-01-01", remove=False)
    store.perform_action("archive", f"gmail:{_THREAD_HEX}")  # user:archive, fresh, action in flight
    assert store.restore_inbox_from_view("worker@example.com", "gmail", {f"gmail:{_THREAD_HEX}"}, "2000-01-01") == 0
    assert _membership(store, "gmail:m1")[0] == 0


def test_search_sweep_keeps_a_thread_the_inbox_view_vouched_for(store: Store) -> None:
    # Once the Inbox VIEW has restored a thread the search omits, the next full in:inbox SEARCH pass --
    # which still omits it -- must NOT sweep it back out: the search is not the whole inbox (a2862).
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    # A blind-spotting search had dropped it (inbox_reason 'inbox-truth', out of the inbox).
    store._conn.execute("UPDATE messages SET in_inbox = 0, inbox_reason = 'inbox-truth' WHERE message_id = 'gmail:m1'")
    store._conn.commit()
    store.restore_inbox_from_view("worker@example.com", "gmail", {f"gmail:{_THREAD_HEX}"}, "2000-01-01")
    assert _membership(store, "gmail:m1") == (1, "inbox-view")

    store.upsert_messages("worker@example.com", [_gmail_other_thread("m9")])
    store.set_inbox_truth("worker@example.com", "gmail", {"m9"}, floor="2000-01-01", remove=True)
    assert _membership(store, "gmail:m1")[0] == 1  # the recent view vouch protected it from the search


def test_an_aged_inbox_view_vouch_no_longer_blocks_the_search(store: Store) -> None:
    # A thread the Inbox VIEW stops showing (Scott really archived it) keeps its last vouch only so long:
    # once that is stale, a full in:inbox SEARCH that omits it may finally sweep it out, so Bento does not
    # show archived mail forever (a2862).
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store._conn.execute("UPDATE messages SET in_inbox = 0, inbox_reason = 'inbox-truth' WHERE message_id = 'gmail:m1'")
    store._conn.commit()
    store.restore_inbox_from_view("worker@example.com", "gmail", {f"gmail:{_THREAD_HEX}"}, "2000-01-01")
    store._conn.execute(
        "UPDATE messages SET inbox_changed_at = '2026-01-01T00:00:00+00:00' WHERE inbox_reason = 'inbox-view'"
    )
    store._conn.commit()

    store.upsert_messages("worker@example.com", [_gmail_other_thread("m9")])
    store.set_inbox_truth("worker@example.com", "gmail", {"m9"}, floor="2000-01-01", remove=True)
    assert _membership(store, "gmail:m1")[0] == 0


def test_inbox_view_restore_respects_the_sync_window_floor(store: Store) -> None:
    # A thread older than the sync window is NOT restored, even when the Inbox view lists it: the floor
    # bounds the view restore exactly as it bounds the truth passes, so a stale render can't drag very old
    # mail back into the inbox (a2862).
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])  # dated 2026-12-17
    store._conn.execute("UPDATE messages SET in_inbox = 0, inbox_reason = 'inbox-truth' WHERE message_id = 'gmail:m1'")
    store._conn.commit()
    # Floor AFTER the message's date: it is outside the window, so the view may not bring it back.
    assert (
        store.restore_inbox_from_view(
            "worker@example.com", "gmail", {f"gmail:{_THREAD_HEX}"}, "2027-06-01T00:00:00+00:00"
        )
        == 0
    )
    assert _membership(store, "gmail:m1")[0] == 0
    # Within the window the same thread IS restored, confirming the floor is exactly what gated it.
    assert store.restore_inbox_from_view("worker@example.com", "gmail", {f"gmail:{_THREAD_HEX}"}, "2000-01-01") == 1
    assert _membership(store, "gmail:m1") == (1, "inbox-view")


#: A single-message thread Gmail keyed thread == message (its stored thread_id equals its message id), and
#: the NEW thread id Gmail minted when it re-keyed the thread on relabel (a2876).
_REKEY_HEX = "1a2607929b92e32a"
_REKEY_NEW_HEX = "1a2607929b92ffff"


def _gmail_single_msg(mid: str, thread: str) -> IngestMessage:
    """A Gmail message with an explicit thread id, for the re-key case where thread id and message id differ."""
    return IngestMessage(source="gmail", source_message_id=mid, source_thread_id=thread, eml=_EML_MSG1)


def test_inbox_view_restores_a_rekeyed_thread_by_its_stable_message_id(store: Store) -> None:
    # a2876: Gmail re-keys a thread's id when it is relabelled. A single-message thread Bento stored keyed by
    # its message id (thread_id == message id) was archived in Bento but is still in Gmail's Inbox; a fresh
    # #inbox render now reports the conversation under a NEW thread id, so matching the restore only on the
    # thread id misses the stored row and strands it forever. The message id survives the re-key, so the view
    # restore reaches the stored row by it.
    store.upsert_messages("worker@example.com", [_gmail_single_msg(_REKEY_HEX, _REKEY_HEX)])
    store.set_inbox_truth("worker@example.com", "gmail", {_REKEY_HEX}, floor="2000-01-01", remove=False)
    store.perform_action("archive", f"gmail:{_REKEY_HEX}")
    [act] = store.pending_actions("worker@example.com")
    store.complete_action(act["id"], ok=True)
    _age_bento_archive(store)
    assert _membership(store, f"gmail:{_REKEY_HEX}") == (0, "user:archive")

    # The view render carries Gmail's NEW thread id, which matches no stored row: thread-id matching alone
    # restores nothing.
    assert store.restore_inbox_from_view("worker@example.com", "gmail", {f"gmail:{_REKEY_NEW_HEX}"}, "2000-01-01") == 0
    assert _membership(store, f"gmail:{_REKEY_HEX}")[0] == 0

    # But the render still reports the stable message id, which does match the stored row: restore by it.
    restored = store.restore_inbox_from_view(
        "worker@example.com",
        "gmail",
        {f"gmail:{_REKEY_NEW_HEX}"},
        "2000-01-01",
        message_ids={f"gmail:{_REKEY_HEX}"},
    )
    assert restored == 1
    assert _membership(store, f"gmail:{_REKEY_HEX}") == (1, "inbox-view")


def test_inbox_view_message_id_match_still_wont_push_fresh_mail_in(store: Store) -> None:
    # a2876 guard: matching the view restore on a message id must keep the add-only arm's safety -- a
    # brand-new, never-placed row (inbox_reason 'inbox-scrape', not an archive the view can correct) is NOT
    # pushed into the inbox by a render, however the render names it, so a stale view can't surface fresh mail.
    store.upsert_messages("worker@example.com", [_gmail_single_msg(_REKEY_HEX, _REKEY_HEX)])
    assert _membership(store, f"gmail:{_REKEY_HEX}") == (0, "inbox-scrape")
    assert (
        store.restore_inbox_from_view(
            "worker@example.com", "gmail", set(), "2000-01-01", message_ids={f"gmail:{_REKEY_HEX}"}
        )
        == 0
    )
    assert _membership(store, f"gmail:{_REKEY_HEX}")[0] == 0


def test_folder_truth_beats_the_age_floor_but_a_view_render_does_not(store: Store) -> None:
    # a2876 / Mondo: a thread last touched before the sync window that Gmail's inbox still lists. Gmail's own
    # Inbox-FOLDER (fd) listing is the authoritative label index, so its truth pass restores the thread
    # regardless of age; a rendered #inbox view must NOT (a stale render can't drag old mail in), so it stays
    # floored. The two arms diverge on exactly this old, out-of-window thread.
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])  # dated 2026-12-17
    store._conn.execute("UPDATE messages SET in_inbox = 0, inbox_reason = 'inbox-truth' WHERE message_id = 'gmail:m1'")
    store._conn.commit()
    floor = "2027-06-01T00:00:00+00:00"  # after the message's date: it is outside the window

    # The rendered-view restore keeps the floor (reason is eligible, so only the floor can be gating it).
    assert store.restore_inbox_from_view("worker@example.com", "gmail", {f"gmail:{_THREAD_HEX}"}, floor) == 0
    assert _membership(store, "gmail:m1")[0] == 0
    # A floored truth add (the rendered search path) also leaves the old thread out.
    assert store.set_inbox_truth("worker@example.com", "gmail", {"m1"}, floor=floor, remove=False) == (0, 0)
    assert _membership(store, "gmail:m1")[0] == 0
    # The authoritative folder listing restores it regardless of age.
    added, _ = store.set_inbox_truth(
        "worker@example.com", "gmail", {"m1"}, floor=floor, remove=False, unfloored_adds=True
    )
    assert added == 1
    assert _membership(store, "gmail:m1") == (1, "inbox-truth")


def test_a_gmail_archive_is_not_done_until_gmail_confirms_it(store: Store) -> None:
    # Regression (a2862): queuing an archive must NOT mark it done. It stays queued, Bento hiding the
    # thread locally, until the extension reports Gmail actually applied it (complete_action ok=True).
    # The stuck thread began with an archive the old code marked done in under a second, unconfirmed.
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.set_inbox_truth("worker@example.com", "gmail", {"m1"}, floor="2000-01-01", remove=False)
    store.perform_action("archive", f"gmail:{_THREAD_HEX}")
    [(action_id, state)] = store._conn.execute("SELECT id, state FROM actions").fetchall()
    assert state == "queued"  # queued, never done on its own
    assert _membership(store, "gmail:m1")[0] == 0  # hidden locally, pending Gmail's word

    confirmed = store.complete_action(action_id, ok=True)
    assert confirmed is not None and confirmed["state"] == "done"  # done ONLY once Gmail confirms


def _messenger_inbox_row(
    store: Store, cid: str, *, unread: bool = False, ts: datetime | None = None, account: str = "me"
) -> None:
    """Insert one in-inbox Messenger bubble for thread ``messenger:<cid>`` (a2795 A01 tests)."""
    received = (ts or datetime.now(UTC)).isoformat()
    store._conn.execute(
        "INSERT INTO messages (message_id, thread_id, source, account, eml, received_at, ts_utc,"
        " in_inbox, unread) VALUES (?,?,'messenger',?,'{}',?,?,1,?)",
        (f"messenger:M{cid}_x", f"messenger:{cid}", account, received, received, 1 if unread else 0),
    )
    store._conn.commit()


def test_reconcile_messenger_inbox_sweeps_threads_absent_from_the_walk(store: Store) -> None:
    # A complete Chats-list walk saw "keep" but not "gone": "gone" was archived / moved to requests, so it
    # leaves Bento's inbox while "keep" stays (a2795 A01).
    old = datetime.now(UTC) - timedelta(days=30)
    _messenger_inbox_row(store, "keep", ts=old)
    _messenger_inbox_row(store, "gone", ts=old)
    swept = store.reconcile_inbox_from_walk("me", "messenger", {"messenger:keep"})
    assert swept == ["messenger:gone"]
    membership = dict(store._conn.execute("SELECT thread_id, in_inbox FROM messages").fetchall())
    assert membership == {"messenger:keep": 1, "messenger:gone": 0}


def test_reconcile_messenger_inbox_guards_unread_recent_row_and_recent_action(store: Store) -> None:
    # None of these three are in the walk, yet each is protected: unread, a row drawn in the last ten
    # minutes, or an action taken in the last ten minutes. A momentary gap must not sweep a live thread.
    old = datetime.now(UTC) - timedelta(days=30)
    now = datetime.now(UTC).isoformat()
    _messenger_inbox_row(store, "unread", unread=True, ts=old)
    _messenger_inbox_row(store, "recent", ts=datetime.now(UTC))
    _messenger_inbox_row(store, "acted", ts=old)
    store._conn.execute(
        "INSERT INTO actions (action, thread_id, account, state, created_at, updated_at)"
        " VALUES ('archive', 'messenger:acted', 'me', 'queued', ?, ?)",
        (now, now),
    )
    store._conn.commit()
    assert store.reconcile_inbox_from_walk("me", "messenger", {"messenger:other"}) == []
    assert all(v == 1 for (v,) in store._conn.execute("SELECT in_inbox FROM messages").fetchall())


def test_messenger_sweep_high_water_refuses_a_shrunk_walk(store: Store) -> None:
    # The A01 guard bug: two walks a minute apart (144 then 56) both swept because the high-water count was a
    # per-tab in-memory counter, so a second tab's partial walk compared against its own 0. The high-water now
    # lives in the store: a later 56-walk is below 144-5 and is refused (a2795 A01).
    old = datetime.now(UTC) - timedelta(days=30)
    for i in range(200):
        _messenger_inbox_row(store, f"c{i}", ts=old)
    # Establish the bar at 144 via two agreeing walks (confirm_gap_min=0 skips the install wait here).
    store.sweep_if_authoritative("me", "messenger", {f"messenger:c{i}" for i in range(144)}, confirm_gap_min=0)
    r1 = store.sweep_if_authoritative("me", "messenger", {f"messenger:c{i}" for i in range(144)}, confirm_gap_min=0)
    assert r1["applied"] is True
    assert r1["high_water"] == 144
    assert r1["removed"] == 56  # c144..c199 dropped; c0..c143 kept
    r2 = store.sweep_if_authoritative("me", "messenger", {f"messenger:c{i}" for i in range(56)})
    assert r2["applied"] is False
    assert r2["removed"] == 0
    assert r2["high_water"] == 144  # the bar is unchanged by a refused walk
    # A walk within the margin is accepted and raises the bar.
    r3 = store.sweep_if_authoritative("me", "messenger", {f"messenger:c{i}" for i in range(160)})
    assert r3["applied"] is True
    assert r3["high_water"] == 160


def test_messenger_sweep_waits_for_two_agreeing_walks_before_the_first_sweep(store: Store) -> None:
    # First-walk gap (a2795 A01): with no bar yet, a single complete walk must NOT sweep -- a half-rendered
    # first walk would otherwise be trusted. The first walk only records a candidate; the sweep waits for a
    # second complete walk >= 10 minutes later that agrees within the margin.
    old = datetime.now(UTC) - timedelta(days=30)
    for i in range(60):
        _messenger_inbox_row(store, f"c{i}", ts=old)
    seen = {f"messenger:c{i}" for i in range(50)}
    r1 = store.sweep_if_authoritative("me", "messenger", seen)
    assert r1["applied"] is False  # recorded as a candidate, nothing swept
    r2 = store.sweep_if_authoritative("me", "messenger", seen)
    assert r2["applied"] is False  # a second walk too soon is still refused
    assert all(v == 1 for (v,) in store._conn.execute("SELECT in_inbox FROM messages").fetchall())
    # Age the candidate past the confirm gap; a second agreeing walk now sweeps and sets the bar.
    store._conn.execute(
        "UPDATE inbox_sweep_state SET candidate_at = ? WHERE source = 'messenger'",
        ((datetime.now(UTC) - timedelta(minutes=11)).isoformat(),),
    )
    store._conn.commit()
    r3 = store.sweep_if_authoritative("me", "messenger", seen)
    assert r3["applied"] is True
    assert r3["high_water"] == 50
    assert r3["removed"] == 10  # c50..c59 dropped


def test_reconcile_messenger_inbox_floored_reaches_only_what_the_walk_covered(store: Store) -> None:
    # The walk's floor bounds the sweep: a chat deleted BELOW the floor (older than the deepest row the walk
    # drew) is left alone, while a gone chat at or above it is dropped. A deeper walk (lower floor) reaches an
    # old deleted chat the shallow top-of-list floor never covered -- the a2884 fix for chats Scott deleted on
    # Messenger that were older than the recent window.
    nov = datetime(2026, 11, 1, tzinfo=UTC)
    dec = datetime(2026, 12, 20, tzinfo=UTC)
    _messenger_inbox_row(store, "keep", ts=dec)
    _messenger_inbox_row(store, "gone_recent", ts=dec)
    _messenger_inbox_row(store, "gone_old", ts=nov)
    floor = datetime(2026, 12, 1, tzinfo=UTC).isoformat()  # between the two gone chats
    swept = store.reconcile_inbox_from_walk("me", "messenger", {"messenger:keep"}, floor=floor)
    assert swept == ["messenger:gone_recent"]
    membership = dict(store._conn.execute("SELECT thread_id, in_inbox FROM messages").fetchall())
    assert membership == {"messenger:keep": 1, "messenger:gone_recent": 0, "messenger:gone_old": 1}
    # A deeper floor now reaches the old chat too.
    deep = datetime(2026, 10, 1, tzinfo=UTC).isoformat()
    assert store.reconcile_inbox_from_walk("me", "messenger", {"messenger:keep"}, floor=deep) == ["messenger:gone_old"]


def test_reconcile_messenger_inbox_stamps_gone_at_source(store: Store) -> None:
    # A swept chat carries the recoverable reason 'gone-at-source' (never deleted), so it can come back (a2884).
    old = datetime.now(UTC) - timedelta(days=30)
    _messenger_inbox_row(store, "gone", ts=old)
    store.reconcile_inbox_from_walk("me", "messenger", {"messenger:other"})
    reason = store._conn.execute("SELECT inbox_reason FROM messages WHERE thread_id = 'messenger:gone'").fetchone()[0]
    assert reason == "gone-at-source"


def test_messenger_sweep_floored_sweeps_on_the_first_walk(store: Store) -> None:
    # With a floor the removal is bounded to what the walk covered, so a single honest walk sweeps at once -- no
    # two-walk candidate wait, which never let a first walk drop a long-deleted chat (a2884). A shrunk floored
    # walk is still refused by the cross-tab high-water guard.
    old = datetime.now(UTC) - timedelta(days=30)
    for i in range(20):
        _messenger_inbox_row(store, f"c{i}", ts=old)
    floor = (datetime.now(UTC) - timedelta(days=60)).isoformat()
    r = store.sweep_if_authoritative("me", "messenger", {f"messenger:c{i}" for i in range(15)}, floor=floor)
    assert r["applied"] is True
    assert r["removed"] == 5  # c15..c19, on the FIRST walk
    assert r["high_water"] == 15
    r2 = store.sweep_if_authoritative("me", "messenger", {f"messenger:c{i}" for i in range(5)}, floor=floor)
    assert r2["applied"] is False  # 5 is below 15 - margin(5): a shrunk walk never sweeps
    assert r2["skipped"] == "below high-water"


def test_messenger_sweep_complete_walk_sweeps_every_unseen_thread_at_any_age(store: Store) -> None:
    # A COMPLETE walk reached the list's bottom, so it is authoritative over the whole list: it sweeps an unseen
    # chat OLDER than any chat still in the list, which a floored walk (bounded to its deepest drawn row) would
    # miss. This is Prime's live case -- a short, fully-drawn Chats list (7 chats) that must still drop the stale
    # "Events" chats Scott deleted months ago (a2884). It sweeps on the FIRST walk, with no floor and no two-walk wait.
    recent = datetime.now(UTC) - timedelta(days=1)
    stale = datetime(2026, 10, 1, tzinfo=UTC)  # older than anything still in Chats
    for i in range(7):
        _messenger_inbox_row(store, f"keep{i}", ts=recent)
    _messenger_inbox_row(store, "events1", ts=stale)
    _messenger_inbox_row(store, "events2", ts=stale)
    seen = {f"messenger:keep{i}" for i in range(7)}
    r = store.sweep_if_authoritative("me", "messenger", seen, complete=True)
    assert r["applied"] is True
    assert sorted(r["swept"]) == ["messenger:events1", "messenger:events2"]  # both stale chats, on the first walk
    membership = dict(store._conn.execute("SELECT thread_id, in_inbox FROM messages").fetchall())
    assert membership["messenger:events1"] == 0
    assert membership["messenger:events2"] == 0
    assert all(membership[f"messenger:keep{i}"] == 1 for i in range(7))
    # A later, much smaller "complete" read is still refused by the cross-tab high-water guard.
    r2 = store.sweep_if_authoritative("me", "messenger", {"messenger:keep0"}, complete=True)
    assert r2["applied"] is False
    assert r2["skipped"] == "below high-water"


def _messenger_archived_row(
    store: Store, cid: str, *, archived_at: str, ts: datetime | None = None, account: str = "me", request: str = ""
) -> None:
    """Insert one out-of-inbox, Bento-archived Messenger row for thread ``messenger:<cid>`` (a2884)."""
    received = (ts or datetime.now(UTC)).isoformat()
    store._conn.execute(
        "INSERT INTO messages (message_id, thread_id, source, account, eml, received_at, ts_utc,"
        " in_inbox, archived_at, request) VALUES (?,?,'messenger',?,'{}',?,?,0,?,?)",
        (f"messenger:M{cid}_x", f"messenger:{cid}", account, received, received, archived_at, request),
    )
    store._conn.commit()


def _messenger_action(
    store: Store, cid: str, *, state: str, updated_at: str, action: str = "archive", account: str = "me"
) -> None:
    store._conn.execute(
        "INSERT INTO actions (action, thread_id, account, state, landed_at, settled_at, created_at, updated_at)"
        " VALUES (?,?,?,?,?,?,?,?)",
        (action, f"messenger:{cid}", account, state, *[updated_at if state == "done" else ""] * 2, *[updated_at] * 2),
    )
    store._conn.commit()


def test_bring_back_messenger_places_returns_a_mirrored_archive_back_in_chats(store: Store) -> None:
    # Michael Ellek: archived in Bento (the archive reached Messenger), then he replied, so Messenger moved the
    # chat back to Chats. Its presence in the walk is the platform's word that it belongs in the inbox again, so
    # Bento brings it back -- the placement truth LinkedIn's places sweep already follows (a2884).
    hour_ago = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
    _messenger_archived_row(store, "ellek", archived_at=hour_ago)
    _messenger_action(store, "ellek", state="done", updated_at=hour_ago)  # the archive reached Messenger
    assert store.bring_back_places("me", "messenger", {"messenger:ellek"}, "messenger:inbox") == ["messenger:ellek"]
    row = store._conn.execute("SELECT in_inbox, archived_at, inbox_reason FROM messages").fetchone()
    assert (row["in_inbox"], row["archived_at"], row["inbox_reason"]) == (1, "", "messenger:inbox")


def test_bring_back_messenger_places_leaves_a_local_only_archive_alone(store: Store) -> None:
    # Chris Campbell: archived in Bento but the archive never reached Messenger (state 'local'), so the chat
    # never left Chats. Its being there is NOT Messenger moving it back -- that is a2893's to replay, not this
    # one's to resurrect, so a2884 leaves it archived.
    hour_ago = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
    _messenger_archived_row(store, "campbell", archived_at=hour_ago)
    _messenger_action(store, "campbell", state="local", updated_at=hour_ago)
    assert store.bring_back_places("me", "messenger", {"messenger:campbell"}, "messenger:inbox") == []
    assert store._conn.execute("SELECT in_inbox FROM messages").fetchone()[0] == 0


def test_bring_back_messenger_places_respects_the_user_action_grace(store: Store) -> None:
    # A mirrored archive is past grace, but a fresh archive is still on its way: don't fight Scott's own change,
    # even though the chat is back in the walk (a2884).
    hour_ago = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
    _messenger_archived_row(store, "fresh", archived_at=hour_ago)
    _messenger_action(store, "fresh", state="done", updated_at=hour_ago)
    _messenger_action(store, "fresh", state="queued", updated_at=datetime.now(UTC).isoformat())
    assert store.bring_back_places("me", "messenger", {"messenger:fresh"}, "messenger:inbox") == []
    assert store._conn.execute("SELECT MAX(in_inbox) FROM messages").fetchone()[0] == 0


def test_messenger_sweep_brings_back_and_sweeps_in_one_authoritative_walk(store: Store) -> None:
    # One floored walk both returns a mirrored archive that is back in Chats AND drops a chat gone at the source.
    old = datetime.now(UTC) - timedelta(days=30)
    hour_ago = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
    _messenger_inbox_row(store, "keep", ts=old)
    _messenger_inbox_row(store, "gone", ts=old)
    _messenger_archived_row(store, "ellek", archived_at=hour_ago, ts=old)
    _messenger_action(store, "ellek", state="done", updated_at=hour_ago)
    floor = (datetime.now(UTC) - timedelta(days=60)).isoformat()
    r = store.sweep_if_authoritative("me", "messenger", {"messenger:keep", "messenger:ellek"}, floor=floor)
    assert r["applied"] is True
    assert r["back"] == 1
    assert r["removed"] == 1
    membership = dict(store._conn.execute("SELECT thread_id, in_inbox FROM messages").fetchall())
    assert membership == {"messenger:keep": 1, "messenger:gone": 0, "messenger:ellek": 1}


def _messenger_row_full(store: Store, cid: str, mid: str, *, date_raw: str, ts_iso: str, account: str = "me") -> None:
    """Insert one in-inbox Messenger row with a specific date_raw + ts (a2795 M15 sort tests)."""
    store._conn.execute(
        "INSERT INTO messages (message_id, thread_id, source, account, eml, received_at, ts_utc, date_raw, in_inbox)"
        " VALUES (?,?,'messenger',?,'{}',?,?,?,1)",
        (f"messenger:{mid}", f"messenger:{cid}", account, ts_iso, ts_iso, date_raw),
    )
    store._conn.commit()


def _one_thread(store: Store, thread_id: str) -> ThreadRow:
    [row] = [r for r in store.list_threads(source="messenger") if r.thread_id == thread_id]
    return row


def test_thread_sort_ignores_a_coarse_list_time_over_a_precise_bubble(store: Store) -> None:
    # M15: a coarse "1w" L row (a local-midnight placeholder) must not override a precise bubble whose time
    # falls inside that window. The thread sorts and shows by the bubble's real time, not the coarse one.
    _messenger_row_full(store, "t1", "Lt1", date_raw="1w", ts_iso="2026-12-22T05:00:00+00:00")
    _messenger_row_full(
        store, "t1", "Mt1_a", date_raw="December 17, 2026, 11:54 PM", ts_iso="2026-12-18T04:54:00+00:00"
    )
    assert _one_thread(store, "messenger:t1").timestamp == "2026-12-18T04:54:00+00:00"


def test_thread_sort_keeps_a_coarse_list_time_when_there_is_no_bubble(store: Store) -> None:
    # A never-opened, preview-only thread (coarse L, no bubble) still uses the coarse time to place it.
    _messenger_row_full(store, "t2", "Lt2", date_raw="1w", ts_iso="2026-12-22T05:00:00+00:00")
    assert _one_thread(store, "messenger:t2").timestamp == "2026-12-22T05:00:00+00:00"


def test_thread_sort_lets_a_precise_list_time_win(store: Store) -> None:
    # A precise "5m" L preview newer than every bubble still bumps the thread to the top (A05 preserved).
    _messenger_row_full(
        store, "t3", "Mt3_a", date_raw="December 17, 2026, 11:54 PM", ts_iso="2026-12-18T04:54:00+00:00"
    )
    _messenger_row_full(store, "t3", "Lt3", date_raw="5m", ts_iso="2026-12-29T20:00:00+00:00")
    assert _one_thread(store, "messenger:t3").timestamp == "2026-12-29T20:00:00+00:00"


def test_reconcile_messenger_inbox_empty_set_is_a_no_op(store: Store) -> None:
    # An empty authoritative set must never empty the inbox (a failed/short walk is refused upstream, but
    # the store guards it too).
    _messenger_inbox_row(store, "keep")
    assert store.reconcile_inbox_from_walk("me", "messenger", set()) == []
    assert [v for (v,) in store._conn.execute("SELECT in_inbox FROM messages").fetchall()] == [1]


def test_stale_category_on_an_out_of_inbox_message_clears_the_tab(store: Store) -> None:
    # An older message of the thread sat in Updates; a newer one arrives and is in Primary, so the older
    # one leaves the inbox. category-truth only (un)links in-inbox rows, so the stale Updates label on the
    # out-of-inbox older message would strand the whole thread on the Updates tab. The inbox-truth pass
    # strips inbox-only labels (actions AND categories) from non-inbox rows, so the tab follows Gmail (a2800).
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.set_inbox_truth("worker@example.com", "gmail", {"m1"}, floor="2000-01-01", remove=True)
    store.set_category_truth("worker@example.com", "gmail", "Category/Updates", {"m1"}, floor="2000-01-01")
    assert "Category/Updates" in [lbl.path for lbl in store.labels_for_thread(f"gmail:{_THREAD_HEX}")]

    # A newer reply arrives; the complete read lists it (Primary) and no longer lists m1.
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m3", _EML_MSG3)])
    store.set_inbox_truth("worker@example.com", "gmail", {"m3"}, floor="2000-01-01", remove=True)
    store.set_category_truth("worker@example.com", "gmail", "Category/Updates", set(), floor="2000-01-01")

    # m3 is in the inbox, m1 is not, and the thread carries no non-primary category: it is Primary now.
    membership = dict(store._conn.execute("SELECT message_id, in_inbox FROM messages").fetchall())
    assert membership == {"gmail:m1": 0, "gmail:m3": 1}
    assert "Category/Updates" not in [lbl.path for lbl in store.labels_for_thread(f"gmail:{_THREAD_HEX}")]


def test_archived_view_is_out_of_the_inbox_and_not_trash(store: Store) -> None:
    from bento.eml import IngestMessage

    store.upsert_messages(
        "you@example.com",
        [
            IngestMessage(
                source="gmail",
                from_address="a@example.com",
                subject="Kept",
                source_message_id="a1",
                source_thread_id="ta",
            ),
            IngestMessage(
                source="gmail",
                from_address="b@example.com",
                subject="Binned",
                source_message_id="b1",
                source_thread_id="tb",
            ),
        ],
    )
    [kept, binned] = [
        r["thread_id"] for r in store._conn.execute("SELECT thread_id FROM messages ORDER BY subject DESC")
    ]
    store.perform_action("trash", binned)
    titles = [t.subject for t in store.list_threads(view="archived", accounts=["you@example.com"])]
    assert titles == ["Kept"]
    assert kept


def test_spam_drops_from_inbox_adds_the_spam_label_and_rolls_back(store: Store) -> None:
    from bento.eml import IngestMessage

    store.upsert_messages(
        "you@example.com",
        [
            IngestMessage(
                source="gmail",
                from_address="a@example.com",
                subject="Kept",
                source_message_id="a1",
                source_thread_id="ta",
            ),
            IngestMessage(
                source="gmail",
                from_address="b@example.com",
                subject="Spammy",
                source_message_id="b1",
                source_thread_id="tb",
            ),
        ],
    )
    # Put both in the inbox so the drop is observable.
    store._conn.execute("UPDATE messages SET in_inbox = 1")
    store._conn.commit()
    spammy = store._conn.execute("SELECT thread_id FROM messages WHERE subject = 'Spammy'").fetchone()["thread_id"]

    def spam_label_rows() -> int:
        return store._conn.execute(
            "SELECT COUNT(*) FROM message_labels ml JOIN labels l ON l.id = ml.label_id"
            " JOIN messages m ON m.message_id = ml.message_id WHERE l.path = 'Spam' AND m.thread_id = ?",
            (spammy,),
        ).fetchone()[0]

    summary = store.perform_action("spam", spammy)
    assert summary is not None and summary["action"] == "spam"
    # The reported thread leaves the inbox and carries the reserved Spam folder label.
    assert [t.subject for t in store.list_threads(inbox_only=True, accounts=["you@example.com"])] == ["Kept"]
    assert spam_label_rows() >= 1

    # Gmail refusing it to the end rolls it fully back: inbox membership restored, Spam label removed.
    from bento.store import ACTION_MAX_ATTEMPTS

    [aid] = [r["id"] for r in store._conn.execute("SELECT id FROM actions WHERE action = 'spam'")]
    for _ in range(ACTION_MAX_ATTEMPTS):
        store.pending_actions("you@example.com")
        store.complete_action(aid, ok=False)
    assert sorted(t.subject for t in store.list_threads(inbox_only=True, accounts=["you@example.com"])) == [
        "Kept",
        "Spammy",
    ]
    assert spam_label_rows() == 0


def test_mail_the_account_sent_lands_in_its_sent_folder(store: Store) -> None:
    from bento.eml import IngestMessage

    store.upsert_messages(
        "you@example.com",
        [
            IngestMessage(
                source="gmail",
                from_address="You@Example.com",
                subject="Mine",
                source_message_id="s1",
                source_thread_id="t1",
            ),
            IngestMessage(
                source="gmail",
                from_address="ann@example.com",
                subject="Theirs",
                source_message_id="s2",
                source_thread_id="t1",
            ),
        ],
    )
    assert store.label_own_mail_sent("you@example.com") == 1
    assert store.label_own_mail_sent("you@example.com") == 0  # already there
    sent = store._conn.execute(
        "SELECT m.subject FROM messages m JOIN message_labels ml ON ml.message_id = m.message_id"
        " JOIN labels l ON l.id = ml.label_id WHERE l.path = 'Sent'"
    ).fetchall()
    assert [r["subject"] for r in sent] == ["Mine"]


_DRAFTS_FLOOR = "2000-01-01T00:00:00+00:00"


def _labelled(store: Store, path: str) -> list[str]:
    """The subjects carrying the reserved label at ``path``, for a folder assertion."""
    rows = store._conn.execute(
        "SELECT m.subject FROM messages m JOIN message_labels ml ON ml.message_id = m.message_id"
        " JOIN labels l ON l.id = ml.label_id WHERE l.path = ? ORDER BY m.subject",
        (path,),
    ).fetchall()
    return [r["subject"] for r in rows]


def test_drafts_truth_fills_the_drafts_folder_and_keeps_them_out_of_sent(store: Store) -> None:
    from bento.eml import IngestMessage

    # A draft and a genuinely sent message, both from the account's own address, plus a draft the
    # account later discarded in Gmail (still in Bento until the truth pass drops it).
    store.upsert_messages(
        "you@example.com",
        [
            IngestMessage(
                source="gmail",
                from_address="you@example.com",
                subject="Draft one",
                source_message_id="d1",
                source_thread_id="d1",
            ),
            IngestMessage(
                source="gmail",
                from_address="you@example.com",
                subject="Really sent",
                source_message_id="s1",
                source_thread_id="s1",
            ),
            IngestMessage(
                source="gmail",
                from_address="you@example.com",
                subject="Discarded",
                source_message_id="d2",
                source_thread_id="d2",
            ),
        ],
    )
    # A complete in:draft read: d1 and d2 are the account's drafts right now.
    assert store.set_drafts_truth("you@example.com", "gmail", {"d1", "d2"}, floor=_DRAFTS_FLOOR) == (2, 0)
    assert _labelled(store, "Drafts") == ["Discarded", "Draft one"]
    # The own-mail sweep puts sent mail in Sent but never a draft (it carries the Drafts label).
    assert store.label_own_mail_sent("you@example.com") == 1
    assert _labelled(store, "Sent") == ["Really sent"]
    # The next sweep: d2 was discarded in Gmail, so a complete read lists only d1 -> d2 leaves Drafts.
    assert store.set_drafts_truth("you@example.com", "gmail", {"d1"}, floor=_DRAFTS_FLOOR) == (0, 1)
    assert _labelled(store, "Drafts") == ["Draft one"]


def _own_mail(store: Store, *hex_ids: str, minutes_ago: int = 60, thread: str = "a1") -> None:
    ts = (datetime.now(UTC) - timedelta(minutes=minutes_ago)).timestamp()
    store.upsert_messages(
        "you@example.com",
        [
            IngestMessage(
                source="gmail",
                from_address="You@example.com",
                subject=h,
                source_message_id=h,
                source_thread_id=thread,
                ts=ts,
            )
            for h in hex_ids
        ],
    )
    store.label_own_mail_sent("you@example.com")


def _ghosts(store: Store, floor: str | None = None) -> list[tuple[str, bool]]:
    return [(g["id"], g["draft"]) for g in store.gmail_ghost_candidates("you@example.com", floor)]


def test_a_draft_that_left_gmail_is_never_sent_and_goes_once_gmail_confirms(store: Store) -> None:
    me = "you@example.com"
    _own_mail(store, "d1", "d2")
    store.set_drafts_truth(me, "gmail", {"d1", "d2"}, floor=_DRAFTS_FLOOR)
    store.set_drafts_truth(me, "gmail", set(), floor=_DRAFTS_FLOOR)  # one discarded, one sent under its own id
    assert store.label_own_mail_sent(me) == 0
    assert _labelled(store, "Sent") == []
    assert sorted(_ghosts(store)) == [("d1", True), ("d2", True)]
    store.note_gmail_shown(["d2"])
    assert store.label_own_mail_sent(me) == 1
    assert _labelled(store, "Sent") == ["d2"]
    assert store.remove_gmail_ghosts(me, ["d1", "d2"]) == 1  # d2 is mail, whatever the request says
    assert [m.subject for m in store.get_thread("gmail:a1").messages] == ["d2"]


def test_a_draft_that_comes_back_is_a_draft_again(store: Store) -> None:
    _own_mail(store, "d1")
    for seen in ({"d1"}, set(), {"d1"}):
        store.set_drafts_truth("you@example.com", "gmail", seen, floor=_DRAFTS_FLOOR)
    assert _ghosts(store) == [] and _labelled(store, "Drafts") == ["d1"]


def test_only_his_own_recent_unseen_mail_is_ever_in_question(store: Store) -> None:
    me, day = "you@example.com", 24 * 60
    _own_mail(store, "ab")  # what the row reader left behind: labelled Sent, no other mark
    _own_mail(store, "c1", minutes_ago=5)  # Gmail's search may not list it yet
    _own_mail(store, "c2", minutes_ago=29 * day + 60)  # Gmail may have emptied it from Trash by itself
    _own_mail(store, "c3")
    store.note_gmail_shown(["c3"])
    other = IngestMessage(source="gmail", from_address="ann@example.com", source_message_id="c4", source_thread_id="a1")
    unread = IngestMessage(source="gmail", from_address=me, subject="no Gmail id")
    store.upsert_messages(me, [other, unread])
    assert _ghosts(store) == [("ab", False)]
    assert _ghosts(store, floor=datetime.now(UTC).isoformat()) == []  # outside what the reads cover
    assert store.remove_gmail_ghosts(me, ["ab", "c1", "c2", "c3", "c4"]) == 1
    assert store.remove_gmail_ghosts("ann@example.com", ["c3"]) == 0


def test_set_drafts_truth_pulls_a_draft_back_out_of_sent(store: Store) -> None:
    from bento.eml import IngestMessage

    # A draft that reached Sent before the drafts sweep ran (e.g. an older row, or a race): the
    # complete drafts read claims it and strips Sent, so it is never in both folders.
    store.upsert_messages(
        "you@example.com",
        [
            IngestMessage(
                source="gmail",
                from_address="you@example.com",
                subject="Draft",
                source_message_id="d1",
                source_thread_id="d1",
            )
        ],
    )
    assert store.label_own_mail_sent("you@example.com") == 1  # wrongly in Sent first
    assert _labelled(store, "Sent") == ["Draft"]
    store.set_drafts_truth("you@example.com", "gmail", {"d1"}, floor=_DRAFTS_FLOOR)
    assert _labelled(store, "Drafts") == ["Draft"]
    assert _labelled(store, "Sent") == []


def test_set_drafts_truth_never_strips_another_accounts_sent(store: Store) -> None:
    from bento.eml import IngestMessage

    # One account's genuinely sent message, labelled Sent.
    store.upsert_messages(
        "ann@example.com",
        [
            IngestMessage(
                source="gmail",
                from_address="ann@example.com",
                subject="Ann sent",
                source_message_id="a1",
                source_thread_id="a1",
            )
        ],
    )
    assert store.label_own_mail_sent("ann@example.com") == 1
    # Another account's drafts read that (maliciously or by a bug) names Ann's message id must NOT
    # pull Ann's message out of Sent: the Sent deletion is scoped to the requesting account.
    store.set_drafts_truth("you@example.com", "gmail", {"a1"}, floor=_DRAFTS_FLOOR)
    assert _labelled(store, "Sent") == ["Ann sent"]


def test_set_drafts_truth_is_a_noop_without_a_floor(store: Store) -> None:
    from bento.eml import IngestMessage

    store.upsert_messages(
        "you@example.com",
        [
            IngestMessage(
                source="gmail",
                from_address="you@example.com",
                subject="Draft",
                source_message_id="d1",
                source_thread_id="d1",
            )
        ],
    )
    assert store.set_drafts_truth("you@example.com", "gmail", {"d1"}, floor=None) == (0, 0)
    assert _labelled(store, "Drafts") == []


def test_action_handed_out_with_no_report_is_queued_again(store: Store) -> None:
    # The browser closed after taking the action and before reporting it: past the report timeout
    # the action counts as a failed try and goes back in the queue.
    from bento.store import ACTION_REPORT_TIMEOUT

    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m1", _EML_MSG1)])
    store.perform_action("trash", f"gmail:{_THREAD_HEX}")
    [action] = store.pending_actions("worker@example.com")
    assert store.accounts_with_pending_actions() == []
    handed_out = (datetime.now(UTC) - ACTION_REPORT_TIMEOUT - timedelta(minutes=1)).isoformat()
    store._conn.execute("UPDATE actions SET updated_at = ? WHERE id = ?", (handed_out, action["id"]))
    store._conn.commit()
    assert store.accounts_with_pending_actions() == ["worker@example.com"]
    assert [a["id"] for a in store.pending_actions("worker@example.com")] == [action["id"]]


def test_complete_thread_is_not_flagged_for_enumeration(store: Store) -> None:
    # All three messages present (each its own source) -> nothing to enumerate.
    store.upsert_messages(
        "worker@example.com",
        [_gmail_eml_msg("m1", _EML_MSG1), _gmail_eml_msg("m2", _EML_MSG2), _gmail_eml_msg("m3", _EML_MSG3)],
    )
    assert store.threads_needing_enumeration("worker@example.com", limit=50) == []


# A calendar-only invite: valid source the om view can fetch, but with no text/plain or text/html part,
# so every fetch parses to an empty body -- the shape that drove the empty-body retry loop.
_EML_NO_BODY = (
    "From: Calendar Invite <cal@example.com>\r\n"
    "To: worker@example.com\r\n"
    "Subject: Invitation: sync\r\n"
    "Message-ID: <nobody@example.com>\r\n"
    "Content-Type: text/calendar; method=REQUEST\r\n"
    "\r\n"
)


def test_empty_body_fetch_backs_off_the_worklist(store: Store) -> None:
    # A message whose source yields no usable body every time: without a cap it is re-handed-out every
    # cycle (the empty-body retry loop). After _BODY_MISS_LIMIT misses it backs off the worklist.
    from bento.store import _BODY_MISS_LIMIT

    store.upsert_messages(
        "worker@example.com",
        [IngestMessage(source="gmail", source_message_id="nobody", source_thread_id=_THREAD_HEX)],
    )
    assert "gmail:nobody" in {b["message_id"] for b in store.messages_needing_body("worker@example.com", limit=50)}

    for _ in range(_BODY_MISS_LIMIT):
        assert store.set_message_body("gmail:nobody", _EML_NO_BODY) is False  # parses, but no body -> rejected

    # Past the miss cap the row is dropped from the worklist, so it stops being re-requested forever.
    assert "gmail:nobody" not in {b["message_id"] for b in store.messages_needing_body("worker@example.com", limit=50)}


def _files_only_eml(*names: str, message_id: str = "<photos@example.com>") -> str:
    mail = EmailMessage()
    mail["From"], mail["To"], mail["Subject"] = "Ann <ann@example.com>", "worker@example.com", "Photos"
    mail["Message-ID"] = message_id
    mail.make_mixed()
    for name in names:
        # How a phone sends them: each photo has a Content-ID, though no text refers to it.
        mail.add_attachment(
            b"jpeg", maintype="image", subtype="jpeg", filename=name, disposition="inline", cid=f"<{name}>"
        )
    return mail.as_string()


def test_mail_with_files_but_no_text_is_kept_with_its_files(store: Store) -> None:
    store.upsert_messages(
        "worker@example.com",
        [IngestMessage(source="gmail", source_message_id="pics", source_thread_id=_THREAD_HEX, subject="Photos")],
    )
    eml = _files_only_eml("one.jpg", "two.jpg")
    assert store.set_message_body("gmail:pics", eml)
    [message] = store.get_thread(f"gmail:{_THREAD_HEX}").messages
    assert [f.name for f in list_attachments(message.eml)] == ["one.jpg", "two.jpg"]
    assert (message.from_address, message.to, message.body_text) == ("ann@example.com", "worker@example.com", "")
    # Its empty text is the whole truth: it isn't asked for again, and isn't counted as missing.
    assert store.messages_needing_body("worker@example.com") == []
    assert store.accounts_needing_body() == []
    assert {k: store.body_backfill_stats()[k] for k in ("needing", "stuck")} == {"needing": 0, "stuck": 0}
    # When the source turns out to be another message's, this one is asked for again like any other.
    store.upsert_messages(
        "worker@example.com", [IngestMessage(source="gmail", source_message_id="own", source_thread_id=_THREAD_HEX)]
    )
    assert store.set_message_body("gmail:own", eml)
    assert [b["message_id"] for b in store.messages_needing_body("worker@example.com")] == ["gmail:pics"]


def test_a_read_without_text_never_blanks_the_text_bento_has(store: Store) -> None:
    row = IngestMessage(source="gmail", source_message_id="m1", source_thread_id=_THREAD_HEX, body_text="The words")
    store.upsert_messages("worker@example.com", [row])
    assert store.set_message_body("gmail:m1", _files_only_eml("one.jpg"))
    assert store.get_thread(f"gmail:{_THREAD_HEX}").messages[0].body_text == "The words"


def test_mail_given_up_on_is_asked_for_once_more_after_the_upgrade(tmp_path: Path) -> None:
    from bento.store import _BODY_MISS_LIMIT

    path = tmp_path / "old.db"
    old = Store(path)
    old.upsert_messages(
        "worker@example.com", [IngestMessage(source="gmail", source_message_id="pics", source_thread_id=_THREAD_HEX)]
    )
    old._conn.execute("DROP TRIGGER history_deleted")  # which that version did not have either
    old._conn.execute("DROP INDEX idx_messages_bodiless")
    old._conn.execute("ALTER TABLE messages DROP COLUMN files_only")  # as an earlier version left it
    old._conn.execute("UPDATE messages SET body_misses = ?", (_BODY_MISS_LIMIT,))
    old._conn.commit()
    old.close()
    for expected in (1, 0):  # given up on again, it stays so on the next start
        store = Store(path)
        assert len(store.messages_needing_body("worker@example.com")) == expected
        for _ in range(_BODY_MISS_LIMIT):
            store.note_body_miss("gmail:pics")
        store.close()


def test_note_body_miss_backs_off_an_unfetchable_row(store: Store) -> None:
    # Rows the extension attempted but could not fetch at all (no 2xx source) are counted via
    # note_body_miss; once a row has missed _BODY_MISS_LIMIT times it leaves the worklist too.
    from bento.store import _BODY_MISS_LIMIT

    store.upsert_messages(
        "worker@example.com",
        [IngestMessage(source="gmail", source_message_id="gone", source_thread_id=_THREAD_HEX)],
    )
    for _ in range(_BODY_MISS_LIMIT):
        store.note_body_miss("gmail:gone")
    assert "gmail:gone" not in {b["message_id"] for b in store.messages_needing_body("worker@example.com", limit=50)}


def test_threads_needing_enumeration_reports_want_and_have(store: Store) -> None:
    # The flagged thread carries its shortfall so the extension knows how many messages to wait for
    # before reading, and the server log can show want vs have. We hold m1 and m3; m3's chain implies 3.
    store.upsert_messages(
        "worker@example.com",
        [_gmail_eml_msg("m1", _EML_MSG1), _gmail_eml_msg("m3", _EML_MSG3)],
    )
    pending = store.threads_needing_enumeration("worker@example.com", limit=50)
    assert len(pending) == 1
    assert pending[0]["thread_hex"] == _THREAD_HEX
    assert pending[0]["want"] == 3
    assert pending[0]["have"] == 2


def test_body_backfill_stats_counts_needing_and_stuck(store: Store) -> None:
    from bento.store import _BODY_MISS_LIMIT

    store.upsert_messages(
        "worker@example.com",
        [
            _gmail_eml_msg("done", _EML_MSG1),  # has a real body
            IngestMessage(source="gmail", source_message_id="pending", source_thread_id=_THREAD_HEX),  # needs one
            IngestMessage(source="gmail", source_message_id="stuck", source_thread_id=_THREAD_HEX),  # backed off
        ],
    )
    store._conn.execute("UPDATE messages SET body_misses = ? WHERE message_id = 'gmail:stuck'", (_BODY_MISS_LIMIT,))
    store._conn.commit()
    stats = store.body_backfill_stats()
    assert stats["with_body"] >= 1
    assert stats["needing"] == 1  # only 'pending' is still eligible
    assert stats["stuck"] == 1  # 'stuck' has backed off the worklist


def test_backfilled_sender_comes_from_source_and_owner_renders_me(store: Store) -> None:
    # The list row for a reply carries the conversation's displayed sender, not the reply's author.
    # Ingest Casey's own reply with a WRONG list sender, then backfill its real source: the eml's From
    # must win, and because it is the mailbox's own address the detail view renders it as "me".
    store.upsert_messages(
        "worker@example.com",
        [
            IngestMessage(
                source="gmail",
                source_message_id="s2",
                source_thread_id=_THREAD_HEX,
                from_name="Rae",
                from_address="rae@example.net",
            )
        ],
    )
    assert store.set_message_body("gmail:s2", _EML_MSG2) is True
    msg = store.get_thread(f"gmail:{_THREAD_HEX}").messages[0]
    assert msg.from_address == "worker@example.com"  # the source's From won over the list value
    assert msg.from_name == "me"  # the owner's own message renders as "me"


def test_real_source_timestamp_survives_a_thin_list_rescrape(store: Store) -> None:
    # A real Date header gives msg 1 a precise UTC time. A later inbox list re-scrape of the same row
    # carries no source and only a locale date string; it must NOT overwrite the header timestamp with
    # the round-minute display parse (the live regression).
    store.upsert_messages(
        "worker@example.com",
        [_gmail_eml_msg("m1", _EML_MSG1)],
    )
    before = store.get_thread(f"gmail:{_THREAD_HEX}").messages[0].timestamp
    assert before == "2026-12-17T12:55:58+00:00"
    store.upsert_messages(
        "worker@example.com",
        [
            IngestMessage(
                source="gmail", source_message_id="m1", source_thread_id=_THREAD_HEX, date="Dec 17, 2026, 7:55 AM"
            )
        ],
    )
    after = store.get_thread(f"gmail:{_THREAD_HEX}").messages[0].timestamp
    assert after == before  # the header-derived timestamp is not clobbered by the display-date re-scrape


def test_ensure_first_message_rows_adds_the_thread_hex(store: Store) -> None:
    # A short thread we hold only the latest reply of: Gmail's thread hex IS the first message's id, so
    # the server-side shortcut adds that row with no DOM read, and the backfill then fills it.
    store.upsert_messages(
        "worker@example.com",
        [_gmail_eml_msg("m3", _EML_MSG3)],  # latest reply; its References imply a 3-message thread
    )
    assert store.threads_needing_enumeration("worker@example.com", limit=50) != []  # short
    assert store.ensure_first_message_rows() == 1  # the first message (== thread hex) was missing
    # The thread-hex row now exists and is on the body worklist to be filled.
    worklist = {b["message_id"] for b in store.messages_needing_body("worker@example.com", limit=50)}
    assert f"gmail:{_THREAD_HEX}" in worklist
    # Idempotent: a second pass adds nothing now the first message is held.
    assert store.ensure_first_message_rows() == 0


def _gmail_real_row(store: Store, account: str, thread: str, mid: str, *, ts: str, in_inbox: int = 0) -> str:
    """Insert one real (bodied, dated) Gmail message and return its stored message id."""
    message_id = f"gmail:{mid}"
    store._conn.execute(
        "INSERT INTO messages (message_id, thread_id, source, account, from_address, subject,"
        " body_text, eml, received_at, ts_utc, in_inbox) VALUES (?,?,'gmail',?,?,?,?,'{}',?,?,?)",
        (message_id, f"gmail:{thread}", account, "a@example.com", "Hello", "hi", ts, ts, in_inbox),
    )
    store._conn.commit()
    return message_id


def _gmail_stub_row(store: Store, account: str, thread: str, *, received: str) -> None:
    """Insert the dateless 'first email missing' placeholder for ``thread`` (message_id == thread id,
    no ts_utc, no content, only a recent ingest time) -- the a2864 data shape."""
    store._conn.execute(
        "INSERT INTO messages (message_id, thread_id, source, account, from_address, subject,"
        " body_text, eml, received_at, ts_utc, in_inbox) VALUES (?,?,'gmail',?,'','','','{}',?,'',0)",
        (f"gmail:{thread}", f"gmail:{thread}", account, received),
    )
    store._conn.commit()


def test_folder_count_equals_list_over_every_folder_with_stubs(store: Store) -> None:
    # a2864: a dateless placeholder row (ingested now, no ts_utc) made count_threads window on its ingest
    # time, so an old Starred thread counted (4) though its list was empty. The count and its list must
    # share one predicate and treat the stub as timeless, for EVERY folder -- not just Starred.
    acct = "worker@example.com"
    now = datetime.now(UTC)
    recent = (now - timedelta(days=5)).isoformat()
    old = (now - timedelta(days=800)).isoformat()
    cutoff = (now - timedelta(days=90)).isoformat()

    # In-window thread: a recent real message. Out-of-window thread: an old real message plus a dateless
    # stub (the bug's shape). Stub-only thread: nothing real at all. Only the recent thread is "recent".
    recent_real = _gmail_real_row(store, acct, "recentthread", "r1", ts=recent, in_inbox=1)
    old_real = _gmail_real_row(store, acct, "oldthread", "o1", ts=old)
    _gmail_stub_row(store, acct, "oldthread", received=recent)
    _gmail_stub_row(store, acct, "stubonly", received=recent)

    user_label = store.create_label("Customers", color="#f00")
    folders: dict[str, int | None] = {
        "allmail": None,
        "starred": store.label_id_by_path("Starred"),
        "sent": store.label_id_by_path("Sent"),
        "spam": store.label_id_by_path("Spam"),
        "trash": store.label_id_by_path("Trash"),
        "customers": user_label.id,
    }
    # Both real messages carry every label, so each folder holds exactly the same two real threads.
    for message_id in (recent_real, old_real):
        store.set_message_labels(message_id, [lid for lid in folders.values() if lid is not None], [])

    for name, label_id in folders.items():
        count = store.count_threads(CountScope(since=cutoff, accounts=[acct], label_id=label_id))
        listed = store.list_threads(since=cutoff, accounts=[acct], label_id=label_id)
        assert count == len(listed), f"folder {name}: count {count} != list {len(listed)}"
        # The old-but-stubbed thread must be in neither; only the genuinely recent one survives.
        assert count == 1, f"folder {name}: expected only the recent thread, got {count}"
        assert all(row.thread_id != "gmail:oldthread" for row in listed)

    # The inbox view (inbox_only) is no different: the stub must not float its thread back in.
    assert store.count_threads(CountScope(inbox_only=True, since=cutoff, accounts=[acct])) == len(
        store.list_threads(inbox_only=True, since=cutoff, accounts=[acct])
    )


def test_a_gmail_row_waiting_for_its_source_is_not_shown(store: Store) -> None:
    # Added from its id alone, the row has only an ingest time. It must not count as a message, nor date
    # an old thread as if it had just arrived (a2821). Once its source fills it in, it shows.
    store.upsert_messages("worker@example.com", [_gmail_eml_msg("m3", _EML_MSG3)])
    before = store.list_threads()[0]
    assert store.ensure_first_message_rows() == 1
    after = store.list_threads()[0]
    assert (after.message_count, after.timestamp, after.from_name) == (1, before.timestamp, before.from_name)
    detail = store.get_thread(f"gmail:{_THREAD_HEX}")
    assert (detail.message_count, len(detail.messages)) == (1, 1)
    assert store.set_message_body(f"gmail:{_THREAD_HEX}", _EML_MSG1) is True
    assert store.list_threads()[0].message_count == 2
    assert len(store.get_thread(f"gmail:{_THREAD_HEX}").messages) == 2


def test_ensure_first_message_rows_skips_threads_that_hold_their_first(store: Store) -> None:
    # We already hold the first message (keyed on the thread hex) plus the latest; only a middle reply is
    # missing. The shortcut adds nothing -- the first message is present -- leaving the middle to the
    # print-view enumeration.
    store.upsert_messages(
        "worker@example.com",
        [_gmail_eml_msg(_THREAD_HEX, _EML_MSG1), _gmail_eml_msg("m3", _EML_MSG3)],
    )
    assert store.ensure_first_message_rows() == 0


# ---- account approval and deletion ------------------------------------------


def _approve(store: Store, address: str) -> int:
    """Detect ``address`` and approve it the way the Settings button does."""
    store.upsert_account("gmail", address)
    account = store.get_account(address)
    assert account is not None
    store.update_account(account.id, status="approved", enabled=True)
    return account.id


def test_new_account_is_pending_disabled_and_hidden(store: Store) -> None:
    store.upsert_account("slack", "T0STRAY", "Slack")
    account = store.get_account("T0STRAY")
    assert account is not None
    assert account.status == "pending"
    assert not account.enabled
    assert not store.is_account_enabled("T0STRAY")
    assert store.list_accounts() == []
    assert [a.address for a in store.list_accounts(status="pending")] == ["T0STRAY"]
    assert "T0STRAY" not in store.enabled_account_addresses()


def test_unknown_account_is_not_enabled(store: Store) -> None:
    assert not store.is_account_enabled("nobody@example.com")


def test_approved_account_is_listed_and_enabled(store: Store) -> None:
    _approve(store, "you@example.com")
    assert [a.address for a in store.list_accounts()] == ["you@example.com"]
    assert store.list_accounts(status="pending") == []
    assert store.is_account_enabled("you@example.com")
    assert store.enabled_account_addresses() == ["you@example.com"]


def test_dismissed_account_stays_dismissed_on_redetect(store: Store) -> None:
    store.upsert_account("gmail", "stray@example.com")
    account = store.get_account("stray@example.com")
    assert account is not None
    store.update_account(account.id, status="dismissed", enabled=False)
    store.upsert_account("gmail", "stray@example.com")
    again = store.get_account("stray@example.com")
    assert again is not None
    assert again.status == "dismissed"
    assert not store.is_account_enabled("stray@example.com")
    assert store.list_accounts(status="pending") == []


def test_existing_accounts_migrate_as_approved(tmp_path: Path) -> None:
    db = tmp_path / "old.db"
    conn = sqlite3.connect(db)
    conn.execute(
        "CREATE TABLE accounts (id INTEGER PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'gmail',"
        " address TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL DEFAULT '',"
        " color TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1)"
    )
    conn.execute("INSERT INTO accounts (address) VALUES ('you@example.com')")
    conn.commit()
    conn.close()
    s = Store(str(db))
    try:
        assert [a.status for a in s.list_accounts()] == ["approved"]
        assert s.is_account_enabled("you@example.com")
    finally:
        s.close()


def _table_counts(store: Store, address: str) -> dict[str, int]:
    """Rows each table holds for ``address`` -- directly, or through its messages and threads."""
    queries = {
        "messages": ("SELECT COUNT(*) FROM messages WHERE account = ?", (address,)),
        "message_labels": (
            "SELECT COUNT(*) FROM message_labels WHERE message_id IN"
            " (SELECT message_id FROM messages WHERE account = ?)",
            (address,),
        ),
        "messages_fts": (
            "SELECT COUNT(*) FROM messages_fts WHERE message_id IN (SELECT message_id FROM messages WHERE account = ?)",
            (address,),
        ),
        "snoozes": (
            "SELECT COUNT(*) FROM snoozes WHERE thread_id IN (SELECT thread_id FROM messages WHERE account = ?)",
            (address,),
        ),
        "enum_attempts": (
            "SELECT COUNT(*) FROM enum_attempts WHERE thread_id IN (SELECT thread_id FROM messages WHERE account = ?)",
            (address,),
        ),
        "actions": ("SELECT COUNT(*) FROM actions WHERE account = ?", (address,)),
        "drafts": ("SELECT COUNT(*) FROM drafts WHERE account = ?", (address,)),
        "gmail_drafts": ("SELECT COUNT(*) FROM gmail_drafts WHERE account = ?", (address,)),
        "label_mirror_log": ("SELECT COUNT(*) FROM label_mirror_log WHERE account = ?", (address,)),
        "label_sources": ("SELECT COUNT(*) FROM label_sources WHERE account = ?", (address,)),
        "accounts": ("SELECT COUNT(*) FROM accounts WHERE address = ?", (address,)),
    }
    return {table: store._conn.execute(sql, params).fetchone()[0] for table, (sql, params) in queries.items()}


def _fill_account(store: Store, address: str, thread: str, label_id: int) -> None:
    """Give ``address`` one row in every table an account owns."""
    _approve(store, address)
    _, threads, _ = store.upsert_messages(address, [_msg(subject="Hello", source_thread_id=thread)])
    (thread_id,) = threads
    (message_id,) = [
        r["message_id"] for r in store._conn.execute("SELECT message_id FROM messages WHERE account = ?", (address,))
    ]
    store.set_message_labels(message_id, [label_id], [])
    store.snooze_thread(thread_id, (datetime.now(UTC) + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%S"))
    reply = store.create_draft(address, "gmail", "reply", thread_id, thread, subject="Re: Hello", body="Hi")
    store.copy_draft_to_gmail(reply["id"])
    now = datetime.now(UTC).isoformat()
    store._conn.execute("INSERT INTO enum_attempts (thread_id, tried_at) VALUES (?, ?)", (thread_id, now))
    # The snooze above queued this account's one action row (a Gmail snooze).
    store._conn.execute(
        "INSERT INTO label_mirror_log (account, thread_id, at) VALUES (?, ?, ?)", (address, thread_id, now)
    )
    store._conn.execute(
        "INSERT INTO label_sources (label_id, source, account, source_label_id) VALUES (?, 'gmail', ?, ?)",
        (label_id, address, f"src-{thread}"),
    )
    store._conn.commit()


def test_delete_account_removes_its_rows_and_spares_others(store: Store) -> None:
    label = store.create_label("Customers")
    _fill_account(store, "gone@example.com", "TGONE", label.id)
    _fill_account(store, "kept@example.com", "TKEPT", label.id)
    assert set(_table_counts(store, "gone@example.com").values()) == {1}
    kept_before = _table_counts(store, "kept@example.com")
    assert set(kept_before.values()) == {1}

    gone = store.get_account("gone@example.com")
    assert gone is not None
    removed = store.delete_account(gone.id)
    assert removed is not None
    assert removed["messages"] == 1
    assert removed["accounts"] == 1

    assert store.get_account("gone@example.com") is None
    # Count what is left by message/thread id directly, now the account's messages are gone.
    left = store._conn.execute(
        "SELECT (SELECT COUNT(*) FROM message_labels), (SELECT COUNT(*) FROM messages_fts),"
        " (SELECT COUNT(*) FROM snoozes), (SELECT COUNT(*) FROM enum_attempts)"
    ).fetchone()
    assert tuple(left) == (1, 1, 1, 1)
    assert set(_table_counts(store, "gone@example.com").values()) == {0}
    assert _table_counts(store, "kept@example.com") == kept_before
    assert store.list_labels()  # Bento-owned labels survive


def test_delete_unknown_account_is_none(store: Store) -> None:
    assert store.delete_account(999) is None


# ---- relabel: manual label changes mirrored to Gmail ------------------------

_RH = "worker@example.com"


def _relabel_setup(store: Store) -> dict[str, int]:
    """Two Gmail messages in one thread and three labels: two Gmail labels of this account, one
    Bento-only. Returns the label ids by path."""
    store.upsert_messages(_RH, [_gmail_eml_msg("m1", _EML_MSG1), _gmail_eml_msg("m3", _EML_MSG3)])
    ids = {}
    for path in ("Customers/Acme", "Projects/RHEL"):
        ids[path] = store.find_or_create_source_label(SourceLabel("gmail", path, path.rsplit("/", 1)[-1], path), _RH).id
    ids["Bento only"] = store.create_label("Bento only").id
    return ids


def _relabels(store: Store) -> list[dict]:
    rows = store._conn.execute("SELECT state, undo FROM actions WHERE action = 'relabel' ORDER BY id").fetchall()
    return [{"state": r["state"], "undo": json.loads(r["undo"])} for r in rows]


def test_relabel_queued_on_add_and_merged_per_thread(store: Store) -> None:
    ids = _relabel_setup(store)
    store.set_message_labels("gmail:m1", [ids["Projects/RHEL"]], [])
    store.set_message_labels("gmail:m3", [ids["Projects/RHEL"]], [])
    [action] = _relabels(store)
    assert action["state"] == "queued"
    assert action["undo"] == {"added_labels": {"Projects/RHEL": ["gmail:m1", "gmail:m3"]}, "removed_labels": {}}


def test_set_thread_labels_tags_every_message_in_one_call(store: Store) -> None:
    # One thread-level call labels every message of the thread and returns each message's ids; it
    # mirrors to Gmail as the SAME single merged relabel action the per-message loop produced above.
    ids = _relabel_setup(store)
    thread_id = f"gmail:{_THREAD_HEX}"
    result = store.set_thread_labels(thread_id, [ids["Projects/RHEL"]], [])
    assert result == {"gmail:m1": [ids["Projects/RHEL"]], "gmail:m3": [ids["Projects/RHEL"]]}
    assert "Projects/RHEL" in _paths_on(store, "gmail:m1")
    assert "Projects/RHEL" in _paths_on(store, "gmail:m3")
    [action] = _relabels(store)
    assert action["state"] == "queued"
    assert action["undo"] == {"added_labels": {"Projects/RHEL": ["gmail:m1", "gmail:m3"]}, "removed_labels": {}}


def test_set_thread_labels_unknown_thread_is_none(store: Store) -> None:
    _relabel_setup(store)
    assert store.set_thread_labels("gmail:nosuchthread", [1], []) is None
    assert _relabels(store) == []  # nothing queued for a thread that does not exist


def test_set_thread_labels_strips_triage_across_the_whole_thread(store: Store) -> None:
    # Scott's rule rides the thread-level call too: filing the thread under a customer label clears
    # @Action on EVERY message it was on, and queues ONE delabel carrying both messages.
    _relabel_setup(store)
    customer_path = "organizations/Customers/Acme"
    customer = store.find_or_create_source_label(SourceLabel("gmail", customer_path, "Acme", customer_path), _RH)
    action_label = store.find_or_create_source_label(SourceLabel("gmail", "@Action", "@Action", "@Action"), _RH)
    store._conn.execute("INSERT INTO message_labels (message_id, label_id) VALUES ('gmail:m1', ?)", (action_label.id,))
    store._conn.execute("INSERT INTO message_labels (message_id, label_id) VALUES ('gmail:m3', ?)", (action_label.id,))
    store._conn.commit()
    store.set_thread_labels(f"gmail:{_THREAD_HEX}", [customer.id], [])
    assert "@Action" not in _paths_on(store, "gmail:m1")
    assert "@Action" not in _paths_on(store, "gmail:m3")
    delabels = store._conn.execute("SELECT undo FROM actions WHERE action = 'delabel' ORDER BY id").fetchall()
    assert len(delabels) == 1  # one merged delabel for the whole thread, not one per message
    assert json.loads(delabels[0]["undo"]) == {"removed_action_labels": {"@Action": ["gmail:m1", "gmail:m3"]}}


def test_undo_of_a_removed_customer_label_restores_it_and_keeps_the_triage_labels(store: Store) -> None:
    # Putting Acme back is no new filing, so @Action beside it stays, in Bento and in Gmail (a2905).
    _relabel_setup(store)
    path = "organizations/Customers/Acme"
    acme = store.find_or_create_source_label(SourceLabel("gmail", path, "Acme", path), _RH).id
    action = store.find_or_create_source_label(SourceLabel("gmail", "@Action", "@Action", "@Action"), _RH).id
    thread_id = f"gmail:{_THREAD_HEX}"
    store.set_thread_labels(thread_id, [acme], [])
    store.set_thread_labels(thread_id, [action], [])
    store.set_thread_labels(thread_id, [], [acme])
    store.set_thread_labels(thread_id, [acme, action], [], restore=True)
    for message_id in ("gmail:m1", "gmail:m3"):
        assert {path, "@Action"} <= set(_paths_on(store, message_id))
    assert store._conn.execute("SELECT COUNT(*) FROM actions WHERE action = 'delabel'").fetchone()[0] == 0


def test_set_thread_labels_batch_applies_every_thread_and_reports_unknown(store: Store) -> None:
    # The Move-to Undo restores several conversations in ONE request, the server applying them in one
    # transaction. The batch labels every listed thread and returns each thread's per-message result in
    # item order; an unknown thread is reported as None without failing the rest.
    ids = _relabel_setup(store)
    rhel = ids["Projects/RHEL"]
    # A second Gmail thread, distinct from the m1/m3 thread (its own Message-ID, so nothing merges).
    store.upsert_messages(
        _RH, [IngestMessage(source="gmail", source_message_id="n1", source_thread_id=_OTHER_THREAD_HEX, eml=_EML_MSG2)]
    )
    thread_a = f"gmail:{_THREAD_HEX}"
    thread_b = f"gmail:{_OTHER_THREAD_HEX}"
    results = store.set_thread_labels_batch(
        [(thread_a, [rhel], []), ("gmail:nosuchthread", [rhel], []), (thread_b, [rhel], [])]
    )
    assert [tid for tid, _ in results] == [thread_a, "gmail:nosuchthread", thread_b]  # item order kept
    assert results[0][1] == {"gmail:m1": [rhel], "gmail:m3": [rhel]}
    assert results[1][1] is None  # unknown thread reported, not fatal
    assert results[2][1] == {"gmail:n1": [rhel]}
    # Both real threads actually carry the label afterwards -- the unknown one in the middle did not abort.
    assert "Projects/RHEL" in _paths_on(store, "gmail:m1")
    assert "Projects/RHEL" in _paths_on(store, "gmail:n1")


def test_set_thread_labels_batch_restore_keeps_triage_labels(store: Store) -> None:
    # restore flows through the batch: putting a customer label back across conversations is no new filing,
    # so the @-labels beside it stay (the single-thread a2905 rule, applied batched for the Undo).
    _relabel_setup(store)
    path = "organizations/Customers/Acme"
    acme = store.find_or_create_source_label(SourceLabel("gmail", path, "Acme", path), _RH).id
    action = store.find_or_create_source_label(SourceLabel("gmail", "@Action", "@Action", "@Action"), _RH).id
    thread_id = f"gmail:{_THREAD_HEX}"
    store.set_thread_labels(thread_id, [acme], [])
    store.set_thread_labels(thread_id, [action], [])
    store.set_thread_labels(thread_id, [], [acme])
    store.set_thread_labels_batch([(thread_id, [acme, action], [])], restore=True)
    for message_id in ("gmail:m1", "gmail:m3"):
        assert {path, "@Action"} <= set(_paths_on(store, message_id))
    assert store._conn.execute("SELECT COUNT(*) FROM actions WHERE action = 'delabel'").fetchone()[0] == 0


def test_relabel_queued_on_remove(store: Store) -> None:
    ids = _relabel_setup(store)
    store.set_message_labels("gmail:m1", [ids["Projects/RHEL"]], [])
    [first] = store.pending_actions(_RH)  # handed out: the removal gets an action of its own
    store.complete_action(first["id"], ok=True)
    store.set_message_labels("gmail:m1", [], [ids["Projects/RHEL"]])
    assert _relabels(store)[-1] == {
        "state": "queued",
        "undo": {"added_labels": {}, "removed_labels": {"Projects/RHEL": ["gmail:m1"]}},
    }


def test_relabel_add_then_remove_cancels_out(store: Store) -> None:
    ids = _relabel_setup(store)
    store.set_message_labels("gmail:m1", [ids["Projects/RHEL"]], [])
    store.set_message_labels("gmail:m1", [], [ids["Projects/RHEL"]])
    [action] = _relabels(store)
    assert action["state"] == "done"
    assert store.pending_actions(_RH) == []


def test_relabel_skips_bento_only_and_other_account_labels(store: Store) -> None:
    ids = _relabel_setup(store)
    other = store.find_or_create_source_label(
        SourceLabel("gmail", "Personal", "Personal", "Personal"), "me@example.com"
    )
    store.set_message_labels("gmail:m1", [ids["Bento only"], other.id], [])
    assert _relabels(store) == []
    assert store.pending_actions(_RH) == []


def test_labels_for_account_flags_bento_only_labels(store: Store) -> None:
    ids = _relabel_setup(store)
    # Apply the Bento-only label to a message in this account so it joins the account's label tree.
    store.set_message_labels("gmail:m1", [ids["Bento only"]], [])
    flags = {label.path: label.local_only for label in store.labels_for_account(_RH)}
    # A Gmail-sourced label mirrors to Gmail (not local-only); the Bento-created one never will.
    assert flags["Customers/Acme"] is False
    assert flags["Projects/RHEL"] is False
    assert flags["Bento only"] is True


def test_labels_for_account_badge_counts_only_unread_conversations(store: Store) -> None:
    # The nav label badge counts UNREAD conversations, Gmail-style (a2882): the list still shows every
    # thread carrying the label, but a read one drops off the badge.
    store.upsert_messages(
        _RH,
        [
            IngestMessage(source="gmail", source_message_id="u1", source_thread_id="TU", subject="u", unread=True),
            IngestMessage(source="gmail", source_message_id="r1", source_thread_id="TR", subject="r", unread=False),
        ],
    )
    work = store.find_or_create_source_label(SourceLabel("gmail", "WorkLbl", "WorkLbl", "WorkLbl"), _RH).id
    assert store.set_message_labels("gmail:u1", [work], []) is not None
    assert store.set_message_labels("gmail:r1", [work], []) is not None
    counts = {label.path: label.count for label in store.labels_for_account(_RH)}
    assert counts["WorkLbl"] == 1  # only the unread thread lights the badge


def test_tried_and_unresolved_label_is_mirror_pending_and_not_queued(store: Store) -> None:
    ids = _relabel_setup(store)
    store.set_message_labels("gmail:m1", [ids["Projects/RHEL"], ids["Bento only"]], [])
    # Hand the label to the extension to resolve; it stamps gmail_id_tried_at but, with no mail
    # carrying an empty Gmail label, the search finds no id -- tried and couldn't.
    store.gmail_labels_to_learn(_RH)
    pending = {label.path: label.mirror_pending for label in store.labels_for_account(_RH)}
    assert pending["Projects/RHEL"] is True
    assert pending["Customers/Acme"] is True
    assert pending["Bento only"] is False

    # Applying a tried-and-unresolved label does not queue a mirror that would fail three times.
    before = len(_relabels(store))
    store.set_message_labels("gmail:m3", [ids["Customers/Acme"]], [])
    assert len(_relabels(store)) == before


def test_relabel_pending_payload_and_label_id_cache(store: Store) -> None:
    ids = _relabel_setup(store)
    store.set_message_labels("gmail:m1", [ids["Projects/RHEL"]], [])
    store.set_message_labels("gmail:m3", [ids["Customers/Acme"]], [])
    [action] = store.pending_actions(_RH)
    assert action["action"] == "relabel"
    assert action["add_labels"] == ["Customers/Acme", "Projects/RHEL"]
    assert action["remove_labels"] == []
    assert action["remove_labels_dry_run"] is False
    assert action["label_ids"] == {}
    assert action["gmail_messages"] == {_THREAD_HEX: ["m1", "m3"]}

    store.record_gmail_label_ids(action["id"], {"Projects/RHEL": "^x_10", "Customers/Acme": "not-an-id"})
    store.complete_action(action["id"], ok=True)
    store.set_message_labels("gmail:m1", [], [ids["Projects/RHEL"]])
    [again] = store.pending_actions(_RH)
    assert again["remove_labels"] == ["Projects/RHEL"]
    assert again["label_ids"] == {"Projects/RHEL": "^x_10"}
    # The id is cached per account: another account's row for the same path stays unknown.
    store.find_or_create_source_label(SourceLabel("gmail", "Projects/RHEL", "RHEL", "Projects/RHEL"), "me@example.com")
    unknown = store._conn.execute(
        "SELECT gmail_label_id FROM label_sources WHERE account = 'me@example.com'"
    ).fetchone()["gmail_label_id"]
    assert unknown is None


def test_failed_relabel_rolls_back_both_directions(store: Store) -> None:
    from bento.store import ACTION_MAX_ATTEMPTS

    ids = _relabel_setup(store)
    store.set_message_labels("gmail:m1", [ids["Customers/Acme"]], [])
    first = store.pending_actions(_RH)[0]
    store.complete_action(first["id"], ok=True)
    # One change: add Projects/RHEL, drop Customers/Acme.
    store.set_message_labels("gmail:m1", [ids["Projects/RHEL"]], [ids["Customers/Acme"]])
    for _ in range(ACTION_MAX_ATTEMPTS):
        [action] = store.pending_actions(_RH)
        store.complete_action(action["id"], ok=False, error="Gmail label id unknown for Projects/RHEL")
    assert _relabels(store)[-1]["state"] == "failed"
    assert {label.path for label in store.labels_for_message("gmail:m1")} == {"Customers/Acme"}


# ---- snooze / unsnooze mirrored to Gmail ------------------------------------


def _snooze_actions(store: Store) -> list[tuple[str, str]]:
    rows = store._conn.execute(
        "SELECT action, state FROM actions WHERE action IN ('snooze', 'unsnooze') ORDER BY id"
    ).fetchall()
    return [(str(r["action"]), str(r["state"])) for r in rows]


def test_move_to_inbox_is_queued_to_gmail_and_no_sweep_undoes_it_meanwhile(store: Store) -> None:
    me, floor = "you@example.com", "1970-01-01T00:00:00+00:00"
    tid, other = _inbox(store, "a1"), _inbox(store, "a2")
    kept = {str(r[0]) for r in store._conn.execute("SELECT message_id FROM messages WHERE thread_id = ?", (other,))}

    def inbox() -> set[str]:
        return {t.thread_id for t in store.list_threads(inbox_only=True)}

    store.perform_action("archive", tid)
    store._conn.execute("UPDATE actions SET state = 'done', created_at = '2020-01-01', updated_at = '2020-01-01'")
    store._conn.commit()
    moved = store.perform_action("unarchive", tid)
    assert moved is not None and moved["state"] == "queued" and moved["gmail_thread_ids"] == ["a1"]
    assert tid in inbox()
    # A complete read that predates the change doesn't list the thread. It stays while the change is on its way.
    store.set_inbox_truth(me, "gmail", kept, floor=floor)
    assert inbox() == {tid, other}
    # Once it is long done, Gmail's inbox is the truth again.
    store._conn.execute("UPDATE actions SET state = 'done', updated_at = '2020-01-01' WHERE action = 'unarchive'")
    store._conn.commit()
    store.set_inbox_truth(me, "gmail", kept, floor=floor)
    assert inbox() == {other}


def test_a_move_to_inbox_gmail_refuses_goes_back_to_archived(store: Store) -> None:
    tid = _inbox(store, "a1")
    store.perform_action("archive", tid)
    moved = store.perform_action("unarchive", tid)
    assert moved is not None
    undo = json.loads(store._conn.execute("SELECT undo FROM actions WHERE id = ?", (moved["id"],)).fetchone()[0])
    with store._lock:
        store._rollback_locked(undo)
    assert store.list_threads(inbox_only=True) == []


def test_snooze_queued_with_wake_time_and_latest_message(store: Store) -> None:
    store.upsert_messages(_RH, [_gmail_eml_msg("m1", _EML_MSG1), _gmail_eml_msg("m3", _EML_MSG3)])
    assert store.snooze_thread(f"gmail:{_THREAD_HEX}", "2099-01-04T08:00:00-05:00")
    [action] = store.pending_actions(_RH)
    assert action["action"] == "snooze"
    assert action["wake_at"] == "2099-01-04T13:00:00+00:00"
    assert action["wake_ms"] == int(datetime(2099, 1, 4, 13, tzinfo=UTC).timestamp() * 1000)
    assert action["gmail_thread_ids"] == [_THREAD_HEX]
    newest = store._conn.execute(
        "SELECT message_id FROM messages ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) DESC LIMIT 1"
    ).fetchone()["message_id"]
    assert action["gmail_latest_message"] == newest.removeprefix("gmail:")


def test_unsnooze_queued_after_snooze_reached_gmail(store: Store) -> None:
    store.upsert_messages(_RH, [_gmail_eml_msg("m1", _EML_MSG1)])
    tid = f"gmail:{_THREAD_HEX}"
    store.snooze_thread(tid, "2099-01-04T08:00:00+00:00")
    [snooze] = store.pending_actions(_RH)
    store.complete_action(snooze["id"], ok=True)
    assert store.unsnooze_thread(tid)
    [action] = store.pending_actions(_RH)
    assert action["action"] == "unsnooze"
    assert "wake_ms" not in action


def test_queued_snooze_is_superseded_and_cancels_with_unsnooze(store: Store) -> None:
    store.upsert_messages(_RH, [_gmail_eml_msg("m1", _EML_MSG1)])
    tid = f"gmail:{_THREAD_HEX}"
    store.snooze_thread(tid, "2099-01-04T08:00:00+00:00")
    store.snooze_thread(tid, "2099-01-05T08:00:00+00:00")
    assert _snooze_actions(store) == [("snooze", "done"), ("snooze", "queued")]
    # Gmail never got either snooze, so unsnoozing now has nothing to send.
    store.unsnooze_thread(tid)
    assert store.pending_actions(_RH) == []


def test_non_gmail_snooze_stays_local(store: Store) -> None:
    store.upsert_messages("", [_msg(subject="A", source_thread_id="T1")])
    store._conn.execute("UPDATE messages SET thread_id = 'slack:C1'")  # a Slack conversation
    store._conn.commit()
    assert store.snooze_thread("slack:C1", "2099-01-04T08:00:00+00:00")
    assert _snooze_actions(store) == []


def test_failed_snooze_rolls_back_to_the_earlier_snooze(store: Store) -> None:
    from bento.store import ACTION_MAX_ATTEMPTS

    store.upsert_messages(_RH, [_gmail_eml_msg("m1", _EML_MSG1)])
    tid = f"gmail:{_THREAD_HEX}"
    store.snooze_thread(tid, "2099-01-04T08:00:00+00:00")
    store.complete_action(store.pending_actions(_RH)[0]["id"], ok=True)
    store.snooze_thread(tid, "2099-02-01T08:00:00+00:00")
    for _ in range(ACTION_MAX_ATTEMPTS):
        [action] = store.pending_actions(_RH)
        store.complete_action(action["id"], ok=False, error="Gmail answered 400")
    assert store.snoozed_until(tid) == "2099-01-04T08:00:00+00:00"


def test_failed_unsnooze_restores_the_snooze(store: Store) -> None:
    from bento.store import ACTION_MAX_ATTEMPTS

    store.upsert_messages(_RH, [_gmail_eml_msg("m1", _EML_MSG1)])
    tid = f"gmail:{_THREAD_HEX}"
    store.snooze_thread(tid, "2099-01-04T08:00:00+00:00")
    store.complete_action(store.pending_actions(_RH)[0]["id"], ok=True)
    store.unsnooze_thread(tid)
    assert store.snoozed_until(tid) == ""
    for _ in range(ACTION_MAX_ATTEMPTS):
        [action] = store.pending_actions(_RH)
        store.complete_action(action["id"], ok=False, error="Gmail answered 400")
    assert store.snoozed_until(tid) == "2099-01-04T08:00:00+00:00"


def test_failed_first_snooze_unsnoozes(store: Store) -> None:
    from bento.store import ACTION_MAX_ATTEMPTS

    store.upsert_messages(_RH, [_gmail_eml_msg("m1", _EML_MSG1)])
    tid = f"gmail:{_THREAD_HEX}"
    store.snooze_thread(tid, "2099-01-04T08:00:00+00:00")
    for _ in range(ACTION_MAX_ATTEMPTS):
        [action] = store.pending_actions(_RH)
        store.complete_action(action["id"], ok=False, error="Gmail answered 400")
    assert store.snoozed_until(tid) == ""


# ---- snooze archives at the source; a due or early wake unarchives there (a2896) --------------


def _chat_inbox(store: Store, thread_id: str, source: str) -> str:
    """Seed one chat-source conversation (slack/messenger/linkedin/messages) in the inbox, keyed by a
    source-prefixed Bento thread id so perform_action's source locators find it."""
    store.upsert_messages("", [_msg(subject=f"Hi {thread_id}", source_thread_id="X")])
    store._conn.execute(
        "UPDATE messages SET thread_id = ?, source = ?, in_inbox = 1, inbox_reason = 'test'",
        (thread_id, source),
    )
    store._conn.commit()
    return thread_id


def _in_inbox(store: Store, thread_id: str) -> bool:
    row = store._conn.execute("SELECT MAX(in_inbox) FROM messages WHERE thread_id = ?", (thread_id,)).fetchone()
    return bool(row[0])


def test_due_source_snooze_unarchives_at_the_source(store: Store) -> None:
    tid = _chat_inbox(store, "linkedin:L1", "linkedin")
    assert store.snooze_thread(tid, "2099-01-04T08:00:00+00:00")
    assert store.perform_action("archive", tid, actor="snooze")["state"] == "queued"
    assert not _in_inbox(store, tid)  # archived where it lives: out of the inbox while it sleeps
    assert store.due_source_snoozes() == []  # not due yet
    # The snooze comes due: it is handed back for a source unarchive and its row dropped.
    store._conn.execute("UPDATE snoozes SET until = '2000-01-01T00:00:00+00:00'")
    store._conn.commit()
    assert store.due_source_snoozes() == [tid]
    assert store.snoozed_until(tid) == ""
    assert store.due_source_snoozes() == []  # idempotent: nothing left to wake
    assert store.perform_action("unarchive", tid, actor="snooze")["state"] == "queued"
    assert _in_inbox(store, tid)  # back in the Bento inbox


def test_due_source_snoozes_leaves_gmail_and_unarchived_snoozes(store: Store) -> None:
    # A Gmail snooze, even due, is never returned here: Gmail wakes its own natively.
    store.upsert_messages(_RH, [_gmail_eml_msg("m1", _EML_MSG1)])
    assert store.snooze_thread(f"gmail:{_THREAD_HEX}", "2099-01-04T08:00:00+00:00")
    # A non-Gmail snooze that never archived at the source is left alone too.
    stid = _chat_inbox(store, "slack:C1", "slack")
    assert store.snooze_thread(stid, "2099-01-04T08:00:00+00:00")
    store._conn.execute("UPDATE snoozes SET until = '2000-01-01T00:00:00+00:00'")
    store._conn.commit()
    assert store.due_source_snoozes() == []


def test_new_mail_hands_a_source_snooze_to_the_due_wake(store: Store) -> None:
    tid = _chat_inbox(store, "messenger:T1", "messenger")
    assert store.snooze_thread(tid, "2099-01-04T08:00:00+00:00")
    # Messenger's mirror is off by default, so the archive stays Bento-local -- but it is still recorded
    # with actor 'snooze', which is all the due wake needs to know it must unarchive at the source.
    assert store.perform_action("archive", tid, actor="snooze") is not None
    assert not _in_inbox(store, tid)
    # Back-date the snooze so the thread's existing message counts as newer -- new mail wakes it early.
    store._conn.execute("UPDATE snoozes SET created_at = '2000-01-01T00:00:00+00:00'")
    store._conn.commit()
    with store._lock:
        store._wake_snoozes_locked({tid})
    store._conn.commit()
    # It reads as awake at once, but is handed to the due wake to unarchive at the source (not dropped).
    assert store.snoozed_until(tid) == ""
    assert store.due_source_snoozes() == [tid]


# ---- create_draft: reuse an unsent draft for the same (thread, kind) (a2821) ------------


def test_create_draft_reuses_an_unsent_draft_for_the_same_thread_and_kind(store: Store) -> None:
    tid = f"gmail:{_THREAD_HEX}"
    first = store.create_draft(_RH, "gmail", "reply", thread_id=tid, body="Thanks")
    again = store.create_draft(_RH, "gmail", "reply", thread_id=tid)
    assert again["id"] == first["id"], "reopening Reply resumes the same draft, not a duplicate"
    assert again["body"] == "Thanks", "the reused draft keeps what was typed; the new prefill is ignored"
    assert len([d for d in store.list_drafts() if d["kind"] == "reply"]) == 1


def test_create_draft_does_not_cross_kinds_or_threads(store: Store) -> None:
    tid = f"gmail:{_THREAD_HEX}"
    reply = store.create_draft(_RH, "gmail", "reply", thread_id=tid)
    reply_all = store.create_draft(_RH, "gmail", "reply_all", thread_id=tid)
    forward = store.create_draft(_RH, "gmail", "forward", thread_id=tid)
    other = store.create_draft(_RH, "gmail", "reply", thread_id="gmail:deadbeef")
    assert len({reply["id"], reply_all["id"], forward["id"], other["id"]}) == 4


def test_create_draft_does_not_resume_a_failed_send(store: Store) -> None:
    # A failed send is also state='draft' (back from 'sending' with the error in result). Opening a new
    # reply must NOT take over that row, or the failed words are lost and Retry sends the new ones.
    tid = f"gmail:{_THREAD_HEX}"
    failed = store.create_draft(_RH, "gmail", "reply", thread_id=tid, body="my careful words")
    token = store.arm_draft(failed["id"])
    assert token is not None
    store.send_draft(failed["id"], token)
    store.pending_sends(_RH)  # queued -> sending
    reverted = store.complete_send(failed["id"], ok=False, error="Gmail refused the send")
    assert reverted is not None and (reverted["state"], reverted["result"]) == ("draft", "Gmail refused the send")
    reopened = store.create_draft(_RH, "gmail", "reply", thread_id=tid)
    assert reopened["id"] != failed["id"], "a failed send keeps its own row"
    kept = store.get_draft(failed["id"])
    assert kept is not None and kept["body"] == "my careful words", "the failed words are intact"


def test_create_draft_never_reuses_a_compose_or_a_queued_draft(store: Store) -> None:
    one = store.create_draft(_RH, "gmail", "compose")
    two = store.create_draft(_RH, "gmail", "compose")
    assert one["id"] != two["id"], "each new message is its own draft"
    tid = f"gmail:{_THREAD_HEX}"
    queued = store.create_draft(_RH, "gmail", "reply", thread_id=tid, body="sent one")
    token = store.arm_draft(queued["id"])
    assert token is not None
    store.send_draft(queued["id"], token)
    fresh = store.create_draft(_RH, "gmail", "reply", thread_id=tid)
    assert fresh["id"] != queued["id"], "a queued/sending draft is not resumed as an editable one"


# ---- sends: retry when the Gmail tab is busy, fail a send nobody reported --------------


def _queued_draft(store: Store) -> int:
    draft = store.create_draft(_RH, "gmail", "reply", thread_id=f"gmail:{_THREAD_HEX}", body="Thanks")
    token = store.arm_draft(draft["id"])
    assert token is not None
    store.send_draft(draft["id"], token)
    return int(draft["id"])


def test_slack_draft_round_trips_its_conversation_id(store: Store) -> None:
    # slack_conv_id (the conversation the extension opens) round-trips through create/get and reaches
    # the extension via pending_sends, distinct from slack_channel (the guard target).
    draft = store.create_draft(
        "workspace",
        "slack",
        "reply",
        thread_id="slack:1735241234.001200",
        slack_channel="1735241234.001200",
        slack_conv_id="C0CHAN99",
        body="Thanks",
    )
    assert store.get_draft(draft["id"])["slack_conv_id"] == "C0CHAN99"
    token = store.arm_draft(draft["id"])
    assert token is not None
    store.send_draft(draft["id"], token)
    [send] = store.pending_sends("workspace")
    assert send["slack_conv_id"] == "C0CHAN99"
    assert send["slack_channel"] == "1735241234.001200"


def test_requeued_send_goes_back_in_the_queue_without_a_failure(store: Store) -> None:
    draft_id = _queued_draft(store)
    [send] = store.pending_sends(_RH)
    assert send["id"] == draft_id
    requeued = store.requeue_send(draft_id)
    assert requeued is not None
    assert (requeued["state"], requeued["result"]) == ("queued", "")
    assert store.accounts_with_pending_sends() == [_RH]
    assert store.failed_sends_since("") == []
    assert [d["id"] for d in store.pending_sends(_RH)] == [draft_id]


def test_requeue_leaves_a_finished_send_alone(store: Store) -> None:
    draft_id = _queued_draft(store)
    store.pending_sends(_RH)
    store.complete_send(draft_id, ok=True)
    again = store.requeue_send(draft_id)
    assert again is not None
    assert again["state"] == "sent"
    assert store.requeue_send(999) is None


def test_unreported_send_fails_back_to_a_draft(store: Store) -> None:
    from bento.store import SEND_REPORT_TIMEOUT

    draft_id = _queued_draft(store)
    store.pending_sends(_RH)
    handed_out = (datetime.now(UTC) - SEND_REPORT_TIMEOUT - timedelta(minutes=1)).isoformat()
    store._conn.execute("UPDATE drafts SET updated_at = ? WHERE id = ?", (handed_out, draft_id))
    store._conn.commit()
    assert store.accounts_with_pending_sends() == []
    draft = store.get_draft(draft_id)
    assert draft is not None
    assert draft["state"] == "draft"
    # The hint is re-derived to the draft's own source on read: a Gmail send points at Gmail's Sent folder.
    assert "check Gmail's Sent folder before retrying" in draft["result"]


def test_an_unreported_text_says_to_check_google_messages(store: Store) -> None:
    from bento.store import SEND_REPORT_TIMEOUT

    # A Messages reply names its conversation (prefix "messages:"); S3's server guard requires it.
    draft_id = store.create_draft(
        account="messages", source="messages", kind="reply", thread_id="messages:conv1", body="hi"
    )["id"]
    token = store.arm_draft(draft_id)
    assert token is not None
    store.send_draft(draft_id, token)
    assert [d["source"] for d in store.pending_sends("messages")] == ["messages"]
    handed_out = (datetime.now(UTC) - SEND_REPORT_TIMEOUT - timedelta(minutes=1)).isoformat()
    store._conn.execute("UPDATE drafts SET updated_at = ? WHERE id = ?", (handed_out, draft_id))
    store._conn.commit()
    store.accounts_with_pending_sends()
    draft = store.get_draft(draft_id)
    assert draft is not None
    assert "check Google Messages" in draft["result"]


# ---- Gmail labels flowing back into Bento -------------------------------------------------


def test_failed_draft_hint_is_rederived_to_the_drafts_own_source(store: Store) -> None:
    # A Slack draft left with a stale Gmail hint (written before the text was source-aware) reads back
    # pointing at Slack, not Gmail -- the display and Retry re-derive it from the draft's source (Prime QE).
    draft_id = store.create_draft("workspace", "slack", "reply", thread_id="slack:D0ABC123", body="hi")["id"]
    store._conn.execute(
        "UPDATE drafts SET state = 'draft', result = ? WHERE id = ?",
        ("no report from the extension; check Gmail's Sent before retrying", draft_id),
    )
    store._conn.commit()
    draft = store.get_draft(draft_id)
    assert draft is not None
    assert draft["result"] == "no report from the extension; check Slack before retrying"
    # It also surfaces corrected through the failure feed the UI toasts from.
    [failed] = store.failed_sends_since("")
    assert failed["result"].endswith("check Slack before retrying")


def test_rederiving_the_hint_leaves_a_genuine_send_error_untouched(store: Store) -> None:
    # Only the "check … before retrying" hint is re-derived; a real send error carries no such clause and
    # must pass through verbatim so Scott sees exactly what went wrong.
    draft_id = store.create_draft("workspace", "slack", "reply", thread_id="slack:D0ABC123", body="hi")["id"]
    store._conn.execute(
        "UPDATE drafts SET state = 'draft', result = ? WHERE id = ?",
        ("text did not land in the Slack composer", draft_id),
    )
    store._conn.commit()
    draft = store.get_draft(draft_id)
    assert draft is not None
    assert draft["result"] == "text did not land in the Slack composer"


# ---- Gmail labels flowing back into Bento -------------------------------------------------


def _paths_on(store: Store, message_id: str) -> set[str]:
    return {label.path for label in store.labels_for_message(message_id)}


def _label_truth_setup(store: Store) -> dict[str, int]:
    """The relabel setup plus learned Gmail ids for Customers/Acme (^x_1) only; m1 starts with
    Projects/RHEL (id unknown) and the Bento-only label, set directly so no relabel is queued."""
    ids = _relabel_setup(store)
    store.record_account_gmail_label_ids(_RH, {"Customers/Acme": "^x_1"})
    store._conn.executemany(
        "INSERT INTO message_labels (message_id, label_id) VALUES ('gmail:m1', ?)",
        [(ids["Projects/RHEL"],), (ids["Bento only"],)],
    )
    store._conn.commit()
    return ids


def test_gmail_labels_add_and_remove_mapped_labels(store: Store) -> None:
    _label_truth_setup(store)
    assert store.apply_gmail_user_labels(_RH, {"gmail:m1": ["^x_1", "^x_99"]}) == 1
    assert _paths_on(store, "gmail:m1") == {"Customers/Acme", "Projects/RHEL", "Bento only"}
    assert store.apply_gmail_user_labels(_RH, {"gmail:m1": []}) == 1
    assert _paths_on(store, "gmail:m1") == {"Projects/RHEL", "Bento only"}
    # Gmail's truth flowing in never queues a change back to Gmail.
    assert store.pending_actions(_RH) == []


def test_gmail_labels_leave_unmapped_and_bento_only_labels_alone(store: Store) -> None:
    _label_truth_setup(store)
    # Projects/RHEL has no known Gmail id and "Bento only" is not in Gmail: neither is removed.
    assert store.apply_gmail_user_labels(_RH, {"gmail:m1": ["^x_1"]}) == 1
    assert _paths_on(store, "gmail:m1") == {"Customers/Acme", "Projects/RHEL", "Bento only"}
    # Another account's ids, and unknown messages, change nothing.
    assert store.apply_gmail_user_labels("me@example.com", {"gmail:m1": []}) == 0
    assert store.apply_gmail_user_labels(_RH, {"gmail:nope": ["^x_1"]}) == 0


def test_gmail_labels_skip_a_thread_with_a_relabel_in_flight(store: Store) -> None:
    ids = _label_truth_setup(store)
    store.set_message_labels("gmail:m3", [ids["Customers/Acme"]], [])  # queues a relabel
    # Gmail's read predates the change: it must not undo Casey's add.
    assert store.apply_gmail_user_labels(_RH, {"gmail:m3": []}) == 0
    assert "Customers/Acme" in _paths_on(store, "gmail:m3")
    [action] = store.pending_actions(_RH)
    store.complete_action(action["id"], ok=True)
    assert store.apply_gmail_user_labels(_RH, {"gmail:m3": []}) == 0  # done just now: still guarded
    long_ago = (datetime.now(UTC) - timedelta(minutes=61)).isoformat()
    store._conn.execute("UPDATE actions SET landed_at = ? WHERE id = ?", (long_ago, action["id"]))
    store._conn.commit()
    assert store.apply_gmail_user_labels(_RH, {"gmail:m3": []}) == 1
    assert "Customers/Acme" not in _paths_on(store, "gmail:m3")


def test_a_row_drawn_before_a_label_change_does_not_undo_it(store: Store) -> None:
    ids = _label_truth_setup(store)
    store.set_message_labels("gmail:m3", [ids["Customers/Acme"]], [])  # queues a relabel
    store.sync_message_source_labels("gmail:m3", "gmail", [])
    assert "Customers/Acme" in _paths_on(store, "gmail:m3")
    [action] = store.pending_actions(_RH)
    store.complete_action(action["id"], ok=True)
    store.sync_message_source_labels("gmail:m3", "gmail", [])  # done just now: still guarded
    assert "Customers/Acme" in _paths_on(store, "gmail:m3")
    long_ago = (datetime.now(UTC) - timedelta(minutes=61)).isoformat()
    store._conn.execute("UPDATE actions SET landed_at = ? WHERE id = ?", (long_ago, action["id"]))
    store._conn.commit()
    store.sync_message_source_labels("gmail:m3", "gmail", [])
    assert "Customers/Acme" not in _paths_on(store, "gmail:m3")


def test_a_row_drawn_before_a_gmail_read_mark_does_not_undo_it(store: Store) -> None:
    drawn = replace(_gmail_eml_msg("m1", _EML_MSG1), unread=True)
    store.upsert_messages(_RH, [drawn])

    def unread() -> int:
        return int(store._conn.execute("SELECT unread FROM messages WHERE message_id = 'gmail:m1'").fetchone()[0])

    assert unread() == 1
    thread_id = store._conn.execute("SELECT thread_id FROM messages WHERE message_id = 'gmail:m1'").fetchone()[0]
    store.perform_action("read", thread_id)
    store.upsert_messages(_RH, [drawn])
    assert unread() == 0
    long_ago = (datetime.now(UTC) - timedelta(minutes=11)).isoformat()
    store._conn.execute("UPDATE actions SET state = 'done', updated_at = ?", (long_ago,))
    store._conn.commit()
    store.upsert_messages(_RH, [drawn])
    assert unread() == 1


def test_gmail_labels_to_learn_caps_and_rotates(store: Store) -> None:
    from bento.store import GMAIL_LABEL_LEARN_MAX

    for n in range(7):
        path = f"Team/L{n}"
        store.find_or_create_source_label(SourceLabel("gmail", path, f"L{n}", path), _RH)
    store.find_or_create_source_label(SourceLabel("gmail", "Starred", "Starred", "Starred"), _RH)
    store.find_or_create_source_label(SourceLabel("gmail", "Team/L0", "L0", "Team/L0"), "me@example.com")
    store.record_account_gmail_label_ids(_RH, {"Team/L6": "^x_6"})
    first = store.gmail_labels_to_learn(_RH, limit=50)
    assert first["paths"] == ["Team/L0", "Team/L1", "Team/L2", "Team/L3", "Team/L4"]
    assert len(first["paths"]) == GMAIL_LABEL_LEARN_MAX
    assert first["known"] == {"Team/L6": "^x_6"}
    # The next read asks about the ones not yet tried first; Starred is never asked about.
    second = store.gmail_labels_to_learn(_RH)
    assert second["paths"][0] == "Team/L5"
    assert "Starred" not in second["paths"] and "Team/L6" not in second["paths"]


def test_gmail_labels_leave_triage_labels_alone_until_the_mirror_is_live(store: Store) -> None:
    _relabel_setup(store)
    action = store.find_or_create_source_label(SourceLabel("gmail", "@Action", "@Action", "@Action"), _RH)
    store.record_account_gmail_label_ids(_RH, {"@Action": "^x_3"})
    # Default: mirror enabled in dry run. Gmail still has @Action, Bento's filing rule stripped it.
    assert store.apply_gmail_user_labels(_RH, {"gmail:m1": ["^x_3"]}) == 0
    store._conn.execute("INSERT INTO message_labels (message_id, label_id) VALUES ('gmail:m3', ?)", (action.id,))
    store._conn.commit()
    assert store.apply_gmail_user_labels(_RH, {"gmail:m3": []}) == 0
    store.update_settings({"gmail_label_mirror": {"enabled": False, "dry_run": False}})
    assert store.apply_gmail_user_labels(_RH, {"gmail:m1": ["^x_3"]}) == 0
    store.update_settings({"gmail_label_mirror": {"enabled": True, "dry_run": False}})
    assert store.apply_gmail_user_labels(_RH, {"gmail:m1": ["^x_3"], "gmail:m3": []}) == 2
    assert "@Action" in _paths_on(store, "gmail:m1")
    assert "@Action" not in _paths_on(store, "gmail:m3")


def _filed_under_customer(store: Store) -> None:
    """m1 carries @Action; filing it under a customer label strips @Action in Bento and queues a
    delabel. The customer label is mapped only for another account, so no relabel is queued."""
    _relabel_setup(store)
    action = store.find_or_create_source_label(SourceLabel("gmail", "@Action", "@Action", "@Action"), _RH)
    store._conn.execute("INSERT INTO message_labels (message_id, label_id) VALUES ('gmail:m1', ?)", (action.id,))
    store._conn.commit()
    path = "organizations/Customers/Acme"
    customer = store.find_or_create_source_label(SourceLabel("gmail", path, "Acme", path), "me@example.com")
    store.set_message_labels("gmail:m1", [customer.id], [])


def test_live_delabel_carries_the_known_label_ids(store: Store) -> None:
    store.update_settings({"gmail_label_mirror": {"enabled": True, "dry_run": False}})
    _filed_under_customer(store)
    store.record_account_gmail_label_ids(_RH, {"@Action": "^x_3"})
    [action] = store.pending_actions(_RH)
    assert action["action"] == "delabel"
    assert action["remove_labels"] == ["@Action"]
    assert action["remove_labels_dry_run"] is False
    assert action["label_ids"] == {"@Action": "^x_3"}


def test_dry_run_and_disabled_delabels_strip_nothing_in_gmail(store: Store) -> None:
    _filed_under_customer(store)  # default: dry run
    [action] = store.pending_actions(_RH)
    assert (action["remove_labels"], action["remove_labels_dry_run"]) == (["@Action"], True)
    store.complete_action(action["id"], ok=True)
    store.update_settings({"gmail_label_mirror": {"enabled": False, "dry_run": False}})
    store._conn.execute("UPDATE actions SET state = 'queued' WHERE id = ?", (action["id"],))
    store._conn.commit()
    [again] = store.pending_actions(_RH)
    assert again["remove_labels"] == []
    assert again["label_ids"] == {}


def test_live_archive_carries_the_stripped_triage_label_ids(store: Store) -> None:
    store.update_settings({"gmail_label_mirror": {"enabled": True, "dry_run": False}})
    _relabel_setup(store)
    action = store.find_or_create_source_label(SourceLabel("gmail", "@Read", "@Read", "@Read"), _RH)
    store.record_account_gmail_label_ids(_RH, {"@Read": "^x_4"})
    store._conn.execute("INSERT INTO message_labels (message_id, label_id) VALUES ('gmail:m1', ?)", (action.id,))
    store._conn.commit()
    store.perform_action("archive", f"gmail:{_THREAD_HEX}")
    [archive] = store.pending_actions(_RH)
    assert (archive["remove_labels"], archive["label_ids"]) == (["@Read"], {"@Read": "^x_4"})


# ---- newsletter digests ---------------------------------------------------------------------

_NEWSLETTER_EML = (
    "From: News <news@letters.example.org>\r\nTo: worker@example.com\r\nSubject: Weekly\r\n"
    "List-Unsubscribe: <mailto:u@letters.example.org>\r\n\r\nRHEL news\r\n"
)


def _real_source(store: Store, message_id: str, ts: str) -> None:
    store._conn.execute(
        "UPDATE messages SET eml = ?, body_text = 'RHEL news', ts_utc = ? WHERE message_id = ?",
        (_NEWSLETTER_EML, ts, message_id),
    )
    store._conn.commit()


def test_newsletter_candidates_only_after_the_account_turned_nuggets_on(store: Store) -> None:
    store.upsert_messages(_RH, [_gmail_eml_msg("m1", _EML_MSG1), _gmail_eml_msg("m3", _EML_MSG3)])
    _real_source(store, "gmail:m1", "2026-01-01T00:00:00+00:00")
    _real_source(store, "gmail:m3", "2026-03-01T00:00:00+00:00")
    store.upsert_account("gmail", _RH)
    account = store.get_account(_RH)
    assert store.newsletter_candidates() == []  # nuggets off
    store.update_account(account.id, newsletter_enabled_at="2026-02-01T00:00:00+00:00")
    assert [c["message_id"] for c in store.newsletter_candidates()] == ["gmail:m3"]
    store.save_newsletter_digest("gmail:m3", _RH, {"status": "not_newsletter"})
    assert store.newsletter_candidates() == []
    # Forcing the sender on drops the "not a newsletter" mark so it is looked at again.
    store.set_newsletter_sender_mode(_RH, "News@Letters.example.org", "on")
    assert store.newsletter_sender_mode(_RH, "news@letters.example.org") == "on"


def test_newsletter_digest_records_nuggets_and_undo(store: Store) -> None:
    store.save_newsletter_digest(
        "gmail:m1",
        _RH,
        {
            "status": "done",
            "summary": "S.",
            "note": "",
            "nuggets": [
                {"text": "A.", "why": "w", "memory_ref": "r1", "saved_at": "2026-01-01", "error": ""},
                {"text": "B.", "why": "w", "memory_ref": "", "saved_at": "", "error": "no server"},
            ],
        },
    )
    digest = store.newsletter_digest("gmail:m1")
    assert digest is not None
    first, second = digest["nuggets"]
    assert (first["memory_ref"], second["error"]) == ("r1", "no server")
    store.mark_nugget_undone(first["id"])
    assert store.newsletter_nugget(first["id"])["undone_at"]
    assert store.newsletter_nugget(999) is None


# ---- the GET /api/sync change feed (sync_cursor / sync_delta) ----------------------------------


def _inbox(store: Store, source_thread_id: str, account: str = "you@example.com") -> str:
    """Upsert one thread for ``account`` and put it in the inbox via an inbox-truth sweep (upsert
    alone never sets membership). Returns the Bento thread id."""
    # A unique subject per thread so the content-derived message_id never collides across threads.
    store.upsert_messages(account, [_msg(subject=f"Hi {source_thread_id}", source_thread_id=source_thread_id)])
    mids = {
        str(r["message_id"])
        for r in store._conn.execute(
            "SELECT message_id FROM messages WHERE thread_id = ?", (f"gmail:{source_thread_id}",)
        )
    }
    # remove=False (add-only): a later thread's sweep must not evict the earlier ones, so several
    # threads can sit in the inbox together for the multi-thread sync cases.
    store.set_inbox_truth(account, "gmail", mids, floor="1970-01-01T00:00:00+00:00", remove=False)
    return f"gmail:{source_thread_id}"


def test_sync_cursor_is_empty_without_mail_and_advances_with_it(store: Store) -> None:
    accounts = ["you@example.com"]
    assert store.sync_cursor(accounts) == ""
    assert store.sync_cursor([]) == ""  # nothing in scope
    _inbox(store, "T1")
    assert store.sync_cursor(accounts)  # a non-empty high-water mark now


_EPOCH = "1970-01-01T00:00:00+00:00"


def test_sync_delta_reports_new_inbox_threads_as_upserts(store: Store) -> None:
    accounts = ["you@example.com"]
    tid = _inbox(store, "T1")
    up, tomb, cursor = store.sync_delta(_EPOCH, accounts)
    assert [t.thread_id for t in up] == [tid]
    assert tomb == []
    assert cursor  # the high-water mark, caught up
    # Caught up: nothing newer than the cursor is returned, and the cursor holds.
    up2, tomb2, cursor2 = store.sync_delta(cursor, accounts)
    assert up2 == [] and tomb2 == []
    assert cursor2 == cursor


def test_sync_delta_upserts_carry_inbox_membership(store: Store) -> None:
    # The change feed's rows must say whether they're in the inbox, so the client can place a brand-new
    # conversation into the inbox views live (#121 step 5). An archived thread that still rides a delta
    # (as a read/star flip would) reports in_inbox False.
    accounts = ["you@example.com"]
    tid = _inbox(store, "T1")
    (upsert,) = store.sync_delta(_EPOCH, accounts)[0]
    assert upsert.thread_id == tid
    assert upsert.in_inbox is True
    store.perform_action("archive", tid)
    (row,) = store.list_threads(view="archived")
    assert row.thread_id == tid
    assert row.in_inbox is False


def test_sync_delta_tombstones_archived_and_trashed_threads(store: Store) -> None:
    accounts = ["you@example.com"]
    archived = _inbox(store, "T1")
    trashed = _inbox(store, "T2")
    cursor = store.sync_cursor(accounts)
    store.perform_action("archive", archived)
    store.perform_action("trash", trashed)
    up, tomb, _ = store.sync_delta(cursor, accounts)
    assert up == []  # both left the inbox
    assert set(tomb) == {archived, trashed}


def test_sync_delta_reports_read_and_star_flips(store: Store) -> None:
    # A flag flip must bump the thread's change instant so another open client re-fetches and sees it.
    # Before this, read/unread wrote only the flag and star/unstar only the label, so neither advanced
    # the feed and a second device stayed stale (issue #121, flag flips travel).
    accounts = ["you@example.com"]
    tid = _inbox(store, "T1")
    for action in ("read", "unread", "star", "unstar"):
        # Back-date the thread so the baseline is strictly before the flip (as the snooze case does),
        # then the change instant must advance past it for the flip to show on the feed.
        since = (datetime.now(UTC) - timedelta(seconds=30)).replace(microsecond=0).isoformat()
        store._conn.execute("UPDATE messages SET inbox_changed_at = ?, ts_utc = ?", (since, since))
        store._conn.commit()  # close the raw write tx, or perform_action's BEGIN IMMEDIATE collides
        assert store.sync_delta(since, accounts) == ([], [], since)  # caught up before the flip
        store.perform_action(action, tid)
        up, tomb, after = store.sync_delta(since, accounts)
        assert [t.thread_id for t in up] == [tid] and tomb == []
        assert after > since


def test_sync_delta_reports_a_thread_whose_snooze_ran_out_once(store: Store) -> None:
    accounts = ["you@example.com"]
    tid = _inbox(store, "T1")
    store.snooze_thread(tid, "2099-01-04T08:00:00+00:00")
    cursor = store.sync_cursor(accounts)
    assert store.sync_delta(cursor, accounts) == ([], [], cursor)  # still asleep
    # Its time comes. Nothing else about the thread changes, and an open page must still hear of it.
    due = (datetime.now(UTC) - timedelta(seconds=2)).replace(microsecond=0).isoformat()
    store._conn.execute("UPDATE snoozes SET until = ?", (due,))
    since = (datetime.now(UTC) - timedelta(seconds=30)).isoformat()
    store._conn.execute("UPDATE messages SET inbox_changed_at = ?, ts_utc = ?", (since, since))
    up, tomb, after = store.sync_delta(since, accounts)
    assert [t.thread_id for t in up] == [tid] and tomb == []
    assert after == due == store.sync_cursor(accounts)
    assert store.sync_delta(after, accounts) == ([], [], after)  # reported once
    assert store.sync_cursor(["other@example.com"]) == ""  # another account's cursor is untouched


def test_sync_delta_reports_a_thread_that_lost_its_only_message_until_it_is_back(store: Store) -> None:
    me = ["you@example.com"]
    reminder = IngestMessage(
        source="gmail", source_message_id="e1", source_thread_id="T1", from_address="(unknown sender)"
    )
    _, threads, _ = store.upsert_messages(me[0], [reminder])
    cursor = store.sync_cursor(me)
    assert store.remove_gmail_reminders(me[0], ["e1"]) == 1
    up, tomb, after = store.sync_delta(cursor, me)
    assert (up, tomb) == ([], list(threads)) and after == store.sync_cursor(me) > cursor
    assert store.sync_delta(after, me) == ([], [], after)  # reported once
    store.upsert_messages(me[0], [reminder])
    assert store._conn.execute("SELECT 1 FROM thread_tombstones").fetchone() is None  # stored again: not gone


def test_sync_delta_is_scoped_to_the_given_accounts(store: Store) -> None:
    store.upsert_account("gmail", "other@example.com")
    store.update_account(store.get_account("other@example.com").id, status="approved", enabled=True)
    mine = _inbox(store, "T1", account="you@example.com")
    _inbox(store, "T2", account="other@example.com")
    up, _, _ = store.sync_delta(_EPOCH, ["you@example.com"])
    assert [t.thread_id for t in up] == [mine]
    assert store.sync_delta(_EPOCH, []) == ([], [], "")


def test_sync_delta_window_excludes_old_inbox_threads_from_upserts(store: Store) -> None:
    # An inbox thread older than the window is not an upsert (the windowed inbox hides it) but, being
    # a changed thread the cache should not keep, is a tombstone; a thread inside the window upserts.
    accounts = ["you@example.com"]
    fresh = _inbox(store, "FRESH")
    stale = _inbox(store, "STALE")
    store._conn.execute(
        "UPDATE messages SET ts_utc = '2020-01-01T00:00:00+00:00', received_at = '2020-01-01T00:00:00+00:00'"
        " WHERE thread_id = ?",
        (stale,),
    )
    store._conn.commit()
    up, tomb, _ = store.sync_delta(_EPOCH, accounts, window="2023-01-01T00:00:00+00:00")
    assert [t.thread_id for t in up] == [fresh]
    assert stale in tomb


@pytest.mark.parametrize(("source", "shown"), [("linkedin", True), ("messenger", False)])
def test_an_old_conversation_in_the_inbox_shows_on_linkedin_only(store: Store, source: str, shown: bool) -> None:
    accounts, window = ["you@example.com"], "2023-01-01T00:00:00+00:00"
    old = _inbox(store, "OLD")
    archived = _inbox(store, "ARCHIVED")
    store._conn.execute(
        "UPDATE messages SET source = ?, ts_utc = '2020-01-01T00:00:00+00:00',"
        " received_at = '2020-01-01T00:00:00+00:00', in_inbox = (thread_id = ?)",
        (source, old),
    )
    store._conn.commit()
    want = [old] if shown else []
    assert [t.thread_id for t in store.list_threads(inbox_only=True, since=window, accounts=accounts)] == want
    assert store.count_threads(CountScope(inbox_only=True, since=window, accounts=accounts)) == len(want)
    assert store.list_threads(since=window, accounts=accounts) == []
    for reset in (True, False):
        up, tomb, _ = store.sync_delta(_EPOCH, accounts, window=window, upserts_only=reset)
        assert [t.thread_id for t in up] == want
        assert (archived in tomb) is not reset


def test_sync_delta_snoozed_thread_is_a_tombstone_not_an_upsert(store: Store) -> None:
    # A snoozed thread leaves the inbox view, so a changed-and-snoozed thread is a tombstone, never an
    # upsert. (A snooze alone does not touch a message, so the cursor only surfaces it when the thread
    # is independently changed; here the full scan from the epoch surfaces it.)
    accounts = ["you@example.com"]
    tid = _inbox(store, "T1")
    store.snooze_thread(tid, "2099-01-01T00:00:00+00:00")
    up, tomb, _ = store.sync_delta(_EPOCH, accounts)
    assert [t.thread_id for t in up] == []
    assert tomb == [tid]


def test_sync_delta_re_sends_a_thread_a_message_was_re_homed_out_of(store: Store) -> None:
    # a2795 departure: when a message is re-threaded (A -> B), BOTH threads must come back on the next delta
    # -- B gains the row, and A must be re-sent so a client drops the row from A's cached detail instead of
    # keeping the stale (contaminated) copy. Before the fix A kept its old change instant and was never re-sent.
    acct = "you@example.com"
    accounts = [acct]
    store.upsert_messages(
        acct,
        [
            IngestMessage(source="gmail", source_message_id="keepA", source_thread_id="A", subject="stays"),
            IngestMessage(source="gmail", source_message_id="movable", source_thread_id="A", subject="moves"),
        ],
    )
    a, b = "gmail:A", "gmail:B"
    mids_a = {
        str(r["message_id"]) for r in store._conn.execute("SELECT message_id FROM messages WHERE thread_id = ?", (a,))
    }
    store.set_inbox_truth(acct, "gmail", mids_a, floor=_EPOCH, remove=False)
    cursor = store.sync_cursor(accounts)

    # Re-ingest the SAME message under thread B: derive_message_id keys on source_message_id, so its row's
    # thread_id moves A -> B (the re-grouping path).
    store.upsert_messages(
        acct, [IngestMessage(source="gmail", source_message_id="movable", source_thread_id="B", subject="moves")]
    )
    store.set_inbox_truth(acct, "gmail", {"gmail:movable"}, floor=_EPOCH, remove=False)

    up, _tomb, _ = store.sync_delta(cursor, accounts)
    up_ids = {t.thread_id for t in up}
    assert a in up_ids and b in up_ids  # the thread that LOST the row and the one that GAINED it both re-sent
    detail_a = store.get_thread(a)
    assert detail_a is not None
    assert all(m.message_id != "gmail:movable" for m in detail_a.messages)  # A's detail no longer carries it


def test_sync_delta_tombstones_a_thread_emptied_by_a_move(store: Store) -> None:
    # a2795: a thread EMPTIED of its last row (the move takes its only message) has no row left to scan, so the
    # feed can't report it off the message table. A tombstone row carries it, so the delta still tells a client
    # the conversation is gone instead of leaving a phantom cached on the phone.
    acct = "you@example.com"
    accounts = [acct]

    def ingest(mid: str, tid: str) -> None:
        store.upsert_messages(
            acct, [IngestMessage(source="gmail", source_message_id=mid, source_thread_id=tid, subject="x")]
        )

    ingest("only", "A")
    a, b = "gmail:A", "gmail:B"
    store.set_inbox_truth(acct, "gmail", {"gmail:only"}, floor=_EPOCH, remove=False)
    cursor = store.sync_cursor(accounts)

    ingest("only", "B")  # the sole message moves A -> B, emptying A
    store.set_inbox_truth(acct, "gmail", {"gmail:only"}, floor=_EPOCH, remove=False)
    assert store.get_thread(a) is None  # A has no rows left at all

    up, tomb, _ = store.sync_delta(cursor, accounts)
    assert a in tomb  # the emptied thread is reported gone, not silently kept
    assert b in {t.thread_id for t in up}

    # Re-ingesting under A revives it: the tombstone is cleared so the feed stops reporting it gone.
    ingest("back", "A")
    assert store._conn.execute("SELECT 1 FROM thread_tombstones WHERE thread_id = ?", (a,)).fetchone() is None


def test_sync_delta_paginates_without_dropping_threads(store: Store) -> None:
    # Keyset pagination: a backlog larger than one page is delivered across pages with the cursor
    # advancing only as far as each page reached, so no thread is ever skipped (the pre-fix bug was a
    # hard cap plus a cursor jumped to the global max, stranding everything past the cap).
    accounts = ["you@example.com"]
    ids = {_inbox(store, f"T{i}") for i in range(5)}
    seen: list[str] = []
    cursor = ""
    for _ in range(20):  # bounded so a cursor that fails to advance can't loop forever
        up, _, nxt = store.sync_delta(cursor, accounts, limit=2, upserts_only=True)
        seen.extend(t.thread_id for t in up)
        if nxt == cursor:
            break
        cursor = nxt
    assert set(seen) == ids  # every thread delivered across pages, none dropped


def test_slack_draft_column_migrates_onto_a_preexisting_db(tmp_path: Path) -> None:
    """A database from before Bento opened the Slack conversation itself gains the column, drafts intact."""
    path = tmp_path / "old.db"
    Store(path).close()
    with sqlite3.connect(path) as conn:
        conn.execute("ALTER TABLE drafts DROP COLUMN slack_conv_id")
        conn.execute(
            "INSERT INTO drafts (account, source, body, created_at, updated_at)"
            " VALUES ('T0TEAM', 'slack', 'kept', '', '')"
        )
    store = Store(path)
    draft = store.list_drafts()[0]
    assert (draft["body"], draft["slack_conv_id"]) == ("kept", "")
    store.close()


def test_sync_feed_migration_is_safe_on_a_preexisting_db(tmp_path: Path) -> None:
    # A legacy db whose messages table predates inbox_changed_at: opening a Store must migrate the
    # column in AND create the change-feed index without error, and the feed must then work.
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,"
        " source TEXT NOT NULL DEFAULT 'gmail', account TEXT NOT NULL DEFAULT '',"
        " from_name TEXT NOT NULL DEFAULT '', from_address TEXT NOT NULL DEFAULT '',"
        " to_line TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '',"
        " date_raw TEXT NOT NULL DEFAULT '', snippet TEXT NOT NULL DEFAULT '',"
        " body_text TEXT NOT NULL DEFAULT '', body_html TEXT NOT NULL DEFAULT '',"
        " eml TEXT NOT NULL, summary TEXT, received_at TEXT NOT NULL)"
    )
    conn.execute(
        "INSERT INTO messages (message_id, thread_id, account, eml, received_at)"
        " VALUES ('gmail:g1', 'gmail:T', 'you@example.com', 'x', '2020-01-01T00:00:00+00:00')"
    )
    conn.commit()
    conn.close()

    store = Store(path)
    try:
        indexes = {r["name"] for r in store._conn.execute("PRAGMA index_list(messages)")}
        assert "idx_messages_inbox_changed" in indexes
        assert store.sync_cursor(["you@example.com"])  # the migrated row carries a change instant
    finally:
        store.close()
    Store(path).close()  # idempotent on reopen


# ---- source-label sync is account-scoped -----------------------------------


def test_sync_message_source_labels_scopes_to_message_account(store: Store) -> None:
    # The SAME source label id (e.g. Gmail's reused "IMPORTANT") maps to a DIFFERENT Bento label
    # per account. A message in account A must only ever gain account A's label, never account B's.
    store.find_or_create_source_label(
        SourceLabel(source="gmail", source_label_id="IMPORTANT", name="A-Important", path="A-Important"),
        account="a@example.com",
    )
    store.find_or_create_source_label(
        SourceLabel(source="gmail", source_label_id="IMPORTANT", name="B-Important", path="B-Important"),
        account="b@example.com",
    )
    msg = IngestMessage(source="gmail", source_message_id="m1", subject="hi")
    store.upsert_messages("a@example.com", [msg])  # the message belongs to account A

    store.sync_message_source_labels("gmail:m1", "gmail", ["IMPORTANT"])
    paths = {c.path for c in store.labels_for_message("gmail:m1")}
    assert paths == {"A-Important"}  # only A's label; B's never leaks across the account boundary


# ---- batch label / snooze prefetch (N+1 fix) -------------------------------


def test_labels_for_threads_matches_per_thread(store: Store) -> None:
    store.upsert_messages(
        "",
        [
            IngestMessage(source="gmail", source_message_id="a", subject="1", source_thread_id="T1"),
            IngestMessage(source="gmail", source_message_id="b", subject="2", source_thread_id="T1"),
            IngestMessage(source="gmail", source_message_id="c", subject="3", source_thread_id="T2"),
        ],
    )
    red = store.create_label("Red")
    blue = store.create_label("Blue")
    green = store.create_label("Green")
    store.set_message_labels("gmail:a", [red.id], [])
    store.set_message_labels("gmail:b", [blue.id], [])
    store.set_message_labels("gmail:c", [green.id], [])

    # T3 has no labels; it must be absent from the batch map (callers default to []).
    batch = store.labels_for_threads(["gmail:T1", "gmail:T2", "gmail:T3"])
    assert batch["gmail:T1"] == store.labels_for_thread("gmail:T1")
    assert batch["gmail:T2"] == store.labels_for_thread("gmail:T2")
    assert "gmail:T3" not in batch
    assert store.labels_for_threads([]) == {}


def test_snoozed_until_many_matches_per_thread(store: Store) -> None:
    store.upsert_messages(
        "",
        [
            IngestMessage(source="gmail", source_message_id="a", subject="1", source_thread_id="T1"),
            IngestMessage(source="gmail", source_message_id="b", subject="2", source_thread_id="T2"),
        ],
    )
    store.snooze_thread("gmail:T1", "2099-01-04T08:00:00+00:00")

    batch = store.snoozed_until_many(["gmail:T1", "gmail:T2"])
    assert batch["gmail:T1"] == store.snoozed_until("gmail:T1")
    assert "gmail:T2" not in batch  # un-snoozed threads are absent (callers default to "")
    assert store.snoozed_until_many([]) == {}


# ---- draft arm -> send one-time token --------------------------------------


def test_create_draft_keeps_the_accounts_own_source(store: Store) -> None:
    # a2807: a Messages (or Messenger) compose must keep its own source, not be stamped 'gmail'.
    # Coercing every non-slack source to gmail sent Messages drafts down the Gmail/Slack path and the
    # extension refused them with a misleading "different Slack workspace" error.
    def src(source: str) -> str:
        return store.create_draft(account="a", source=source, kind="compose", body="hi")["source"]

    assert src("messages") == "messages"
    assert src("messenger") == "messenger"
    assert src("slack") == "slack"
    assert src("gmail") == "gmail"
    # An unknown source still falls back to gmail rather than storing a source no sender can route.
    assert src("bogus") == "gmail"


def test_draft_arm_then_send_with_correct_token_queues(store: Store) -> None:
    draft = store.create_draft(account="you@example.com", source="gmail", kind="compose", body="Hello")
    token = store.arm_draft(draft["id"])
    assert isinstance(token, str) and token  # arming issues a one-time token

    sent = store.send_draft(draft["id"], token)
    assert sent is not None
    assert "refused" not in sent
    assert sent["state"] == "queued"  # the single send path flipped it to queued


def test_draft_send_with_wrong_or_empty_token_is_refused(store: Store) -> None:
    draft = store.create_draft(account="you@example.com", source="gmail", kind="compose", body="Hello")
    store.arm_draft(draft["id"])

    refused = store.send_draft(draft["id"], "not-the-token")
    assert refused == {"refused": "missing or invalid send token"}
    assert store.get_draft(draft["id"])["state"] == "draft"  # unchanged, never queued

    refused_empty = store.send_draft(draft["id"], "")
    assert refused_empty == {"refused": "missing or invalid send token"}
    assert store.get_draft(draft["id"])["state"] == "draft"


def test_draft_send_token_is_one_time(store: Store) -> None:
    draft = store.create_draft(account="you@example.com", source="gmail", kind="compose", body="Hello")
    token = store.arm_draft(draft["id"])
    assert store.send_draft(draft["id"], token)["state"] == "queued"  # first send consumes the token

    # Bring it back to an editable draft without re-arming: the consumed token must not work again.
    store.unqueue_draft(draft["id"])
    assert store.get_draft(draft["id"])["state"] == "draft"
    replay = store.send_draft(draft["id"], token)
    assert replay == {"refused": "missing or invalid send token"}  # token was cleared on first send
    assert store.get_draft(draft["id"])["state"] == "draft"


def test_self_identity_reads_sent_gmail_name_not_account_labels(store: Store) -> None:
    # The real account set is five accounts whose display_names are LABELS ("Personal Gmail"), never a
    # person. The avatar must not read those -- "Personal Gmail" would resolve to "P". The name lives on
    # the sent Gmail's from_name.
    store.upsert_account("messenger", "messenger:selfid", "Facebook Messenger")
    store.upsert_account("gmail", "sam.rivera@example.com", "Personal Gmail")
    store.upsert_account("gmail", "sam@example.net", "Work Gmail")
    store.upsert_account("slack", "T0WORKSPACE", "Work Slack")
    store.upsert_account("messages", "messages:self", "SMS Messages")

    # A couple of messages sent from the personal Gmail carry the human name.
    store.upsert_messages(
        "sam.rivera@example.com",
        [
            IngestMessage(
                source="gmail",
                from_address="sam.rivera@example.com",
                from_name="Sam Rivera",
                subject="a",
                source_thread_id="T1",
            ),
            IngestMessage(
                source="gmail",
                from_address="sam.rivera@example.com",
                from_name="Sam Rivera",
                subject="b",
                source_thread_id="T2",
            ),
        ],
    )

    ident = store.self_identity()
    assert ident["name"] == "Sam Rivera"  # from the sent Gmail -> the default "name" source yields "S"
    assert ident["address"] == "sam.rivera@example.com"


def test_self_identity_falls_back_to_a_gmail_address_without_sent_name(store: Store) -> None:
    # No sent Gmail yet: no human name, but the "username" source and the name-fallback still resolve
    # off a Gmail account address (local part "sam" -> "S").
    store.upsert_account("messenger", "messenger:selfid", "Facebook Messenger")
    store.upsert_account("gmail", "sam@example.net", "Work Gmail")

    ident = store.self_identity()
    assert ident["name"] == ""
    assert ident["address"] == "sam@example.net"


def test_self_identity_empty_without_any_gmail_account(store: Store) -> None:
    # No Gmail account at all: nothing to resolve from, so both fields are empty (the final fallback).
    store.upsert_account("messenger", "messenger:selfid", "Facebook Messenger")
    store.upsert_account("slack", "T0WORKSPACE", "Work Slack")

    ident = store.self_identity()
    assert ident == {"name": "", "address": ""}


def test_self_identity_ignores_mail_not_sent_from_own_accounts(store: Store) -> None:
    # A message FROM someone else (not one of the Gmail account addresses) never supplies the name.
    store.upsert_account("gmail", "sam@example.net", "Work Gmail")
    store.upsert_messages(
        "sam@example.net",
        [
            IngestMessage(
                source="gmail",
                from_address="coworker@example.net",
                from_name="Pat Quinn",
                subject="hi",
                source_thread_id="T1",
            )
        ],
    )
    ident = store.self_identity()
    assert ident["name"] == ""  # the coworker's name is not the account owner's
    assert ident["address"] == "sam@example.net"  # falls back to the Gmail account


def _insert_messenger_row(
    store: Store, mid: str, tid: str, addr: str, *, fname: str, subject: str, to_line: str = ""
) -> None:
    store._conn.execute(
        "INSERT INTO messages (message_id, thread_id, source, account, from_address, from_name, subject,"
        " to_line, eml, received_at, ts_utc, in_inbox) VALUES (?,?,'messenger','messenger',?,?,?,?,'{}',"
        "'2026-12-20','2026-12-20T00:00:00+00:00',1)",
        (mid, tid, addr, fname, subject, to_line),
    )
    store._conn.commit()


def test_messenger_recipients_names_the_conversation_not_message_text(store: Store) -> None:
    # a2795 M03: the compose picker's names come from each conversation's OWN name (the Chats-list
    # L-summary row's from_name, or the other party's from_name), NEVER a message preview -- a DM thread's
    # title IS its last message, so offering titles would list message BODIES as recipients. The self-chat
    # shows once, labelled "(you)".
    store.upsert_account("gmail", "scott@example.com", "Personal Gmail")
    store.upsert_account("messenger", "messenger", "Facebook Messenger")
    # Scott's own name (from sent Gmail) for the self-chat "(you)" label.
    store.upsert_messages(
        "scott@example.com",
        [
            IngestMessage(
                source="gmail",
                from_address="scott@example.com",
                from_name="Scott McCarty",
                subject="x",
                source_thread_id="T1",
            )
        ],
    )
    # A real 1:1: the other party's bubble carries the conversation name in from_name; subject is the body.
    _insert_messenger_row(store, "messenger:Ma1", "messenger:a1", "friend", fname="Alice Smith", subject="hi there")
    # A thread with NO real name: from_name empty, only message text in the subject. Dropped, body never leaked.
    _insert_messenger_row(store, "messenger:Mb2", "messenger:b2", "friend", fname="", subject="still on for lunch?")
    # A named GROUP: its name is the conversation title on the bubble's to_line ("Hikers"), NOT a member's
    # from_name -- a group has no single sender, so without the title the group was dropped (a2795 M03).
    _insert_messenger_row(store, "messenger:Mg5", "messenger:g5", "friend", fname="Tom", subject="yo", to_line="Hikers")
    # The live self-chat has the real shape: every bubble outgoing (from_address 'self'), no name equal to his
    # own, recognised only by the self-addressed stamp (to_line forced to "me" at ingest).
    _insert_messenger_row(store, "messenger:Mc3", "messenger:c3", "self", fname="me", subject="milk", to_line="me")
    # A legacy self thread WITHOUT the stamp, whose name resolved to Bento's "me" alias: never offered as "me".
    _insert_messenger_row(store, "messenger:Md4", "messenger:d4", "self", fname="me", subject="old note")

    recips = store.messenger_recipients()
    by_name = {str(r["name"]): r for r in recips}
    assert by_name["Alice Smith"]["thread_id"] == "messenger:a1"
    # A named group is offered by its group title, not a member's name or the message body.
    assert by_name["Hikers"]["thread_id"] == "messenger:g5"
    # The nameless thread is not offered, and its message body never appears as a recipient name.
    assert "messenger:b2" not in {r["thread_id"] for r in recips}
    assert "still on for lunch?" not in by_name
    # A literal "me" (Bento's own-sender alias) is never offered as a recipient.
    assert "me" not in by_name
    assert "messenger:d4" not in {r["thread_id"] for r in recips}
    # The self-chat is offered exactly once, labelled "(you)", mapped to its own thread.
    assert by_name["Scott McCarty (you)"]["thread_id"] == "messenger:c3"
    assert by_name["Scott McCarty (you)"]["self"] is True


def test_messenger_recipients_cap_keeps_the_newest_conversations(store: Store) -> None:
    # a2795 M03: when more conversations exist than the cap, the cap must drop the OLDEST, not an arbitrary half
    # (an un-ordered LIMIT once silently dropped live groups). Seed three dated DMs and cap at two.
    store.upsert_account("messenger", "messenger", "Facebook Messenger")
    for cid, name, ts in (
        ("old", "Olivia Old", "2026-12-01T00:00:00+00:00"),
        ("mid", "Mia Mid", "2026-12-15T00:00:00+00:00"),
        ("new", "Nate New", "2026-12-28T00:00:00+00:00"),
    ):
        store._conn.execute(
            "INSERT INTO messages (message_id, thread_id, source, account, from_address, from_name, subject,"
            " eml, received_at, ts_utc, in_inbox) VALUES (?,?,'messenger','messenger','friend',?,'hi','{}',"
            "?,?,1)",
            (f"messenger:M{cid}", f"messenger:{cid}", name, ts, ts),
        )
    store._conn.commit()
    names = {str(r["name"]) for r in store.messenger_recipients(limit=2)}
    assert names == {"Nate New", "Mia Mid"}  # the two newest; Olivia Old is dropped by the cap, not Nate/Mia


def test_get_thread_marks_the_messenger_self_chat(store: Store) -> None:
    # a2795 M21/C05: the thread detail flags Scott's Messenger self-chat so the toolbar can grey Mute off it
    # (Messenger's self-chat row menu has no Mute). A 1:1 with another person is NOT a self-chat.
    store.upsert_account("gmail", "scott@example.com", "Personal Gmail")
    store.upsert_account("messenger", "messenger", "Facebook Messenger")
    store.upsert_messages(
        "scott@example.com",
        [
            IngestMessage(
                source="gmail",
                from_address="scott@example.com",
                from_name="Scott McCarty",
                subject="x",
                source_thread_id="T1",
            )
        ],
    )
    # The live self-chat's real shape: every bubble outgoing, recipient stamped "me" (self-addressed), no
    # stored name equal to his own. The 1:1's bubbles carry the other party's name.
    _insert_messenger_row(store, "messenger:Mself", "messenger:self", "self", fname="me", subject="m", to_line="me")
    _insert_messenger_row(
        store, "messenger:Moth", "messenger:oth", "friend", fname="Alice Smith", subject="hi", to_line="Alice Smith"
    )

    self_detail = store.get_thread("messenger:self")
    other_detail = store.get_thread("messenger:oth")
    assert self_detail is not None and self_detail.self_chat is True
    assert other_detail is not None and other_detail.self_chat is False


# ---- Messages archive/read mirror: dry-run, trash->archive, backfill (a2789) ----


def _messages_conv(store: Store, cid: str, subject: str = "") -> str:
    """Ingest one Google Messages conversation and return its Bento thread id. The subject defaults to
    one derived from the conversation id so two conversations never collide on a derived message id."""
    subject = subject or f"Conversation {cid}"
    _, threads, _ = store.upsert_messages(
        "messages",
        [IngestMessage(source="messages", source_thread_id=cid, subject=subject, snippet=subject)],
    )
    (thread_id,) = threads
    return thread_id


def _enable_messages_mirror(store: Store, *, dry_run: bool = True) -> None:
    store.update_settings({"messages_mirror": {"enabled": True, "dry_run": dry_run}})


def test_messages_mirror_defaults_on_and_dry_run_on() -> None:
    # Enabled by default (a2870) so a mirrored archive is queued-and-probed, not Bento-local; dry_run stays on
    # so it PROBES each control before any real click.
    assert DEFAULT_SETTINGS["messages_mirror"] == {"enabled": True, "dry_run": True}


def test_messages_archive_stays_local_when_mirror_disabled(store: Store) -> None:
    store.update_settings({"messages_mirror": {"enabled": False, "dry_run": True}})
    tid = _messages_conv(store, "conv1")
    summary = store.perform_action("archive", tid)
    assert summary is not None
    assert summary["state"] == "local"  # mirror off: Bento-local like a channel, nothing queued for Messages
    assert store.pending_actions("messages") == []


def test_messages_archive_queues_with_dry_run_flag_when_enabled(store: Store) -> None:
    _enable_messages_mirror(store, dry_run=True)
    tid = _messages_conv(store, "conv1")
    summary = store.perform_action("archive", tid)
    assert summary["state"] == "queued"
    [entry] = store.pending_actions("messages")
    assert entry["source"] == "messages"
    assert entry["messages_thread_id"] == "conv1"
    assert entry["messages_mirror_dry_run"] is True


def test_messages_mirror_dry_run_flag_follows_the_setting(store: Store) -> None:
    _enable_messages_mirror(store, dry_run=False)
    tid = _messages_conv(store, "conv2")
    store.perform_action("read", tid)
    [entry] = store.pending_actions("messages")
    assert entry["messages_mirror_dry_run"] is False
    assert entry["read"] is True


def test_messages_trash_mirrors_as_an_archive_never_a_delete(store: Store) -> None:
    # Prime's decision: a Bento trash of a Messages conversation mirrors as an ARCHIVE. The server
    # queues the trash; the extension maps it to the web client's Archive control (bentoMsgActionKind).
    _enable_messages_mirror(store, dry_run=True)
    tid = _messages_conv(store, "conv3")
    summary = store.perform_action("trash", tid)
    assert summary["state"] == "queued"
    [entry] = store.pending_actions("messages")
    assert entry["action"] == "trash"
    assert entry["source"] == "messages"
    assert entry["messages_thread_id"] == "conv3"
    assert "read" not in entry  # a trash carries no read target


def test_note_messages_mirror_dryrun_records_and_requeues(store: Store) -> None:
    _enable_messages_mirror(store, dry_run=True)
    tid = _messages_conv(store, "conv4", subject="Dinner Friday")
    action = store.perform_action("archive", tid)
    [entry] = store.pending_actions("messages")  # hands it out: state -> 'sent'
    assert entry["id"] == action["id"]

    # A probe carrying content (name/text) alongside the content-free fields: only the safe fields survive.
    summary = store.note_messages_mirror_dryrun(
        action["id"],
        {
            "found": True,
            "allowed": True,
            "verb": "archive",
            "role": "menuitem",
            "label_hash": "abc123",
            "name": "LEAK NAME",
            "text": "secret message text",
        },
    )
    assert summary is not None and summary["state"] == "queued"  # a probe is not an outcome: back to queued

    row = store._conn.execute("SELECT state, attempts FROM actions WHERE id = ?", (action["id"],)).fetchone()
    assert row["state"] == "queued"
    assert row["attempts"] == 0  # a probe never spends a retry

    [recent] = store.recent_messages_mirror("messages")
    assert recent["subject"] == "Dinner Friday"
    assert recent["probe"] == {
        "found": True,
        "allowed": True,
        "verb": "archive",
        "role": "menuitem",
        "label_hash": "abc123",
    }  # no name, no text


def test_messages_mirror_probe_scrubs_an_off_allowlist_verb(store: Store) -> None:
    _enable_messages_mirror(store, dry_run=True)
    tid = _messages_conv(store, "conv5")
    action = store.perform_action("archive", tid)
    store.pending_actions("messages")
    # A control whose label was NOT on the allow-list: the extension reports found+!allowed with no verb;
    # even a spoofed off-list verb is scrubbed to "" so the log can never say Bento would click 'delete'.
    store.note_messages_mirror_dryrun(
        action["id"], {"found": True, "allowed": False, "verb": "delete", "role": "button", "label_hash": "z9"}
    )
    [recent] = store.recent_messages_mirror("messages")
    assert recent["probe"]["allowed"] is False
    assert recent["probe"]["verb"] == ""  # scrubbed: only archive/read/unread survive


def test_messages_mirror_log_is_capped_at_40_per_account(store: Store) -> None:
    # Every queued action re-probes each cycle and adds a log row, so in a long dry-run the log must not
    # grow without bound. record_messages_mirror_dryrun keeps only the newest 40 rows per account.
    _enable_messages_mirror(store, dry_run=True)
    tid = _messages_conv(store, "capconv")
    action = store.perform_action("archive", tid)
    for _ in range(55):
        store.record_messages_mirror_dryrun(action["id"], {"found": True, "allowed": True, "verb": "archive"})
    count = store._conn.execute(
        "SELECT COUNT(*) AS n FROM messages_mirror_log WHERE account = ?", ("messages",)
    ).fetchone()["n"]
    assert count == 40


def test_backfill_messages_mirror_requeues_only_local_messages_actions(store: Store) -> None:
    # Actions applied in Bento while the mirror was OFF sit 'local'; turning it on mirrors them once.
    store.update_settings({"messages_mirror": {"enabled": False, "dry_run": True}})
    archive_tid = _messages_conv(store, "cA")
    trash_tid = _messages_conv(store, "cB")
    store.perform_action("archive", archive_tid)
    store.perform_action("trash", trash_tid)
    assert store.pending_actions("messages") == []  # both local while off

    _enable_messages_mirror(store, dry_run=True)
    assert store.backfill_messages_mirror() == 2  # both re-queued
    assert {e["action"] for e in store.pending_actions("messages")} == {"archive", "trash"}

    # Idempotent: a second enable/backfill finds nothing still 'local'.
    assert store.backfill_messages_mirror() == 0


def test_backfill_messages_mirror_leaves_non_mirrorable_and_unlocatable_local(store: Store) -> None:
    # The backfill re-queues ONLY mirrorable verbs on locatable Messages conversations. A star (not
    # mirrored to Messages) and an action on a derived id (not locatable in the web client) must stay
    # 'local' so enabling the mirror never surfaces them.
    _enable_messages_mirror(store, dry_run=True)
    starred = _messages_conv(store, "cStar")
    store.perform_action("star", starred)  # star: not in the mirror set -> stays local
    # An action on a derived Messages id (never locatable): inject it directly in state 'local'.
    now = datetime.now(UTC).isoformat()
    store._conn.execute(
        "INSERT INTO actions (actor, action, thread_id, account, gmail_thread_ids, undo, state, created_at, updated_at)"
        " VALUES ('web', 'archive', 'messages:derived:zz', 'messages', '[]', '{}', 'local', ?, ?)",
        (now, now),
    )
    store._conn.commit()

    assert store.backfill_messages_mirror() == 0  # neither is eligible
    states = {
        str(r["action"]): str(r["state"])
        for r in store._conn.execute("SELECT action, state FROM actions WHERE account = 'messages'")
    }
    assert states["star"] == "local"
    assert states["archive"] == "local"  # the derived-id archive stayed local


def test_messages_action_handed_out_with_no_report_is_held_not_failed(store: Store) -> None:
    # A Messages mirror action handed out but never reported (a dropped tab reply, a probe that never
    # finished) is a transport miss, not a refusal: past the report timeout it is HELD back to 'queued'
    # with its attempts untouched, rather than spending a terminal try toward failed-and-rolled-back.
    from bento.store import ACTION_REPORT_TIMEOUT

    _enable_messages_mirror(store, dry_run=True)
    tid = _messages_conv(store, "convHold")
    action = store.perform_action("archive", tid)
    [entry] = store.pending_actions("messages")  # hands it out: state -> 'sent'
    assert entry["id"] == action["id"]
    stale = (datetime.now(UTC) - ACTION_REPORT_TIMEOUT - timedelta(minutes=1)).isoformat()
    store._conn.execute("UPDATE actions SET updated_at = ? WHERE id = ?", (stale, action["id"]))
    store._conn.commit()

    store.accounts_with_pending_actions()  # triggers the stale-'sent' reclaim
    [(state, attempts, retries, retry_after)] = store._conn.execute(
        "SELECT state, attempts, retries, retry_after FROM actions WHERE id = ?", (action["id"],)
    ).fetchall()
    assert state == "queued"  # held back to the queue, not failed
    assert attempts == 0  # a hold spends no terminal try
    assert retries == 1  # it spends a (forgiving) retry instead
    assert retry_after != ""  # with a backoff, so it retries a little later rather than immediately


def _slack_msg(cid: str) -> IngestMessage:
    # Unique content per conversation so the rows don't collapse to one derived message id.
    return IngestMessage(
        subject=f"hi {cid}", from_address="a@example.com", snippet=cid, source="slack", source_thread_id=cid
    )


def _slack_unread_by_thread(store: Store) -> dict[str, int]:
    return {
        str(tid): int(u)
        for tid, u in store._conn.execute(
            "SELECT thread_id, MAX(unread) FROM messages WHERE source = 'slack' GROUP BY thread_id"
        )
    }


def test_set_slack_unread_mixed_and_consecutive_calls(store: Store) -> None:
    # set_slack_unread reconciles Slack read-state from the sidebar via a reused-and-cleared temp table.
    # Cover mixed states in one call, consecutive calls not leaking the prior call's rows, the returned
    # counts, and empty/duplicate inputs.
    store.upsert_messages("workspace", [_slack_msg("D1"), _slack_msg("D2"), _slack_msg("D3")])
    assert _slack_unread_by_thread(store) == {"slack:D1": 0, "slack:D2": 0, "slack:D3": 0}

    # Mixed: light D1; D2 reported read (already 0, so no change); D3 not listed, left as-is.
    assert store.set_slack_unread([("D1", True), ("D2", False)]) == (1, 0)
    assert _slack_unread_by_thread(store) == {"slack:D1": 1, "slack:D2": 0, "slack:D3": 0}

    # Consecutive call with DIFFERENT ids: the temp table must be cleared between calls, so the prior
    # call's D1/D2 rows don't bleed in. Light D3, clear D1; D2 (unlisted) stays as it was.
    assert store.set_slack_unread([("D3", True), ("D1", False)]) == (1, 1)
    assert _slack_unread_by_thread(store) == {"slack:D1": 0, "slack:D2": 0, "slack:D3": 1}

    # Empty input is a no-op; duplicates collapse to one row and count once.
    assert store.set_slack_unread([]) == (0, 0)
    assert store.set_slack_unread([("D2", True), ("D2", True)]) == (1, 0)
    assert _slack_unread_by_thread(store)["slack:D2"] == 1


def test_a_slack_mark_on_its_way_to_slack_is_not_undone_by_the_sidebar(store: Store) -> None:
    store.upsert_messages("workspace", [_slack_msg("D1")])
    action = store.perform_action("unread", "slack:D1")
    assert action is not None and action["state"] == "queued"
    assert store.set_slack_unread([("D1", False)]) == (0, 0)  # Slack hasn't heard yet: its "read" is stale
    [entry] = store.pending_actions("workspace")
    assert (entry["action"], entry["thread_id"]) == ("unread", "slack:D1")
    assert store.set_slack_unread([("D1", False)]) == (0, 0)  # nor while the extension is at it
    began = datetime.now(UTC).isoformat()
    store.complete_action(action["id"], ok=True)
    assert store.set_slack_unread([("D1", False)], observed_at=began) == (0, 0)  # read before Slack had it
    # Slack's sidebar lags its own state, and flipped the mark back 20 seconds later (a2984).
    for _ in range(2):
        assert store.set_slack_unread([("D1", False)], observed_at=datetime.now(UTC).isoformat()) == (0, 0)
    assert store.set_slack_unread([("D1", True)], observed_at=datetime.now(UTC).isoformat()) == (0, 0)  # confirmed
    assert store.set_slack_unread([("D1", False)], observed_at=began) == (0, 0)  # a read from before still can't
    assert store.set_slack_unread([("D1", False)], observed_at=datetime.now(UTC).isoformat()) == (0, 1)  # read there


def test_a_slack_read_mark_goes_out_and_the_stale_dot_does_not_come_back(store: Store) -> None:
    store.upsert_messages("workspace", [_slack_msg("D1")])
    store.set_slack_unread([("D1", True)])
    store.perform_action("read", "slack:D1")
    assert store.set_slack_unread([("D1", True)]) == (0, 0)
    [entry] = store.pending_actions("workspace")
    assert entry["action"] == "read"


def test_only_the_latest_slack_mark_goes_out_and_only_if_it_changed_something(store: Store) -> None:
    store.upsert_messages("workspace", [_slack_msg("D1")])
    store.perform_action("unread", "slack:D1")
    store.perform_action("read", "slack:D1")
    assert [e["action"] for e in store.pending_actions("workspace")] == ["read"]
    again = store.perform_action("read", "slack:D1")
    assert again is not None and again["state"] == "local"


def test_a_slack_channel_thread_or_any_other_slack_action_stays_in_bento(store: Store) -> None:
    store.upsert_messages("workspace", [_slack_msg("1735241234.001200"), _slack_msg("D1")])
    for verb, tid in (("unread", "slack:1735241234.001200"), ("archive", "slack:D1"), ("star", "slack:D1")):
        action = store.perform_action(verb, tid)
        assert action is not None and action["state"] == "local", (verb, tid)


def test_an_unreported_slack_mark_is_held_not_failed(store: Store) -> None:
    from bento.store import ACTION_REPORT_TIMEOUT

    store.upsert_messages("workspace", [_slack_msg("D1")])
    action = store.perform_action("unread", "slack:D1")
    assert action is not None
    store.pending_actions("workspace")
    stale = (datetime.now(UTC) - ACTION_REPORT_TIMEOUT - timedelta(minutes=1)).isoformat()
    store._conn.execute("UPDATE actions SET updated_at = ? WHERE id = ?", (stale, action["id"]))
    store._conn.commit()
    store.accounts_with_pending_actions()
    [row] = store._conn.execute("SELECT state, attempts, retries FROM actions WHERE id = ?", (action["id"],)).fetchall()
    assert tuple(row) == ("queued", 0, 1)


def test_a_slack_mark_slack_refuses_is_taken_back_in_bento(store: Store) -> None:
    store.upsert_messages("workspace", [_slack_msg("D1")])
    action = store.perform_action("unread", "slack:D1")
    assert action is not None
    for _ in range(3):  # ACTION_MAX_ATTEMPTS refusals
        store.pending_actions("workspace")
        store.complete_action(action["id"], ok=False, error="refused")
    assert _slack_unread_by_thread(store)["slack:D1"] == 0


def _slack_reactable(store: Store, tid: str, ts: str, permalink: str = "", **extra: Any) -> None:
    store.upsert_messages(
        "workspace",
        [
            IngestMessage(
                subject="hi",
                from_address="a@example.com",
                source="slack",
                source_message_id=ts,
                source_thread_id=tid,
                permalink=permalink,
                **extra,
            )
        ],
    )


def _slack_reactions(store: Store, ts: str) -> list[dict[str, Any]]:
    [(stored,)] = store._conn.execute("SELECT reactions FROM messages WHERE message_id = ?", (f"slack:{ts}",))
    return json.loads(stored) if stored else []


def test_a_slack_reaction_goes_out_with_where_its_message_is(store: Store) -> None:
    link = "https://acme.slack.com/archives"
    _slack_reactable(store, "D1", "1735241234.001200")
    in_dm_thread = f"{link}/D1/p1735241300000100?thread_ts=1735241234.001200&cid=D1"
    _slack_reactable(store, "D1", "1735241300.000100", in_dm_thread)
    _slack_reactable(store, "1735240000.000100", "1735240000.000100", f"{link}/C9/p1735240000000100")
    _slack_reactable(store, "1735240000.000100", "1735240005.000200")
    for tid, ts, place in (
        ("D1", "1735241234.001200", ("D1", "")),  # in the DM itself
        ("D1", "1735241300.000100", ("D1", "1735241234.001200")),  # in a thread inside the DM
        ("1735240000.000100", "1735240005.000200", ("C9", "1735240000.000100")),  # a channel thread's reply
    ):
        summary = store.queue_messenger_react(f"slack:{tid}", ts, "🎉")
        assert summary is not None and summary["state"] == "queued"
        [entry] = store.pending_actions("workspace")
        assert (entry["slack_conv_id"], entry["slack_root_ts"]) == place
        assert (entry["source_message_id"], entry["emoji"], entry["remove"]) == (ts, "🎉", False)


def test_a_slack_reaction_that_could_not_land_is_refused(store: Store) -> None:
    _slack_reactable(store, "D1", "1735241234.001200")
    _slack_reactable(store, "1735240000.000100", "1735240000.000100")  # no permalink: its channel isn't known
    assert store.queue_messenger_react("slack:D1", "1735241234.001200", "😆") is None  # not one of the six
    assert store.queue_messenger_react("slack:1735240000.000100", "1735240000.000100", "👍") is None
    assert store.pending_actions("workspace") == []


def _slack_react(store: Store, emoji: str, remove: bool = False) -> dict[str, Any]:
    summary = store.queue_messenger_react("slack:D1", "1735241234.001200", emoji, remove=remove)
    assert summary is not None
    return summary


def test_a_slack_reaction_changed_before_it_went_out_sends_only_the_last(store: Store) -> None:
    ts = "1735241234.001200"
    _slack_reactable(store, "D1", ts, reactions='[{"emoji":":eyes:","count":1,"mine":true}]', reactions_read=True)
    _slack_react(store, "👍")
    _slack_react(store, "🎉")
    assert [r["emoji"] for r in _slack_reactions(store, ts)] == ["🎉"]
    [entry] = store.pending_actions("workspace")
    # The 👀 Slack still has comes off too, though it was the 👍 that replaced it.
    assert (entry["emoji"], sorted(entry["replaces"])) == ("🎉", sorted(["👍", "👀"]))
    for _ in range(3):  # ACTION_MAX_ATTEMPTS refusals
        store.complete_action(entry["id"], ok=False, error="refused")
        store.pending_actions("workspace")
    assert [r["emoji"] for r in _slack_reactions(store, ts)] == ["👀"]  # Slack never saw the 👍


def test_a_slack_reaction_on_its_way_is_replaced_once_it_lands_or_not(store: Store) -> None:
    ts = "1735241234.001200"
    _slack_reactable(store, "D1", ts)
    first = _slack_react(store, "👍")
    store.pending_actions("workspace")
    second = _slack_react(store, "🎉")
    held = store.hold_action_not_ready(first["id"], "Slack went quiet")
    assert held is not None and held["state"] == "done"  # given up for the newer one, never sent after it
    [entry] = store.pending_actions("workspace")
    assert (entry["id"], entry["replaces"]) == (second["id"], ["👍"])


def test_a_slack_reaction_taken_back_before_it_went_out_still_takes_off_what_it_replaced(store: Store) -> None:
    ts = "1735241234.001200"
    _slack_reactable(store, "D1", ts, reactions='[{"emoji":":eyes:","count":1,"mine":true}]', reactions_read=True)
    _slack_react(store, "👍")
    _slack_react(store, "👍", remove=True)
    assert _slack_reactions(store, ts) == []
    [entry] = store.pending_actions("workspace")
    assert (entry["emoji"], entry["remove"], entry["replaces"]) == ("👍", True, ["👀"])


def test_a_slack_reaction_leaves_others_and_his_own_custom_one_alone(store: Store) -> None:
    ts = "1735241234.001200"
    stored = '[{"emoji":":eyes:","count":1},{"emoji":":party-parrot:","count":1,"mine":true}]'
    _slack_reactable(store, "D1", ts, reactions=stored, reactions_read=True)
    _slack_react(store, "✅")
    assert [r["emoji"] for r in _slack_reactions(store, ts)] == ["👀", ":party-parrot:", "✅"]
    [entry] = store.pending_actions("workspace")
    assert entry["replaces"] == []


def test_a_read_from_before_a_slack_reaction_changed_does_not_bring_the_old_one_back(store: Store) -> None:
    ts = "1735241234.001200"
    before = '[{"emoji":":eyes:","count":1,"mine":true}]'
    _slack_reactable(store, "D1", ts, reactions=before, reactions_read=True)
    _slack_react(store, "✅")
    _slack_reactable(store, "D1", ts, reactions=before, reactions_read=True)
    assert [r["emoji"] for r in _slack_reactions(store, ts)] == ["✅"]


def test_slack_reactions_are_handed_out_apart_from_the_rest(store: Store) -> None:
    ts = "1735241234.001200"
    _slack_reactable(store, "D1", ts)
    reaction = _slack_react(store, "👍")
    read = store.perform_action("unread", "slack:D1")
    assert read is not None and read["state"] == "queued"
    assert store.slack_accounts_with_reacts() == ["workspace"]
    assert [a["id"] for a in store.pending_actions("workspace", reacts=False)] == [read["id"]]
    assert [a["id"] for a in store.pending_actions("workspace", reacts=True)] == [reaction["id"]]
    assert store.slack_accounts_with_reacts() == []


def test_a_held_action_is_listed_with_its_reason_until_it_lands(store: Store) -> None:
    _slack_reactable(store, "D1", "1735241234.001200")
    reaction = _slack_react(store, "👍")
    assert store.held_actions() == []  # just asked for
    with store._tx():
        store._conn.execute("UPDATE actions SET created_at = '2026-01-01T00:00:00+00:00'")
    assert [(h["id"], h["reason"]) for h in store.held_actions()] == [(reaction["id"], "")]  # nobody came for it
    store.pending_actions("workspace")
    held = store.hold_action_not_ready(reaction["id"], "no open Slack tab")
    assert held is not None and held["due"] > ""
    listed = {"id": reaction["id"], "action": "react", "thread_id": "slack:D1", "reason": "no open Slack tab"}
    assert store.held_actions() == [{**listed, "emoji": "👍"}]
    with store._tx():
        store._conn.execute("UPDATE actions SET retry_after = ''")
    store.pending_actions("workspace")
    assert [h["id"] for h in store.held_actions()] == [reaction["id"]]  # being tried again
    store.complete_action(reaction["id"], ok=True)
    assert store.held_actions() == []


def test_slack_recipients_offer_his_own_dm_by_his_name(store: Store) -> None:
    def said(tid: str, ts: str, account: str = "workspace", **extra: Any) -> None:
        message = IngestMessage(source="slack", source_message_id=ts, source_thread_id=tid, chip="DM", **extra)
        store.upsert_messages(account, [message])

    said("DME", "1735241234.000100", from_name="Scott McCarty", from_address="self", to="me")
    said("DME", "1735241235.000100", from_name="", from_address="self", to="me")
    said("DJO", "1735241236.000100", from_name="Scott McCarty", from_address="self", to="Jo Park")
    said("DTO", "1735241237.000100", from_name="Tom Reed", to="me")  # only Tom has written: not a note to himself
    offered = {r["name"]: r["thread_id"] for r in store.recipients("slack", account="workspace")}
    assert offered == {"Scott McCarty (you)": "slack:DME", "Jo Park": "slack:DJO", "Tom Reed": "slack:DTO"}
    assert [r["thread_id"] for r in store.recipients("slack", account="workspace", q="scott")] == ["slack:DME"]
    said("DNN", "1735241238.000100", account="other", from_address="self", to="me")  # his name isn't known there
    assert store.recipients("slack", account="other") == [{"name": "Me (you)", "thread_id": "slack:DNN"}]


def test_slack_recipients_name_a_conversation_whoever_wrote_last(store: Store) -> None:
    def said(tid: str, second: int, sender: str, to: str) -> None:
        his = {"from_address": "self"} if sender == "Scott McCarty" else {}
        message = IngestMessage(
            source="slack",
            source_message_id=f"1735241{second}.000100",
            source_thread_id=tid,
            chip="DM",
            from_name=sender,
            to=to,
            **his,
        )
        store.upsert_messages("workspace", [message])

    def offered() -> dict[str, object]:
        return {str(r["name"]): r["thread_id"] for r in store.recipients("slack", account="workspace")}

    said("DJO", 100, "Scott McCarty", "Jo Park")
    said("DJO", 101, "Jo Park", "me")
    said("GAB", 102, "Scott McCarty", "Jo Park, Tom Reed")
    everyone = {"Jo Park": "slack:DJO", "Jo Park, Tom Reed": "slack:GAB"}
    assert offered() == everyone
    said("GAB", 103, "Tom Reed", "Jo Park, me")
    assert offered() == everyone
    said("DJO", 104, "", "me")  # a line whose sender Bento couldn't name says nothing new
    assert offered() == everyone


def test_slack_says_whose_reaction_it_is(store: Store) -> None:
    ts = "1735241234.001200"
    his = '[{"emoji":":heart:","count":2,"mine":true}]'
    theirs = '[{"emoji":":heart:","count":1}]'
    _slack_reactable(store, "D1", ts, reactions=his, reactions_read=True)
    assert _slack_reactions(store, ts) == [{"emoji": "❤️", "count": 2, "mine": True}]
    _slack_reactable(store, "D1", ts, reactions=theirs, reactions_read=True)  # he took his off in Slack
    assert _slack_reactions(store, ts) == [{"emoji": "❤️", "count": 1}]
    _slack_reactable(store, "D1", ts, reactions="", reactions_read=True)
    assert _slack_reactions(store, ts) == []


# ---- LinkedIn: a two-way source, modelled on messenger (and slack for always-queued) (a2820) ------------
_LI_TID = "linkedin:2-abc"
_LI_CID = "2-abc"


def _li_bubble(
    mid: str = "m1",
    *,
    cid: str = _LI_CID,
    own: bool = False,
    unread: bool = False,
    reactions: str = "",
    reactions_read: bool = False,
    chip: str = "DM",
    snippet: str = "see you then",
    ts: float = 1_700_000_000.0,
) -> IngestMessage:
    """A real LinkedIn bubble (prefix 'M'), the open-conversation shape."""
    return IngestMessage(
        source="linkedin",
        source_message_id=f"M{cid}_{mid}",
        source_thread_id=cid,
        from_name="me" if own else "Ned Porter",
        from_address="self" if own else "",
        to="Ned Porter",
        chip=chip,
        subject=snippet,
        snippet=snippet,
        body_text=snippet,
        unread=unread,
        reactions=reactions,
        reactions_read=reactions_read,
        ts=ts,
    )


def _li_list(
    mid: str = "h1",
    *,
    cid: str = _LI_CID,
    from_name: str = "Ned Porter",
    to: str = "Ned Porter",
    chip: str = "DM",
    snippet: str = "see you then",
    ts: float = 1_700_000_000.0,
    unread: bool = False,
    from_address: str = "",
    source: str = "linkedin",
) -> IngestMessage:
    """A LinkedIn conversation list-preview row (prefix 'L')."""
    return IngestMessage(
        source=source,
        unread=unread,
        from_address=from_address,
        source_message_id=f"L{cid}_{mid}",
        source_thread_id=cid,
        from_name=from_name,
        to=to,
        chip=chip,
        subject=snippet,
        snippet=snippet,
        body_text=snippet,
        ts=ts,
    )


def _li_reactions(store: Store, mid: str = "m1") -> list[dict[str, object]]:
    detail = store.get_thread(_LI_TID)
    assert detail is not None
    by_id = {m.message_id: m for m in detail.messages}
    return list(by_id[f"linkedin:M{_LI_CID}_{mid}"].reactions)


# item 1 -- drafts
def test_linkedin_draft_source_is_kept(store: Store) -> None:
    # A LinkedIn reply rides the shared draft/outbox queue: create_draft keeps source="linkedin" rather than
    # coercing it to gmail, so the send routes to the LinkedIn tab.
    draft = store.create_draft(account="linkedin", source="linkedin", kind="reply", thread_id=_LI_TID, body="ok")
    assert draft["source"] == "linkedin"


def test_linkedin_send_timeout_hint_names_linkedin(store: Store) -> None:
    draft = store.create_draft(account="linkedin", source="linkedin", kind="reply", thread_id=_LI_TID, body="ok")
    store.send_draft(draft["id"], store.arm_draft(draft["id"]) or "")
    store.pending_sends("linkedin")
    failed = store.complete_send(draft["id"], ok=False, error="no report; check whether it was sent before retrying")
    assert failed is not None
    assert failed["result"].endswith("check LinkedIn before retrying")


def test_linkedin_send_must_name_an_existing_conversation(store: Store) -> None:
    # A name is not an identity on LinkedIn, so a send with no thread_id is refused on the single send path --
    # nothing can bypass the web's own check (a2820).
    draft = store.create_draft(account="linkedin", source="linkedin", kind="compose", thread_id="", body="hi")
    refused = store.send_draft(draft["id"], store.arm_draft(draft["id"]) or "")
    assert refused is not None and "refused" in refused
    # Nor may it go into another service's thread (a From switched mid-compose).
    crossed = store.create_draft(account="linkedin", source="linkedin", kind="compose", thread_id="messenger:9")
    refused = store.send_draft(crossed["id"], store.arm_draft(crossed["id"]) or "")
    assert refused is not None and "refused" in refused
    # The same draft with a thread sends fine.
    into = store.create_draft(account="linkedin", source="linkedin", kind="reply", thread_id=_LI_TID, body="hi")
    ok = store.send_draft(into["id"], store.arm_draft(into["id"]) or "")
    assert ok is not None and "refused" not in ok and ok["state"] == "queued"


def test_people_pick_send_must_be_server_verified(store: Store) -> None:
    # A new-person send may go only to an id the service's own people search returned. A well-formed
    # linkedin:new:<id> that no search produced is refused even though its syntax is valid, so a forged or
    # guessed profile id can't send (gatehouse). The webserver passes the check; the store fails closed without it.
    tid = "linkedin:new:ABC123"
    # No verifier: the single send path can't confirm the pick against the search results, so it refuses.
    bare = store.create_draft(account="linkedin", source="linkedin", kind="compose", thread_id=tid, body="hi")
    refused = store.send_draft(bare["id"], store.arm_draft(bare["id"]) or "")
    assert refused is not None and "refused" in refused
    # A verifier that doesn't recognise the id (forged/guessed) is refused too.
    forged = store.create_draft(account="linkedin", source="linkedin", kind="compose", thread_id=tid, body="hi")
    refused = store.send_draft(forged["id"], store.arm_draft(forged["id"]) or "", verify_new_people=lambda *_: False)
    assert refused is not None and "refused" in refused
    # Verified against the service's results for this account and source, the same pick sends.
    seen: list[tuple[str, str, list[str]]] = []
    picked = store.create_draft(account="linkedin", source="linkedin", kind="compose", thread_id=tid, body="hi")

    def verify(account: str, source_id: str, ids: list[str]) -> bool:
        seen.append((account, source_id, ids))
        return True

    ok = store.send_draft(picked["id"], store.arm_draft(picked["id"]) or "", verify_new_people=verify)
    assert ok is not None and "refused" not in ok and ok["state"] == "queued"
    assert seen == [("linkedin", "linkedin", ["ABC123"])]


def test_slack_send_must_name_its_conversation(store: Store) -> None:
    # With no conversation or thread on the draft, the extension has nothing to check the open Slack page
    # against and would post wherever Slack is open, so the single send path refuses it (Dec 31 live QE).
    draft = store.create_draft(account="E1", source="slack", kind="compose", thread_id="", body="hi")
    refused = store.send_draft(draft["id"], store.arm_draft(draft["id"]) or "")
    assert refused is not None and "refused" in refused
    into = store.create_draft(account="E1", source="slack", kind="reply", thread_id="slack:E1:C1", slack_channel="C1")
    ok = store.send_draft(into["id"], store.arm_draft(into["id"]) or "")
    assert ok is not None and "refused" not in ok and ok["state"] == "queued"


# item 2 -- react
def test_linkedin_reactions_set() -> None:
    from bento.models import LINKEDIN_REACTIONS

    assert LINKEDIN_REACTIONS == ("👍", "❤", "👏", "😂", "😮", "😊")  # bare U+2764


def test_linkedin_react_is_always_queued_and_optimistic(store: Store) -> None:
    store.upsert_messages("linkedin", [_li_bubble("m1")])
    summary = store.queue_messenger_react(_LI_TID, f"M{_LI_CID}_m1", "👍")
    assert summary is not None
    assert summary["state"] == "queued"  # like Slack: always queued, no mirror toggle, never dry-run
    assert any(r["emoji"] == "👍" and r.get("mine") for r in _li_reactions(store))


def test_linkedin_react_replaces_his_last_one_like_slack(store: Store) -> None:
    # Picking another reaction replaces the last, on LinkedIn as on Slack (a2915). He held 👍; picking ❤ leaves
    # only ❤ his, and the 👍 it replaced rides out in ``replaces`` for the driver to take off.
    store.upsert_messages("linkedin", [_li_bubble("m1")])
    store.queue_messenger_react(_LI_TID, f"M{_LI_CID}_m1", "👍")
    store.queue_messenger_react(_LI_TID, f"M{_LI_CID}_m1", "❤")
    mine = {r["emoji"] for r in _li_reactions(store) if r.get("mine")}
    assert mine == {"❤"}
    [entry] = [p for p in store.pending_actions("linkedin") if p["action"] == "react"]
    assert (entry["emoji"], entry["replaces"]) == ("❤", ["👍"])


def test_linkedin_react_leaves_a_source_only_reaction_alone(store: Store) -> None:
    # A reaction he added in LinkedIn that Bento can't pick (not in LINKEDIN_REACTIONS) stays, exactly as Slack's.
    stored = '[{"emoji":"🔥","count":1,"mine":true}]'
    store.upsert_messages("linkedin", [_li_bubble("m1", reactions=stored, reactions_read=True)])
    store.queue_messenger_react(_LI_TID, f"M{_LI_CID}_m1", "👍")
    mine = {r["emoji"] for r in _li_reactions(store) if r.get("mine")}
    assert mine == {"🔥", "👍"}
    [entry] = [p for p in store.pending_actions("linkedin") if p["action"] == "react"]
    assert entry["replaces"] == []


def test_linkedin_react_recognises_a_scraped_heart_with_its_selector(store: Store) -> None:
    # LinkedIn's page stores ❤️ (U+2764 + U+FE0F); picking 👍 must still see it as the offered bare ❤ and take it
    # off, naming it in the form the page holds so the driver's pill match finds it (a2915).
    stored = '[{"emoji":"❤️","count":1,"mine":true}]'
    store.upsert_messages("linkedin", [_li_bubble("m1", reactions=stored, reactions_read=True)])
    store.queue_messenger_react(_LI_TID, f"M{_LI_CID}_m1", "👍")
    assert {r["emoji"] for r in _li_reactions(store) if r.get("mine")} == {"👍"}
    [entry] = [p for p in store.pending_actions("linkedin") if p["action"] == "react"]
    assert entry["replaces"] == ["❤️"]


def test_a_linkedin_reaction_on_its_way_gives_way_to_a_newer_one(store: Store) -> None:
    # A change of mind while the first reaction is on its way: the older one gives way rather than landing after and
    # undoing the newer, and the newer takes off what the older would have (a2915), as Slack already does.
    store.upsert_messages("linkedin", [_li_bubble("m1")])
    smid = f"M{_LI_CID}_m1"
    first = store.queue_messenger_react(_LI_TID, smid, "👍")
    store.pending_actions("linkedin")  # first handed out
    second = store.queue_messenger_react(_LI_TID, smid, "❤")
    held = store.hold_action_not_ready(first["id"], "LinkedIn went quiet")
    assert held is not None and held["state"] == "done"  # given up for the newer one, never sent after it
    [entry] = [p for p in store.pending_actions("linkedin") if p["action"] == "react"]
    assert (entry["id"], entry["replaces"]) == (second["id"], ["👍"])


def test_linkedin_react_rejects_unknown_emoji_and_preview_rows(store: Store) -> None:
    store.upsert_messages("linkedin", [_li_bubble("m1"), _li_list("h1")])
    assert store.queue_messenger_react(_LI_TID, f"M{_LI_CID}_m1", "🤯") is None  # not an offered reaction
    assert store.queue_messenger_react(_LI_TID, f"L{_LI_CID}_h1", "👍") is None  # a preview row has no bubble


def test_linkedin_authoritative_read_governs_ownership_like_slack(store: Store) -> None:
    # A row read authoritatively (reactions_read) is the truth including whose is "mine", same as slack.
    store.upsert_messages(
        "linkedin",
        [_li_bubble("m1", reactions='[{"emoji":"👍","count":2,"mine":true}]', reactions_read=True)],
    )
    assert _li_reactions(store) == [{"emoji": "👍", "count": 2, "mine": True}]
    # A later authoritative read with the emoji gone clears it (the read wins).
    store.upsert_messages("linkedin", [_li_bubble("m1", reactions="", reactions_read=True)])
    assert _li_reactions(store) == []


# item 3 -- perform_action
def test_linkedin_archive_unarchive_apply_locally_and_queue(store: Store) -> None:
    store.upsert_messages("linkedin", [_li_bubble("m1")])
    arch = store.perform_action("archive", _LI_TID)
    assert arch is not None and arch["state"] == "queued"
    un = store.perform_action("unarchive", _LI_TID)
    assert un is not None and un["state"] == "queued"


def test_linkedin_mute_unmute_are_allowed_and_queued(store: Store) -> None:
    store.upsert_messages("linkedin", [_li_bubble("m1")])
    assert store.perform_action("mute", _LI_TID)["state"] == "queued"
    assert store.perform_action("unmute", _LI_TID)["state"] == "queued"


def test_linkedin_read_unread_queue_only_when_changed_and_only_latest(store: Store) -> None:
    store.upsert_messages("linkedin", [_li_bubble("m1", unread=True)])
    # read changes something -> queued; a second read changes nothing -> local (share Slack's rule).
    assert store.perform_action("read", _LI_TID)["state"] == "queued"
    assert store.perform_action("read", _LI_TID)["state"] == "local"
    # unread then read: only the latest stays queued.
    store.perform_action("unread", _LI_TID)
    store.perform_action("read", _LI_TID)
    queued = [p for p in store.pending_actions("linkedin") if p["action"] in ("read", "unread")]
    assert len(queued) == 1 and queued[0]["action"] == "read"


@pytest.mark.parametrize("source", ["linkedin", "messages"])
def test_the_list_row_decides_unread_for_the_whole_chat(store: Store, source: str) -> None:
    thread_id = f"{source}:{_LI_CID}"
    store.update_settings({"messages_mirror": {"enabled": True, "dry_run": False}})

    def lit() -> int:
        sql = "SELECT MAX(unread) FROM messages WHERE thread_id = ?"
        return int(store._conn.execute(sql, (thread_id,)).fetchone()[0])

    def scrape(*, unread: bool) -> None:
        row = _li_list("h1", from_name="me", from_address="self", unread=unread, source=source)
        store.upsert_messages(source, [row])

    def land() -> None:
        store._conn.execute("UPDATE actions SET state = 'done' WHERE thread_id = ?", (thread_id,))
        store._conn.commit()

    scrape(unread=False)
    store.upsert_messages(source, [replace(_li_bubble("m1"), source=source)])
    # He marks it unread, though the last line is his. A look before the site has the mark doesn't undo it.
    store.perform_action("unread", thread_id)
    scrape(unread=False)
    assert lit() == 1
    land()
    scrape(unread=True)
    assert lit() == 1
    # He reads it on his phone: the message underneath goes read with the list row.
    scrape(unread=False)
    assert lit() == 0
    # A read mark on its way isn't undone by a look that still sees it unread.
    scrape(unread=True)
    store.perform_action("read", thread_id)
    scrape(unread=True)
    assert lit() == 0


def test_linkedin_delete_is_refused_unless_confirmed(store: Store) -> None:
    store.upsert_messages("linkedin", [_li_bubble("m1")])
    assert store.perform_action("delete", _LI_TID) is None  # irreversible -> refused without the confirm
    armed = store.perform_action("delete", _LI_TID, confirm_live=True)
    assert armed is not None and armed["state"] == "queued"


def test_a_linkedin_hold_names_the_linkedin_tab_not_the_gmail_tab(store: Store) -> None:
    # The hold handler is shared by every mirror; a LinkedIn tab-not-ready hold must name the LinkedIn tab,
    # not say "Gmail tab" (a2888, as for Messenger in a2795 live-QE #12). The source rides on the "linkedin:"
    # thread-id prefix.
    store.upsert_messages("linkedin", [_li_bubble("m1")])
    store.perform_action("archive", _LI_TID)
    action_id = next(p for p in store.pending_actions("linkedin") if p["action"] == "archive")["id"]
    held = store.hold_action_not_ready(action_id)  # no reason given -> the generic one is fabricated
    assert held is not None and held["state"] == "queued"
    result = store._conn.execute("SELECT result FROM actions WHERE id = ?", (action_id,)).fetchone()["result"]
    assert "LinkedIn tab" in result
    assert "Gmail" not in result


def test_a_hold_keeps_the_reason_the_tab_gave_even_without_a_waiting_prefix(store: Store) -> None:
    # Every held action must carry a reason. LinkedIn (and some Messenger/Messages paths) never used the
    # "waiting: " form a few sources do, so the reason it reports is kept as-is rather than dropped (a2888).
    store.upsert_messages("linkedin", [_li_bubble("m1")])
    store.perform_action("archive", _LI_TID)
    action_id = next(p for p in store.pending_actions("linkedin") if p["action"] == "archive")["id"]
    held = store.hold_action_not_ready(action_id, why="the conversation hasn't opened in LinkedIn yet")
    assert held is not None and held["state"] == "queued"
    result = store._conn.execute("SELECT result FROM actions WHERE id = ?", (action_id,)).fetchone()["result"]
    assert result == "the conversation hasn't opened in LinkedIn yet"


def test_linkedin_trash_and_spam_are_refused(store: Store) -> None:
    store.upsert_messages("linkedin", [_li_bubble("m1")])
    assert store.perform_action("trash", _LI_TID) is None  # LinkedIn has no Trash
    assert store.perform_action("spam", _LI_TID) is None  # report it in LinkedIn's own Report/Block


def test_linkedin_duplicate_queued_mirror_action_collapses(store: Store) -> None:
    store.upsert_messages("linkedin", [_li_bubble("m1")])
    store.perform_action("archive", _LI_TID)
    first = store.perform_action("mute", _LI_TID)
    second = store.perform_action("mute", _LI_TID)  # a second mute while one's in flight collapses into it
    assert first["id"] == second["id"]
    mutes = [p for p in store.pending_actions("linkedin") if p["action"] == "mute"]
    assert len(mutes) == 1


# item 4 -- pending_actions payload
def test_linkedin_pending_action_carries_source_and_thread_id(store: Store) -> None:
    store.upsert_messages("linkedin", [_li_bubble("m1")])
    store.perform_action("archive", _LI_TID)
    [entry] = [p for p in store.pending_actions("linkedin") if p["action"] == "archive"]
    assert entry["source"] == "linkedin"
    assert entry["linkedin_thread_id"] == _LI_CID  # the conversation id, no "linkedin:" prefix


def test_linkedin_pending_react_carries_its_payload(store: Store) -> None:
    store.upsert_messages("linkedin", [_li_bubble("m1")])
    store.queue_messenger_react(_LI_TID, f"M{_LI_CID}_m1", "👍", remove=True)
    [entry] = [p for p in store.pending_actions("linkedin") if p["action"] == "react"]
    assert entry["source"] == "linkedin"
    assert entry["linkedin_thread_id"] == _LI_CID
    assert entry["source_message_id"] == f"M{_LI_CID}_m1"
    assert entry["emoji"] == "👍"
    assert entry["remove"] is True


# item 5 -- recipients
def test_linkedin_recipients_names_the_other_party_and_drops_sponsored(store: Store) -> None:
    store.upsert_messages(
        "linkedin",
        [
            _li_list("h1", cid="2-aaa", to="Ned Porter"),
            _li_list("h2", cid="2-bbb", to="Dana Scully", chip="Group DM"),
            _li_list("h3", cid="2-ccc", to="An Ad", chip="Sponsored"),  # an ad: excluded
        ],
    )
    recs = store.messenger_recipients(source="linkedin")
    by_name = {r["name"]: r for r in recs}
    assert by_name["Ned Porter"]["thread_id"] == "linkedin:2-aaa"
    assert "Dana Scully" in by_name
    assert "An Ad" not in by_name  # Sponsored rows are left out
    assert all(set(r.keys()) == {"name", "thread_id"} for r in recs)  # the simpler {name, thread_id} shape


def test_linkedin_recipients_collapses_a_shared_name_to_no_thread(store: Store) -> None:
    # Two conversations with the same name (case-insensitively) are ambiguous: the name is offered once with
    # an empty thread_id so nothing is guessed.
    store.upsert_messages(
        "linkedin",
        [_li_list("h1", cid="2-aaa", to="John Smith"), _li_list("h2", cid="2-bbb", to="john smith")],
    )
    recs = [r for r in store.messenger_recipients(source="linkedin") if r["name"].casefold() == "john smith"]
    assert len(recs) == 1
    assert recs[0]["thread_id"] == ""


# item 6 -- preview hiding
def test_linkedin_preview_row_stays_when_it_is_the_newest_line(store: Store) -> None:
    # A new message known only from the list (its L row is newer than every bubble) must stay visible -- the
    # old rule hid the L wherever any bubble existed, losing the new line (a2820).
    store.upsert_messages("linkedin", [_li_bubble("m1", snippet="older", ts=1_700_000_000.0)])
    store.upsert_messages("linkedin", [_li_list("h1", snippet="a brand new line", ts=1_700_100_000.0)])
    detail = store.get_thread(_LI_TID)
    assert detail is not None
    assert any("new line" in (m.body_text or "") for m in detail.messages)  # the newer preview is shown


def test_linkedin_preview_row_is_hidden_behind_an_equal_or_newer_bubble(store: Store) -> None:
    store.upsert_messages("linkedin", [_li_list("h1", snippet="see you then", ts=1_700_000_000.0)])
    store.upsert_messages("linkedin", [_li_bubble("m1", snippet="a real reply", ts=1_700_000_000.0)])
    detail = store.get_thread(_LI_TID)
    assert detail is not None
    assert [m.message_id for m in detail.messages] == [f"linkedin:M{_LI_CID}_m1"]  # only the bubble


def test_linkedin_preview_row_is_hidden_by_same_snippet_within_the_hour(store: Store) -> None:
    store.upsert_messages("linkedin", [_li_list("h1", snippet="see you then", ts=1_700_003_000.0)])
    store.upsert_messages("linkedin", [_li_bubble("m1", snippet="see you then", ts=1_700_000_000.0)])  # ~50 min earlier
    detail = store.get_thread(_LI_TID)
    assert detail is not None
    assert [m.message_id for m in detail.messages] == [f"linkedin:M{_LI_CID}_m1"]  # same line -> preview hidden


# item 7 -- chips
def test_linkedin_chips_show_and_sponsored_stays_in_the_inbox(store: Store) -> None:
    for chip in ("DM", "Group DM", "InMail", "Other"):
        store.upsert_messages("linkedin", [_li_list(f"h-{chip}", cid=f"2-{chip}", chip=chip)])
    rows = {r.thread_id: r for r in store.list_threads(inbox_only=False, source="linkedin")}
    assert rows["linkedin:2-InMail"].chip == "InMail"  # the chip rides through to the list/header
    assert rows["linkedin:2-Other"].chip == "Other"
    # A Sponsored InMail follows LinkedIn's placement like any other and keeps its chip; it is NOT forced
    # out of the inbox at ingest (a2883, undoing a2820's ad force-out -- LinkedIn shows it in Focused).
    store.upsert_messages("linkedin", [_li_list("hs", cid="2-spon", chip="DM")])
    store._conn.execute("UPDATE messages SET in_inbox = 1 WHERE thread_id = 'linkedin:2-spon'")
    store._conn.commit()
    store.upsert_messages("linkedin", [_li_list("hs", cid="2-spon", chip="Sponsored")])
    row = store._conn.execute("SELECT in_inbox, chip FROM messages WHERE thread_id = 'linkedin:2-spon'").fetchone()
    assert int(row["in_inbox"]) == 1  # stays in the inbox
    assert row["chip"] == "Sponsored"  # and keeps the Sponsored chip


def test_group_title_dedupes_a_participant_seen_under_two_numbers(store: Store) -> None:
    # Google Messages can list the same person under two numbers or across two scrapes, spelling the
    # name with different spacing or case, which doubled the group title -- 'Group DM: Melina Boyce,
    # Dan Boyce, Dan Boyce, Melina Boyce' (a2886). Dedupe by normalised display name, first form kept.
    def row(mid: str, who: str, ts: float) -> IngestMessage:
        return IngestMessage(
            source="messages", source_message_id=mid, source_thread_id="g1", from_name=who, to="",
            chip="Group DM", subject="hi", snippet="hi", body_text="hi", ts=ts,
        )  # fmt: skip

    store.upsert_messages(
        "messages",
        [
            row("m1", "Melina Boyce", 1_700_000_000.0),
            row("m2", "Dan Boyce", 1_700_000_100.0),
            row("m3", "Dan  Boyce ", 1_700_000_200.0),  # twin: extra/space differences
            row("m4", "melina boyce", 1_700_000_300.0),  # twin: different case
        ],
    )
    detail = store.get_thread("messages:g1")
    assert detail is not None
    assert detail.participants == ("Melina Boyce", "Dan Boyce")  # each once, first spelling kept
    assert detail.title.split(" — ")[0] == "Group DM: Melina Boyce, Dan Boyce"


@pytest.mark.parametrize("source", ["linkedin", "messenger", "messages"])
def test_the_thread_list_counts_a_message_and_its_preview_once(store: Store, source: str) -> None:
    # Live: one message, held as its bubble and as the list's copy of it, read "Milo Sandberg, me 2" in the inbox
    # while opening it showed one. The list row must agree with the open thread, for every scraped chat (a2820).
    def row(
        mid: str, *, who: str = "Milo Sandberg", text: str = "see you then", ts: float = 1_700_000_000.0
    ) -> IngestMessage:
        own = who == "me"
        return IngestMessage(
            source=source,
            source_message_id=mid,
            source_thread_id="c1",
            from_name=who,
            from_address="self" if own else "",
            to="Milo Sandberg" if own else "me",
            chip="DM",
            subject=text,
            snippet=text,
            body_text=text + "\n" * mid.startswith("M"),
            ts=ts,
        )

    def listed() -> tuple[int, tuple[str, ...]]:
        [thread] = store.list_threads()
        detail = store.get_thread(f"{source}:c1")
        assert detail is not None
        assert thread.message_count == detail.message_count == len(detail.messages)
        return thread.message_count, thread.participants

    store.upsert_messages(source, [row("Lc1_h1", who="Someone Stale"), row("Mc1_a")])
    count, names = listed()
    assert count == 1
    assert not any("Someone" in name for name in names)  # the hidden preview names nobody
    answer = {"who": "me", "text": "ok", "ts": 1_700_000_060.0}
    store.upsert_messages(source, [row("Mc1_b", **answer), row("Lc1_h2", **answer)])  # the list shows it too
    assert listed()[0] == 2


@pytest.mark.parametrize("source", ["linkedin", "messages"])
def test_the_thread_list_counts_a_new_line_known_only_from_its_preview(store: Store, source: str) -> None:
    def row(mid: str, text: str, ts: float) -> IngestMessage:
        return IngestMessage(
            source=source, source_message_id=mid, source_thread_id="c1", from_name="Milo Sandberg", to="me", chip="DM",
            subject=text, snippet=text, body_text=text, ts=ts,
        )  # fmt: skip

    store.upsert_messages(source, [row("Mc1_a", "older", 1_700_000_000.0), row("Lc1_h", "brand new", 1_700_100_000.0)])
    [thread] = store.list_threads()
    detail = store.get_thread(f"{source}:c1")
    assert detail is not None
    assert thread.message_count == len(detail.messages) == 2


def test_older_linkedin_messages_collected_later_arrive_read_and_stay_out_of_the_inbox(store: Store) -> None:
    # The history walk files pages of old messages long after the conversation was put away (a2820).
    def row(mid: str, ts: float, **more: object) -> IngestMessage:
        text = f"line {mid}"
        return IngestMessage(
            source="linkedin", source_message_id=mid, source_thread_id="c1", from_name="Milo Sandberg", to="me",
            chip="DM", subject=text, snippet=text, body_text=text, ts=ts, **more,
        )  # fmt: skip

    store.upsert_messages("linkedin", [row("Lc1_h", 1_700_000_000.0), row("Mc1_new", 1_700_000_000.0)])
    store.set_inbox_truth("linkedin", "linkedin", {"Lc1_h"}, remove=False)
    assert store.perform_action("archive", "linkedin:c1") is not None
    store.upsert_messages("linkedin", [row(f"Mc1_{i}", 1_600_000_000.0 + i) for i in range(20)])
    [thread] = store.list_threads()
    assert (thread.message_count, thread.unread) == (21, False)
    inbox = store._conn.execute("SELECT COUNT(*) FROM messages WHERE in_inbox = 1").fetchone()[0]
    assert inbox == 0


def _linkedin_in_inbox(store: Store, chip: str = "DM") -> None:
    line = IngestMessage(
        source="linkedin", source_message_id="Lc1_h", source_thread_id="c1", from_name="Milo Sandberg", to="me",
        chip=chip, subject="hi", snippet="hi", body_text="hi", ts=1_700_000_000.0,
    )  # fmt: skip
    store.upsert_messages("linkedin", [line])
    store.set_inbox_truth("linkedin", "linkedin", {"Lc1_h"}, floor="2020-01-01T00:00:00", remove=False)


def _linkedin_is_in_inbox(store: Store) -> bool:
    return bool(store._conn.execute("SELECT MAX(in_inbox) FROM messages").fetchone()[0])


def test_linkedin_conversation_archived_on_linkedin_leaves_the_inbox_and_comes_back(store: Store) -> None:
    _linkedin_in_inbox(store)
    assert store.set_linkedin_places("linkedin", {"linkedin:c1": "away"}) == (0, 1)
    assert not _linkedin_is_in_inbox(store)
    # Another tab still holds the old list: repeating it must not bring the conversation back.
    store.set_inbox_truth("linkedin", "linkedin", {"Lc1_h"}, floor="2020-01-01T00:00:00", remove=False)
    assert not _linkedin_is_in_inbox(store)
    assert store.set_linkedin_places("linkedin", {"linkedin:c1": "inbox"}) == (1, 0)
    assert _linkedin_is_in_inbox(store)
    assert store.set_linkedin_places("linkedin", {"linkedin:c1": "inbox", "linkedin:unknown": "away"}) == (0, 0)


def test_linkedin_place_never_undoes_a_fresh_change_made_in_bento(store: Store) -> None:
    _linkedin_in_inbox(store)
    action = store.perform_action("archive", "linkedin:c1")
    assert action is not None
    assert store.set_linkedin_places("linkedin", {"linkedin:c1": "inbox"}) == (0, 0)  # still on its way
    store.complete_action(action["id"], ok=True)
    assert store.set_linkedin_places("linkedin", {"linkedin:c1": "inbox"}) == (0, 0)  # only just done
    now = datetime.now(UTC).isoformat
    assert store.set_linkedin_places("linkedin", {"linkedin:c1": "inbox"}, observed_at=now()) == (0, 0)  # lagging
    assert store.set_linkedin_places("linkedin", {"linkedin:c1": "away"}, observed_at=now()) == (0, 0)  # confirmed
    assert store.set_linkedin_places("linkedin", {"linkedin:c1": "inbox"}, observed_at=now()) == (1, 0)


@pytest.mark.parametrize("has_messages", [True, False])
def test_linkedin_archive_holds_when_its_list_line_is_stored_afresh(store: Store, has_messages: bool) -> None:
    # a2914, seen live: five seconds after the archive the same last message came back as a line with a new id and no
    # archive stamp, and the whole chat was in the inbox again while LinkedIn still had it archived.
    def line(mid: str, words: str, ts: float) -> None:
        row = IngestMessage(
            source="linkedin", source_message_id=mid, source_thread_id="c1", from_name="Milo Sandberg", to="me",
            chip="DM", subject=words, snippet=words, body_text=words, ts=ts,
        )  # fmt: skip
        store.upsert_messages("linkedin", [row])
        store.set_inbox_truth("linkedin", "linkedin", {mid}, floor="2020-01-01T00:00:00", remove=False)

    _linkedin_in_inbox(store)
    if has_messages:
        line("Mc1_h", "hi", 1_700_000_000.0)
    assert store.perform_action("archive", "linkedin:c1") is not None
    line("Lc1_h2", "hi, read differently", 1_700_000_000.0)
    line("Lc1_h3", "hi, and differently again", 1_700_000_000.0)
    assert not _linkedin_is_in_inbox(store)
    line("Lc1_new", "one more thing", datetime.now(UTC).timestamp() + 1)  # a real new message still brings it back
    assert _linkedin_is_in_inbox(store)


@pytest.mark.parametrize("refused", [True, False])
def test_a_linkedin_archive_taken_back_returns_a_chat_whose_list_line_was_replaced(store: Store, refused: bool) -> None:
    # a2914: the line the archive was made on is gone by then, so the one in its place must come back instead.
    _linkedin_in_inbox(store)
    action = store.perform_action("archive", "linkedin:c1", press=Press(hold=timedelta(seconds=0 if refused else 60)))
    assert action is not None
    line = IngestMessage(
        source="linkedin", source_message_id="Lc1_h2", source_thread_id="c1", from_name="Milo Sandberg", to="me",
        chip="DM", subject="hi!", snippet="hi!", body_text="hi!", ts=1_700_000_000.0,
    )  # fmt: skip
    store.upsert_messages("linkedin", [line])
    assert not _linkedin_is_in_inbox(store)
    if refused:
        store._conn.execute("UPDATE actions SET state = 'sent', attempts = 99")
        store._conn.commit()
        store.complete_action(int(action["id"]), ok=False, error="LinkedIn's menu doesn't offer that")
    else:
        store.undo_actions([int(action["id"])])
    assert _linkedin_is_in_inbox(store)
    assert store._conn.execute("SELECT archived_at FROM messages").fetchone()[0] == ""


def test_a_linkedin_tab_left_open_never_undoes_an_archive(store: Store) -> None:
    # a2914: its list still names the conversation long after. Only LinkedIn's own word on the place counts.
    _linkedin_in_inbox(store)
    assert store.perform_action("archive", "linkedin:c1") is not None
    store._conn.execute("UPDATE actions SET state = 'done', updated_at = '2026-01-01T00:00:00+00:00'")
    store._conn.commit()
    result = store.sweep_if_authoritative("linkedin", "linkedin", {"linkedin:c1"}, floor="2020-01-01T00:00:00")
    assert result["back"] == 0
    assert not _linkedin_is_in_inbox(store)
    assert store.set_linkedin_places("linkedin", {"linkedin:c1": "inbox"}) == (1, 0)
    assert _linkedin_is_in_inbox(store)


def test_linkedin_place_brings_a_sponsored_inmail_back_to_the_inbox(store: Store) -> None:
    # a2883: a Sponsored InMail that LinkedIn shows in Focused is brought back to Bento's inbox like any
    # other conversation (a2820 used to pin it out as an ad). This also restores rows an earlier build
    # forced out: one sitting out-and-archived returns when LinkedIn next places it in the inbox.
    _linkedin_in_inbox(store, chip="Sponsored")
    store._conn.execute("UPDATE messages SET in_inbox = 0, archived_at = '2026-01-01T00:00:00+00:00'")
    store._conn.commit()
    assert store.set_linkedin_places("linkedin", {"linkedin:c1": "inbox"}) == (1, 0)
    assert _linkedin_is_in_inbox(store)


def test_linkedin_conversation_missing_from_a_partial_list_stays_in_the_inbox(store: Store) -> None:
    _linkedin_in_inbox(store)
    store.set_inbox_truth("linkedin", "linkedin", {"Lother_h"}, floor="2020-01-01T00:00:00", remove=False)
    assert store.set_linkedin_places("linkedin", {"linkedin:other": "inbox"}) == (0, 0)
    assert _linkedin_is_in_inbox(store)


def test_linkedin_conversation_from_years_ago_that_linkedin_never_archived_comes_back(store: Store) -> None:
    # Bento called the archive done when the page only moved on. LinkedIn kept it in Other, and its last line is years
    # old, so the archive stamp outranked every list it was in.
    line = IngestMessage(
        source="linkedin", source_message_id="Lc1_h", source_thread_id="c1", from_name="Milo Sandberg", to="me",
        chip="Other", subject="hi", snippet="hi", body_text="hi", ts=1_458_000_000.0,
    )  # fmt: skip
    store.upsert_messages("linkedin", [line])
    store.set_inbox_truth("linkedin", "linkedin", {"Lc1_h"}, floor="2020-01-01T00:00:00", remove=False)
    assert store.perform_action("archive", "linkedin:c1") is not None
    store._conn.execute("UPDATE actions SET state = 'done', updated_at = '2026-01-01T00:00:00+00:00'")
    store._conn.commit()
    store.set_inbox_truth("linkedin", "linkedin", {"Lc1_h"}, floor="2020-01-01T00:00:00", remove=False)
    assert not _linkedin_is_in_inbox(store)
    assert store.set_linkedin_places("linkedin", {"linkedin:c1": "inbox"}) == (1, 0)
    assert _linkedin_is_in_inbox(store)
    assert [t.thread_id for t in store.list_threads(inbox_only=True)] == ["linkedin:c1"]


# ---- account URL (spec 003 S4a) --------------------------------------------


def test_account_url_migration_fills_fixed_and_leaves_gmail_slack_blank(tmp_path: Path) -> None:
    # An old db whose accounts table predates the url column: opening a Store must ALTER it in and
    # fill the single-URL drivers, leaving gmail and slack '' to learn their URL from a tab.
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE accounts (id INTEGER PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'gmail',"
        " address TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL DEFAULT '',"
        " color TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1)"
    )
    for kind, address in (
        ("gmail", "you@example.com"),
        ("slack", "T0123ABCD"),
        ("messages", "messages"),
        ("messenger", "messenger"),
        ("linkedin", "linkedin"),
    ):
        conn.execute("INSERT INTO accounts (kind, address) VALUES (?, ?)", (kind, address))
    conn.commit()
    conn.close()

    store = Store(path)
    try:
        columns = {r["name"] for r in store._conn.execute("PRAGMA table_info(accounts)")}
        assert "url" in columns  # migrated in
        urls = {a.kind: a.url for a in store.list_accounts()}
        assert urls["messages"] == "https://messages.google.com/web/"
        assert urls["messenger"] == "https://www.messenger.com/"
        assert urls["linkedin"] == "https://www.linkedin.com/messaging/"
        assert urls["gmail"] == ""  # learned from the first tab, not at migration
        assert urls["slack"] == ""
    finally:
        store.close()
    # Idempotent: reopening the same path must not fail on the already-present column.
    Store(path).close()


def test_upsert_account_sets_the_fixed_driver_url(store: Store) -> None:
    store.upsert_account("messages", "messages")
    store.upsert_account("gmail", "you@example.com")
    assert store.get_account("messages").url == "https://messages.google.com/web/"
    assert store.get_account("you@example.com").url == ""  # gmail learns it later


def test_learn_account_url_writes_only_onto_a_blank(store: Store) -> None:
    store.upsert_account("gmail", "you@example.com")
    acct = store.get_account("you@example.com")
    assert store.update_account(acct.id, status="approved", enabled=True) is not None

    assert store.learn_account_url("you@example.com", "https://mail.google.com/mail/u/1/") is True
    assert store.get_account("you@example.com").url == "https://mail.google.com/mail/u/1/"
    # A second learn does not overwrite a URL already known.
    assert store.learn_account_url("you@example.com", "https://mail.google.com/mail/u/9/") is False
    assert store.get_account("you@example.com").url == "https://mail.google.com/mail/u/1/"
    # A blank URL, an unknown address, or a fixed-URL account are all no-ops.
    assert store.learn_account_url("you@example.com", "") is False
    assert store.learn_account_url("nobody@example.com", "https://mail.google.com/mail/u/0/") is False
    store.upsert_account("messages", "messages")
    assert store.learn_account_url("messages", "https://messages.google.com/web/other") is False
    assert store.get_account("messages").url == "https://messages.google.com/web/"


def test_update_account_sets_url(store: Store) -> None:
    store.upsert_account("gmail", "you@example.com")
    acct = store.get_account("you@example.com")
    updated = store.update_account(acct.id, url="https://mail.google.com/mail/u/0/")
    assert updated is not None
    assert updated.url == "https://mail.google.com/mail/u/0/"


# --- a2892: the Messenger walk mechanism, generalized off SourceDescriptor.placement ---


def _linkedin_inbox_row(store: Store, cid: str, *, ts: datetime | None = None, account: str = "linkedin") -> None:
    """Insert one in-inbox LinkedIn row for thread ``linkedin:<cid>`` (a2892 generalized-sweep tests)."""
    received = (ts or datetime.now(UTC)).isoformat()
    store._conn.execute(
        "INSERT INTO messages (message_id, thread_id, source, account, eml, received_at, ts_utc, in_inbox, unread)"
        " VALUES (?,?,'linkedin',?,'{}',?,?,1,0)",
        (f"linkedin:L{cid}_x", f"linkedin:{cid}", account, received, received),
    )
    store._conn.commit()


def test_sweep_if_authoritative_is_source_generic_for_linkedin(store: Store) -> None:
    # a2892: the same walk mechanism Messenger uses, now descriptor-driven, sweeps a LinkedIn conversation
    # deleted at LinkedIn (absent from a complete conversation-list walk) while keeping one still listed.
    old = datetime.now(UTC) - timedelta(days=30)
    _linkedin_inbox_row(store, "keep", ts=old)
    _linkedin_inbox_row(store, "gone", ts=old)
    r = store.sweep_if_authoritative("linkedin", "linkedin", {"linkedin:keep"}, complete=True)
    assert r["applied"] is True
    assert r["removed"] == 1
    membership = dict(store._conn.execute("SELECT thread_id, in_inbox FROM messages").fetchall())
    assert membership == {"linkedin:keep": 1, "linkedin:gone": 0}
    reason = store._conn.execute("SELECT inbox_reason FROM messages WHERE thread_id='linkedin:gone'").fetchone()[0]
    assert reason == "gone-at-source"  # stamped from the descriptor's placement.gone_reason


def test_sweep_if_authoritative_partial_read_never_removes_below_its_floor_linkedin(store: Store) -> None:
    # a2892: a floored partial LinkedIn walk reaches only what it covered -- a conversation older than the
    # floor it never scrolled to is never taken for gone, so a partial read removes nothing below the floor.
    old = datetime.now(UTC) - timedelta(days=30)
    _linkedin_inbox_row(store, "keep", ts=datetime.now(UTC))
    _linkedin_inbox_row(store, "old_gone", ts=old)
    floor = (datetime.now(UTC) - timedelta(days=1)).isoformat()
    r = store.sweep_if_authoritative("linkedin", "linkedin", {"linkedin:keep"}, floor=floor)
    assert r["removed"] == 0  # old_gone is below the floor the walk reached
    assert _linkedin_is_in_inbox(store)


def test_messenger_sweep_state_is_keyed_per_source(store: Store) -> None:
    # a2892: the high-water bar is per (account, source), so two sources on one account never share a bar.
    old = datetime.now(UTC) - timedelta(days=30)
    for i in range(40):
        _messenger_inbox_row(store, f"m{i}", ts=old, account="me")
        _linkedin_inbox_row(store, f"l{i}", ts=old, account="me")
    store.sweep_if_authoritative("me", "messenger", {f"messenger:m{i}" for i in range(40)}, complete=True)
    store.sweep_if_authoritative("me", "linkedin", {f"linkedin:l{i}" for i in range(40)}, complete=True)
    bars = dict(store._conn.execute("SELECT source, high_water FROM inbox_sweep_state WHERE account='me'").fetchall())
    assert bars == {"messenger": 40, "linkedin": 40}


# --- a2893: replay to the platform every archive recorded 'local' while a mirror was off ---


def _enable_messenger_mirror(store: Store, *, dry_run: bool = True) -> None:
    store.update_settings({"messenger_mirror": {"enabled": True, "dry_run": dry_run}})


def test_backfill_local_mirror_replays_messenger_local_archives(store: Store) -> None:
    # a2893: an archive applied while the Messenger mirror was OFF sits 'local' (nothing reached Messenger);
    # turning the mirror on replays it, once and idempotently.
    store.update_settings({"messenger_mirror": {"enabled": False}})  # on by default since a2870
    _messenger_inbox_row(store, "cA", account="messenger")
    store.perform_action("archive", "messenger:cA")
    assert store.pending_actions("messenger") == []  # local while the mirror is off
    _enable_messenger_mirror(store, dry_run=True)
    assert store.backfill_local_mirror("messenger") == 1
    assert {e["action"] for e in store.pending_actions("messenger")} == {"archive"}
    assert store.backfill_local_mirror("messenger") == 0  # idempotent: no 'local' row left


def test_backfill_local_mirror_is_a_no_op_for_a_source_with_no_native_mirror(store: Store) -> None:
    # a2893: Slack has no native archive mirror (mirror_actions empty), so a local Slack action has nothing
    # to replay -- the backfill leaves it untouched.
    now = datetime.now(UTC).isoformat()
    store._conn.execute(
        "INSERT INTO actions (actor, action, thread_id, account, gmail_thread_ids, undo, state, created_at, updated_at)"
        " VALUES ('web', 'archive', 'slack:C1', 'slack', '[]', '{}', 'local', ?, ?)",
        (now, now),
    )
    store._conn.commit()
    assert store.backfill_local_mirror("slack") == 0
    assert store._conn.execute("SELECT state FROM actions WHERE thread_id='slack:C1'").fetchone()[0] == "local"
