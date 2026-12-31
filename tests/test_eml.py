# SPDX-License-Identifier: AGPL-3.0-or-later
"""Composing the canonical .eml from scraped fields."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from email import message_from_string
from email.message import EmailMessage
from zoneinfo import ZoneInfo

from bento.eml import (
    IngestMessage,
    _part_reactions,
    _reaction_senders,
    compose_eml,
    html_to_text,
    parse_date_utc,
    parse_display_date_utc,
    parse_eml,
)


def _parse(raw: str):
    return message_from_string(raw)


RAW_TEXT = (
    "From: Alice Example <alice@example.com>\r\n"
    "To: you@example.com\r\n"
    "Subject: Real Subject\r\n"
    "Date: Wed, 24 Dec 2025 10:00:00 +0000\r\n"
    'Content-Type: text/plain; charset="utf-8"\r\n'
    "\r\n"
    "This is the real body.\r\n"
)

RAW_MULTIPART = (
    "From: Bob <bob@example.com>\r\n"
    "Subject: Multi\r\n"
    "MIME-Version: 1.0\r\n"
    'Content-Type: multipart/alternative; boundary="b"\r\n'
    "\r\n"
    "--b\r\n"
    'Content-Type: text/plain; charset="utf-8"\r\n'
    "\r\n"
    "plain body here\r\n"
    "--b\r\n"
    'Content-Type: text/html; charset="utf-8"\r\n'
    "\r\n"
    "<p>html body here</p>\r\n"
    "--b--\r\n"
)


def test_compose_sets_core_headers() -> None:
    msg = IngestMessage(
        from_name="Alice Example",
        from_address="alice@example.com",
        to="you@example.com",
        subject="Lunch?",
        body_text="Are you free at noon?",
    )
    parsed = _parse(compose_eml(msg))
    assert parsed["Subject"] == "Lunch?"
    assert "alice@example.com" in parsed["From"]
    assert parsed["To"] == "you@example.com"
    assert parsed["Date"]  # always stamped


def test_body_falls_back_to_snippet_then_placeholder() -> None:
    assert "see attached" in compose_eml(IngestMessage(from_address="b@example.com", snippet="see attached"))
    assert "(no body captured)" in compose_eml(IngestMessage(from_address="b@example.com"))


def test_unparseable_date_does_not_raise_and_still_stamps() -> None:
    parsed = _parse(compose_eml(IngestMessage(from_address="b@example.com", date="Dec 24")))
    assert parsed["Date"]


def test_source_ids_recorded_as_headers() -> None:
    raw = compose_eml(
        IngestMessage(
            from_address="b@example.com",
            source="slack",
            source_message_id="m1",
            source_thread_id="t1",
        )
    )
    parsed = _parse(raw)
    assert parsed["X-Bento-Source"] == "slack"
    assert parsed["X-Bento-Source-Message-Id"] == "m1"
    assert parsed["X-Bento-Source-Thread-Id"] == "t1"


def test_html_added_as_alternative() -> None:
    raw = compose_eml(IngestMessage(from_address="b@example.com", body_text="hi", body_html="<p>hi</p>"))
    assert _parse(raw).is_multipart()


def test_from_json_coerces_and_ignores_unknown_keys() -> None:
    msg = IngestMessage.from_json(
        {"from_address": "a@example.com", "subject": 123, "junk": True, "source_message_id": ""}
    )
    assert msg.from_address == "a@example.com"
    assert msg.subject == ""  # non-string coerced to empty
    assert msg.source_message_id is None  # empty string -> None


def test_from_json_source_defaults_and_validates() -> None:
    assert IngestMessage.from_json({}).source == "gmail"  # default
    assert IngestMessage.from_json({}, default_source="slack").source == "slack"
    assert IngestMessage.from_json({"source": "slack"}).source == "slack"
    assert IngestMessage.from_json({"source": "bogus"}).source == "gmail"  # unknown -> default


def test_from_json_rejects_non_object() -> None:
    import pytest

    with pytest.raises(TypeError, match="must be a JSON object"):
        IngestMessage.from_json(["not", "an", "object"])


def test_from_json_reads_eml_field() -> None:
    assert IngestMessage.from_json({"eml": RAW_TEXT}).eml == RAW_TEXT
    assert IngestMessage.from_json({}).eml == ""  # default
    assert IngestMessage.from_json({"eml": 123}).eml == ""  # non-string coerced to empty


def test_parse_eml_reads_body_and_headers() -> None:
    parsed = parse_eml(RAW_TEXT)
    assert parsed is not None
    assert parsed.from_name == "Alice Example"
    assert parsed.from_address == "alice@example.com"
    assert parsed.to == "you@example.com"
    assert parsed.subject == "Real Subject"
    assert "This is the real body." in parsed.body_text
    assert parsed.body_html == ""  # no html part


def test_parse_eml_prefers_plain_and_keeps_html() -> None:
    parsed = parse_eml(RAW_MULTIPART)
    assert parsed is not None
    assert "plain body here" in parsed.body_text
    assert "html body here" in parsed.body_html


def test_html_to_text_strips_tags_and_drops_script_style() -> None:
    html = (
        "<html><head><style>p{color:red}</style><title>t</title></head>"
        "<body><p>Hello <b>Scott</b>,</p><div>Invoice ready.</div>"
        "<script>evil()</script><p>Thanks&nbsp;&amp; regards</p></body></html>"
    )
    text = html_to_text(html)
    assert "Hello Scott," in text
    assert "Invoice ready." in text
    assert "Thanks & regards" in text  # entities unescaped
    assert "evil" not in text  # script content dropped
    assert "color:red" not in text  # style content dropped
    assert "<" not in text and ">" not in text  # no tags survive


def test_html_to_text_blank_is_empty() -> None:
    assert html_to_text("") == ""
    assert html_to_text("   \n ") == ""


def test_parse_eml_derives_body_text_from_html_only() -> None:
    # HTML-only mail (no text/plain part) must still yield a searchable body_text.
    raw = (
        "From: a@b.com\r\nTo: c@d.com\r\nSubject: HTML only\r\n"
        "Content-Type: text/html; charset=utf-8\r\n\r\n"
        "<html><body><p>Only an HTML body here.</p></body></html>\r\n"
    )
    parsed = parse_eml(raw)
    assert parsed is not None
    assert "Only an HTML body here." in parsed.body_text
    assert "<p>" in parsed.body_html  # html kept intact for rendering


def test_parse_eml_empty_or_blank_is_none() -> None:
    assert parse_eml("") is None
    assert parse_eml("   \n  ") is None


def test_parse_eml_never_raises_on_garbage() -> None:
    # A lenient parser won't reject arbitrary text; the contract is only that it must not
    # raise -- a caller can still fall back to composing if the fields come back empty.
    assert parse_eml("this is not a real email at all") is not None


def test_from_json_coerces_ts_to_float_or_none() -> None:
    assert IngestMessage.from_json({"ts": 1700000000}).ts == 1700000000.0  # int -> float
    assert IngestMessage.from_json({"ts": 1700000000.5}).ts == 1700000000.5  # float kept
    assert IngestMessage.from_json({}).ts is None  # absent
    assert IngestMessage.from_json({"ts": "1700000000"}).ts is None  # string -> None
    assert IngestMessage.from_json({"ts": True}).ts is None  # bool is never a timestamp


def test_parse_date_utc_parses_and_normalises() -> None:
    # An RFC 5322 date with an offset is normalised to UTC.
    parsed = parse_date_utc("Wed, 24 Dec 2025 12:00:00 +0200")
    assert parsed == datetime(2025, 12, 24, 10, 0, 0, tzinfo=UTC)
    # A naive date is assumed UTC.
    naive = parse_date_utc("Wed, 24 Dec 2025 10:00:00")
    assert naive == datetime(2025, 12, 24, 10, 0, 0, tzinfo=UTC)


def test_parse_date_utc_none_on_unparseable_or_empty() -> None:
    assert parse_date_utc("") is None
    assert parse_date_utc("   ") is None
    assert parse_date_utc("3:14 PM") is None  # a Gmail DOM string, not RFC 5322


def test_parse_display_date_utc_reads_the_given_timezone() -> None:
    # Gmail's list date is a locale string with no offset. Read in the mailbox's zone, an evening
    # US/Eastern time crosses midnight into the next UTC day -- the bug (stamping UTC) kept it on
    # the wrong day.
    eastern = ZoneInfo("America/New_York")
    when = parse_display_date_utc("Sat, Dec 19, 2026, 10:08 PM", eastern)
    assert when == datetime(2026, 12, 20, 3, 8, tzinfo=UTC)


def test_parse_display_date_utc_defaults_to_utc() -> None:
    # No zone given: the naive time is taken as UTC (the historical behaviour, kept for callers
    # that have no configured zone).
    when = parse_display_date_utc("Sat, Dec 19, 2026, 10:08 PM")
    assert when == datetime(2026, 12, 19, 22, 8, tzinfo=UTC)


def test_parse_display_date_utc_honours_pm_unlike_rfc_parser() -> None:
    # The whole reason this parser exists: parsedate drops the PM. 1:28 PM must be hour 13.
    when = parse_display_date_utc("Fri, Dec 25, 2026, 1:28 PM")
    assert when == datetime(2026, 12, 25, 13, 28, tzinfo=UTC)


def test_parse_eml_reads_message_id_and_references() -> None:
    raw = (
        "From: b@example.com\r\n"
        "To: a@example.com\r\n"
        "Subject: Re: hi\r\n"
        "Message-ID: <reply@example.com>\r\n"
        "In-Reply-To: <orig@example.com>\r\n"
        "References: <orig@example.com> <mid@example.com>\r\n"
        "\r\n"
        "body\r\n"
    )
    parsed = parse_eml(raw)
    assert parsed is not None
    assert parsed.message_id == "<reply@example.com>"
    # References + In-Reply-To, deduped, own id excluded.
    assert parsed.references == ("<orig@example.com>", "<mid@example.com>")


# ---- Gmail reaction part: who reacted (a2875) -------------------------------------------------


def test_reaction_senders_accepts_strings_and_objects() -> None:
    assert _reaction_senders(["Alice", "Bob"]) == ["Alice", "Bob"]
    assert _reaction_senders([{"name": "N"}, {"displayName": "D"}, {"email": "e@x"}, {"address": "a@x"}]) == [
        "N",
        "D",
        "e@x",
        "a@x",
    ]
    assert _reaction_senders("not a list") == []
    # Extraction only; the store (normalize_reactions) trims and de-dupes, so no trimming is asserted here.
    assert _reaction_senders([1, {"no": "usable key"}, "Carol"]) == ["Carol"]


def _reaction_message(reaction_payload: str) -> EmailMessage:
    # A multipart whose one part is Gmail's text/vnd.google.email-reaction+json, the shape _part_reactions walks.
    msg = EmailMessage()
    msg["Subject"] = "hi"
    msg.set_content("body text")
    msg.make_mixed()
    reaction = EmailMessage()
    reaction.set_content(reaction_payload, subtype="vnd.google.email-reaction+json")
    msg.attach(reaction)
    return msg


def test_part_reactions_captures_senders_as_reactors() -> None:
    payload = json.dumps(
        {
            "reactions": [
                {"emoji": "🎉", "senders": ["Alice", {"name": "Bob"}, {"email": "c@example.com"}]},
                {"name": "fire", "count": 2},
            ]
        }
    )
    out = json.loads(_part_reactions(_reaction_message(payload)))
    # Count defaults to the number of senders; the reactor names ride along, and an entry with no
    # senders carries no ``reactors`` key.
    assert out == [
        {"emoji": "🎉", "count": 3, "reactors": ["Alice", "Bob", "c@example.com"]},
        {"emoji": ":fire:", "count": 2},
    ]
