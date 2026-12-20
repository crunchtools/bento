# SPDX-License-Identifier: AGPL-3.0-or-later
from datetime import datetime

from bento.mail import (
    FetchedMessage,
    Thread,
    _addresses,
    _bare_address,
    build_draft_spec,
    parse_messages,
    parse_search,
    reply_subject,
)

SEARCH = """Found 2 messages matching 'in:inbox':

\U0001f4e7 MESSAGES:
  1. Message ID: 1a28eedad6d3229e
     Web Link: https://mail.google.com/mail/u/0/#all/1a28eedad6d3229e
     Thread ID: 1a20948f240e7148
     Thread Link: https://mail.google.com/mail/u/0/#all/1a20948f240e7148
  2. Message ID: 1a26f0f7f60c0423
     Web Link: https://mail.google.com/mail/u/0/#all/1a26f0f7f60c0423
     Thread ID: 1a26f0f7f60c0423
"""

BATCH = """Retrieved 2 messages:

Message ID: 1a28e7d4510e4752
Subject: Re: Great Meeting You!
From: Henry Trowbridge <henry.trowbridge2@gmail.com>
Date: Sat, 19 Dec 2026 08:28:12 -0500
Message-ID: <CAHG7gd_uJgh@mail.gmail.com>
In-Reply-To: <CA+=sWc3je7@mail.gmail.com>
References: <a@mail.gmail.com> <b@mail.gmail.com>
To: Scott McCarty <scott.mccarty@gmail.com>
Web Link: https://mail.google.com/mail/u/0/#all/1a28e7d4510e4752

--- BODY ---
Scott,

Of course! Family is coming in today, keep me posted.

Henry

---

Message ID: 1a28a190a9816f5c
Subject: Experience Gained Article
From: "kane@appalachianadv.com" <kane@appalachianadv.com>
Date: Fri, 18 Dec 2026 17:00:26 +0000
Message-ID: <p9ud@kit-mail3.com>
To: <scott.mccarty@gmail.com>
List-Unsubscribe: <mailto:unsub@convertkit-mail.com>
Precedence: bulk
Web Link: https://mail.google.com/mail/u/0/#all/1a28a190a9816f5c

--- BODY ---
***********************
The Sporadic Newsletter
***********************
Welcome!
"""


def test_parse_search_pairs_ids_in_order():
    hits = parse_search(SEARCH)
    assert len(hits) == 2
    assert hits[0].message_id == "1a28eedad6d3229e"
    assert hits[0].thread_id == "1a20948f240e7148"
    assert hits[1].message_id == "1a26f0f7f60c0423"
    assert hits[1].thread_id == "1a26f0f7f60c0423"


def test_parse_search_empty():
    assert parse_search("No messages found for query: 'in:inbox nope'") == []


def test_parse_messages_headers_and_body():
    msgs = parse_messages(BATCH)
    assert len(msgs) == 2

    henry = msgs[0]
    assert henry.id == "1a28e7d4510e4752"
    assert henry.sender == "henry.trowbridge2@gmail.com"
    assert henry.sender_name == "Henry Trowbridge"
    assert "scott.mccarty@gmail.com" in henry.to
    assert henry.subject == "Re: Great Meeting You!"
    assert henry.rfc_message_id == "<CAHG7gd_uJgh@mail.gmail.com>"
    assert henry.has_list_unsubscribe is False
    assert henry.precedence is None
    assert "Of course!" in henry.body
    # The trailing block separator must not leak into the body.
    assert "---" not in henry.body
    assert henry.date is not None

    kane = msgs[1]
    assert kane.id == "1a28a190a9816f5c"
    assert kane.sender == "kane@appalachianadv.com"
    assert kane.has_list_unsubscribe is True
    assert kane.precedence == "bulk"
    assert kane.list_id is None
    # The newsletter signal the rules key on: unsubscribe header, no List-Id.
    assert kane.has_list_unsubscribe and kane.list_id is None


def test_parse_messages_single_without_header():
    one = """Subject: Hi there
From: Pat <pat@example.org>
Message-ID: <x@example.org>
To: owner@example.com

--- BODY ---
Just a quick note.
"""
    msgs = parse_messages(one)
    assert len(msgs) == 1
    assert msgs[0].sender == "pat@example.org"
    assert msgs[0].body == "Just a quick note."


def test_parse_messages_empty():
    assert parse_messages("") == []


def test_bare_address_forms():
    assert _bare_address("Henry Trowbridge <henry@gmail.com>") == (
        "henry@gmail.com",
        "Henry Trowbridge",
    )
    assert _bare_address('"Quoted Name" <q@x.com>') == ("q@x.com", "Quoted Name")
    assert _bare_address("plain@x.com") == ("plain@x.com", "")


def test_addresses_dedup_and_lowercase():
    assert _addresses("A <a@x.com>, B <B@X.com>, a@x.com") == ("a@x.com", "b@x.com")
    assert _addresses("") == ()


def test_reply_subject_collapses_re():
    assert reply_subject("Great meeting") == "Re: Great meeting"
    assert reply_subject("Re: Great meeting") == "Re: Great meeting"
    assert reply_subject("RE: re:  Great meeting") == "Re: Great meeting"
    assert reply_subject("") == "Re:"


EARLIER = datetime.fromisoformat("2026-01-01T00:00:00+00:00")
LATER = datetime.fromisoformat("2026-02-01T00:00:00+00:00")


def _msg(id_, sender, when, **kw):
    return FetchedMessage(
        id=id_,
        thread_id="t1",
        sender=sender,
        date=when,
        **kw,
    )


def test_thread_ordering_and_latest():
    early = _msg("m1", "a@x.com", EARLIER, subject="First")
    late = _msg("m2", "b@x.com", LATER, subject="Second")
    thread = Thread(thread_id="t1", messages=[late, early])
    assert [m.id for m in thread.sorted_messages] == ["m1", "m2"]
    assert thread.latest.id == "m2"
    assert thread.subject == "Second"


def test_date_without_timezone_parses_as_aware():
    # A Date header with no zone must become tz-aware, or sorting it against the aware
    # epoch/other messages would raise TypeError.
    block = (
        "Message ID: m1\nSubject: Hi\nFrom: a@x.com\n"
        "Date: Fri, 18 Dec 2026 09:00:00\nTo: owner@example.com\n\n"
        "--- BODY ---\nhello\n"
    )
    [msg] = parse_messages(block)
    assert msg.date is not None
    assert msg.date.tzinfo is not None


def test_undated_messages_sort_first_so_a_dated_one_is_latest():
    # An undated message is treated as oldest and keeps its input order, so a dated
    # message is always preferred as ``latest`` rather than a date-less one.
    undated = _msg("u1", "a@x.com", None, subject="No date")
    early = _msg("m1", "b@x.com", EARLIER, subject="First")
    late = _msg("m2", "c@x.com", LATER, subject="Second")
    thread = Thread(thread_id="t1", messages=[late, undated, early])
    assert [m.id for m in thread.sorted_messages] == ["u1", "m1", "m2"]
    assert thread.latest.id == "m2"


def test_build_draft_spec_targets_latest_message():
    latest = _msg(
        "m2",
        "henry@gmail.com",
        LATER,
        subject="Re: Great Meeting",
        rfc_message_id="<msg2@gmail.com>",
    )
    thread = Thread(thread_id="t1", messages=[latest])
    spec = build_draft_spec(thread, "my reply body")
    assert spec.thread_id == "t1"
    assert spec.to == "henry@gmail.com"
    assert spec.subject == "Re: Great Meeting"
    assert spec.in_reply_to == "<msg2@gmail.com>"
    assert spec.body == "my reply body"


def test_projection_preserves_classification_headers():
    m = _msg("m1", "list@x.com", None, to=("owner@example.com",), precedence="bulk")
    proj = m.projection()
    assert proj.sender == "list@x.com"
    assert proj.precedence == "bulk"
    assert proj.is_list_mail() is True
