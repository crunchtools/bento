# SPDX-License-Identifier: AGPL-3.0-or-later
"""The HTTP router -- exercised as a pure handle(...) with no socket."""

from __future__ import annotations

import base64
import copy
import json
import re
import ssl
import time
from datetime import UTC, datetime, timedelta
from email.message import EmailMessage
from pathlib import Path
from typing import Any

import pytest

from bento import webserver
from bento.eml import IngestMessage
from bento.store import DEFAULT_SETTINGS, SourceLabel, Store
from bento.sync import SyncResult
from bento.webserver import BentoApp


@pytest.fixture
def app(tmp_path: Path) -> BentoApp:
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("<html><body>Bento</body></html>", encoding="utf-8")
    (web / "app.js").write_text("// bento", encoding="utf-8")
    ext = tmp_path / "ext"
    ext.mkdir()
    (ext / "manifest.json").write_text("{}", encoding="utf-8")
    store = Store(":memory:")
    # A newly detected account stores nothing until approved; the tests ingest as this one.
    store.upsert_account("gmail", "you@example.com")
    store.update_account(store.get_account("you@example.com").id, status="approved", enabled=True)
    return BentoApp(store, web_dir=web, extension_dir=ext, version="9.9.9")


def _ingest(app: BentoApp, messages: list[dict], origin: str | None = None):
    body = json.dumps({"account": "you@example.com", "messages": messages}).encode()
    return app.handle("POST", "/api/ingest", origin, body)


def _approve_account(app: BentoApp, kind: str, address: str) -> None:
    """Register and approve an account so its ingested mail is stored and listed."""
    store = app._store
    store.upsert_account(kind, address)
    store.update_account(store.get_account(address).id, status="approved", enabled=True)


def test_ingest_learns_the_account_url_once(app: BentoApp) -> None:
    # A Gmail account starts with no URL (learned, not fixed); the first tab that syncs teaches it,
    # and a later tab on a different URL never overwrites it (learn_account_url writes only onto '').
    store = app._store
    assert store.get_account("you@example.com").url == ""

    def ingest_from(url: str, thread: str) -> int:
        body = json.dumps(
            {
                "account": "you@example.com",
                "account_url": url,
                "messages": [{"from_address": "a@example.com", "subject": "Hi", "source_thread_id": thread}],
            }
        ).encode()
        return app.handle("POST", "/api/ingest", None, body).status

    assert ingest_from("https://mail.google.com/mail/u/1/", "T1") == 200
    assert store.get_account("you@example.com").url == "https://mail.google.com/mail/u/1/"
    assert ingest_from("https://mail.google.com/mail/u/2/", "T2") == 200
    assert store.get_account("you@example.com").url == "https://mail.google.com/mail/u/1/"


def test_ingest_then_list_and_detail(app: BentoApp) -> None:
    r = _ingest(
        app,
        [
            {
                "from_name": "Alice",
                "from_address": "a@example.com",
                "subject": "Hi",
                "source_thread_id": "T1",
            },
            {
                "from_name": "Alice",
                "from_address": "a@example.com",
                "subject": "Re: Hi",
                "body_text": "yo",
                "source_thread_id": "T1",
            },
        ],
    )
    assert r.status == 200
    # ``new`` counts genuine inserts (not re-scrape updates); both messages are new here.
    assert json.loads(r.body) == {"stored": 2, "threads": 1, "new": 2}

    # Ingest no longer sets inbox membership (that's owned by the inbox-truth sweep), so the
    # just-ingested thread shows under All Mail, not the default All-inboxes view.
    r = app.handle("GET", "/api/threads?folder=allmail", None, b"")
    data = json.loads(r.body)
    assert data["count"] == 1
    tid = data["threads"][0]["thread_id"]

    r = app.handle("GET", f"/api/threads/{tid}", None, b"")
    detail = json.loads(r.body)
    assert len(detail["messages"]) == 2
    assert detail["summary"] is None
    assert detail["messages"][0]["eml"].startswith("From:")


def test_thread_not_found(app: BentoApp) -> None:
    assert app.handle("GET", "/api/threads/nope", None, b"").status == 404


def _ingest_long_thread(app: BentoApp, n: int) -> str:
    """Ingest ``n`` messages into one Gmail thread and return its id (oldest-first: m0 is the root)."""
    _ingest(
        app,
        [
            {
                "from_name": "Alice",
                "from_address": "a@example.com",
                "subject": f"m{i}",
                "body_text": f"body {i}",
                "source_thread_id": "LONG",
            }
            for i in range(n)
        ],
    )
    threads = json.loads(app.handle("GET", "/api/threads?folder=allmail", None, b"").body)["threads"]
    return next(t["thread_id"] for t in threads if t["message_count"] == n)


def test_thread_endpoint_pages_newest_then_older(app: BentoApp) -> None:
    # Page at the floor (10) over 25 messages, so the thread loads in three pages.
    app._store.update_settings({"thread_page_size": 10})
    tid = _ingest_long_thread(app, 25)

    first = json.loads(app.handle("GET", f"/api/threads/{tid}", None, b"").body)
    assert [m["subject"] for m in first["messages"]] == [f"m{i}" for i in range(15, 25)]
    assert first["message_count"] == 25
    assert first["older_cursor"]

    older = json.loads(app.handle("GET", f"/api/threads/{tid}?before={first['older_cursor']}", None, b"").body)
    assert [m["subject"] for m in older["messages"]] == [f"m{i}" for i in range(5, 15)]
    assert older["older_cursor"]

    last = json.loads(app.handle("GET", f"/api/threads/{tid}?before={older['older_cursor']}", None, b"").body)
    assert [m["subject"] for m in last["messages"]] == [f"m{i}" for i in range(5)]
    assert last["older_cursor"] == ""  # reached the start of the thread


def test_thread_endpoint_limit_param_overrides_page_size(app: BentoApp) -> None:
    tid = _ingest_long_thread(app, 5)
    detail = json.loads(app.handle("GET", f"/api/threads/{tid}?limit=10", None, b"").body)
    assert [m["subject"] for m in detail["messages"]] == ["m0", "m1", "m2", "m3", "m4"]
    assert detail["older_cursor"] == ""


def test_thread_page_size_setting_is_clamped(app: BentoApp) -> None:
    # A value below the floor is raised to the minimum, so a stray 1 can't page one message at a time.
    app._store.update_settings({"thread_page_size": 1})
    tid = _ingest_long_thread(app, 12)
    detail = json.loads(app.handle("GET", f"/api/threads/{tid}", None, b"").body)
    assert len(detail["messages"]) == webserver._THREAD_PAGE_MIN


def test_search_finds_matching_mail_and_excludes_the_rest(app: BentoApp) -> None:
    # /api/threads?q= searches ALL stored mail (not just the loaded view) and flags the response
    # search:true -- the contract the web app's search view and its result-row actions depend on.
    if not app._store._fts:
        pytest.skip("text search needs SQLite FTS5, absent in this build")
    _ingest(
        app,
        [
            {
                "from_name": "Alice",
                "from_address": "a@example.com",
                "subject": "Quarterly budget review",
                "body_text": "the numbers are inside",
                "source_thread_id": "TB",
            },
            {
                "from_name": "Bob",
                "from_address": "b@example.com",
                "subject": "Lunch plans",
                "body_text": "tacos on friday",
                "source_thread_id": "TL",
            },
        ],
    )
    data = json.loads(app.handle("GET", "/api/threads?q=budget", None, b"").body)
    assert data["search"] is True
    subjects = [t["subject"] for t in data["threads"]]
    assert "Quarterly budget review" in subjects
    assert "Lunch plans" not in subjects


def test_blank_query_is_not_a_search(app: BentoApp) -> None:
    # A whitespace-only q falls through to the normal folder view, never the search branch, so the
    # view doesn't flip to an empty search result on a stray space.
    data = json.loads(app.handle("GET", "/api/threads?q=%20%20", None, b"").body)
    assert "search" not in data


def test_timestamp_field_on_threads_and_detail(app: BentoApp) -> None:
    # The UI builder codes against a `timestamp` field (ISO-8601 UTC) on each thread row
    # and each message in the detail. A Slack ts flows through to both.
    _approve_account(app, "slack", "workspace")
    # The ts below is years old; set the window to "all mail" (0) so the row isn't filtered out.
    app._store.update_settings({"sync_window_days": 0})
    body = json.dumps(
        {
            "account": "workspace",
            "source": "slack",
            "messages": [
                {
                    "source_message_id": "1700000000.000100",
                    "subject": "hi",
                    "source_thread_id": "C1",
                    "ts": 1_700_000_000,
                },
            ],
        }
    ).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200

    threads = json.loads(app.handle("GET", "/api/threads?folder=allmail", None, b"").body)["threads"]
    assert threads[0]["timestamp"] == "2023-11-14T22:13:20+00:00"

    detail = json.loads(app.handle("GET", "/api/threads/slack:C1", None, b"").body)
    assert detail["messages"][0]["timestamp"] == "2023-11-14T22:13:20+00:00"


def _ingest_slack_thread(app: BentoApp, source_thread_id: str) -> None:
    body = json.dumps(
        {
            "account": "workspace",
            "source": "slack",
            "messages": [
                {
                    "source_message_id": f"1700000000.{sum(source_thread_id.encode()):06}",
                    "subject": "hi",
                    "source_thread_id": source_thread_id,
                    "ts": 1_700_000_000,
                },
            ],
        }
    ).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200


def test_slack_reply_draft_names_its_conversation_for_the_send_guard(app: BentoApp) -> None:
    # A Slack reply draft must carry slack_channel so the extension refuses to post into the wrong
    # place: a DM / group DM / standalone reply carries the conversation id; a channel-thread reply
    # carries the root ts. Either is the thread_id minus the "slack:" prefix.
    _approve_account(app, "slack", "workspace")
    app._store.update_settings({"sync_window_days": 0})

    _ingest_slack_thread(app, "D0ABC123")
    dm = json.loads(
        app.handle(
            "POST", "/api/drafts", None, json.dumps({"kind": "reply", "thread_id": "slack:D0ABC123"}).encode()
        ).body
    )
    assert dm["source"] == "slack"
    assert dm["slack_channel"] == "D0ABC123"
    # A DM / group DM's conversation id IS the id Bento opens: slack_conv_id mirrors slack_channel.
    assert dm["slack_conv_id"] == "D0ABC123"

    _ingest_slack_thread(app, "1735241234.001200")
    thread = json.loads(
        app.handle(
            "POST",
            "/api/drafts",
            None,
            json.dumps({"kind": "reply", "thread_id": "slack:1735241234.001200"}).encode(),
        ).body
    )
    assert thread["slack_channel"] == "1735241234.001200"


def test_slack_channel_reply_draft_carries_the_channel_id_from_the_permalink(app: BentoApp) -> None:
    # A channel-thread reply's thread_id is the root ts, so Bento can't open the channel from it alone.
    # The channel id is recovered from the message permalink (…/archives/<CHANNEL>/p<ts>) into
    # slack_conv_id, so the extension can navigate the Slack tab to the channel thread itself.
    _approve_account(app, "slack", "workspace")
    app._store.update_settings({"sync_window_days": 0})
    body = json.dumps(
        {
            "account": "workspace",
            "source": "slack",
            "messages": [
                {
                    "source_message_id": "1735241234.001200",
                    "subject": "hi",
                    "source_thread_id": "1735241234.001200",
                    "ts": 1_700_000_000,
                    "permalink": "https://acme.slack.com/archives/C0CHAN99/p1735241234001200",
                },
            ],
        }
    ).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200
    draft = json.loads(
        app.handle(
            "POST",
            "/api/drafts",
            None,
            json.dumps({"kind": "reply", "thread_id": "slack:1735241234.001200"}).encode(),
        ).body
    )
    assert draft["slack_channel"] == "1735241234.001200"  # the guard target (root ts)
    assert draft["slack_conv_id"] == "C0CHAN99"  # the channel to open, from the permalink


def _slack_reply(app: BentoApp, thread_id: str, **more: str) -> tuple[int, dict]:
    body = json.dumps({"kind": "reply", "thread_id": thread_id, **more}).encode()
    made = app.handle("POST", "/api/drafts", None, body)
    return made.status, json.loads(made.body)


def _ingest_slack_lines(app: BentoApp, thread: str, chip: str, lines: list[dict]) -> None:
    _approve_account(app, "slack", "workspace")
    app._store.update_settings({"sync_window_days": 0})
    messages = [{"source_thread_id": thread, "chip": chip, "to": "Alex", "subject": "x", **line} for line in lines]
    body = json.dumps({"account": "workspace", "source": "slack", "messages": messages}).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200


@pytest.mark.parametrize(("conv", "chip"), [("D0ABC123", "DM"), ("C0GROUP1", "Group DM")])
def test_slack_reply_on_a_message_in_a_dm_goes_in_that_messages_thread(app: BentoApp, conv: str, chip: str) -> None:
    # A DM is one Bento conversation, so the conversation alone can't say which message is answered: the reply went
    # out as an ordinary message (a2910). A message that is itself a reply is answered in the thread it is in.
    first, reply = "1735241234.001200", "1735241300.000300"
    link = f"https://acme.slack.com/archives/{conv}/p1735241300000300?thread_ts={first}&cid={conv}"
    _ingest_slack_lines(app, conv, chip, [
        {"source_message_id": first, "from_name": "Alex", "body_text": "Lunch on Friday?", "ts": 1_735_241_234},
        {"source_message_id": reply, "from_name": "me", "from_address": "self", "body_text": "Yes", "ts": 1_735_241_300,
         "permalink": link},
    ])  # fmt: skip
    thread = f"slack:{conv}"
    for clicked, who, words in ((first, "Alex", "Lunch on Friday?"), (reply, "yourself", "Yes")):
        status, draft = _slack_reply(app, thread, message_id=f"slack:{clicked}")
        assert status == 200
        assert (draft["slack_channel"], draft["slack_conv_id"], draft["reply_to_message_id"]) == (first, conv, clicked)
        reopened = json.loads(app.handle("GET", f"/api/drafts/{draft['id']}", None, b"").body)
        for shown in (draft["replying_to"], reopened["replying_to"]):
            assert (shown["from"], shown["text"]) == (who, words)
            assert shown["conversation"]
    # The button under the conversation answers no one message: an ordinary message, and the editor can say so.
    _, plain = _slack_reply(app, thread)
    assert (plain["slack_channel"], plain["reply_to_message_id"]) == (conv, "")
    assert (plain["replying_to"]["from"], plain["replying_to"]["text"]) == ("", "")


def test_slack_reply_on_a_message_in_a_channel_thread_stays_in_that_thread(app: BentoApp) -> None:
    root, later = "1735241234.001200", "1735241300.000300"
    link = f"https://acme.slack.com/archives/C0CHAN99/p1735241300000300?thread_ts={root}&cid=C0CHAN99"
    _ingest_slack_lines(app, root, "#general", [
        {"source_message_id": root, "from_name": "Alex", "body_text": "Deploy?", "ts": 1_735_241_234},
        {"source_message_id": later, "from_name": "Sam", "body_text": "Done", "ts": 1_735_241_300, "permalink": link},
    ])  # fmt: skip
    for clicked in (root, later):
        _, draft = _slack_reply(app, f"slack:{root}", message_id=f"slack:{clicked}")
        assert (draft["slack_channel"], draft["slack_conv_id"]) == (root, "C0CHAN99")


def test_slack_reply_on_a_message_bento_cannot_place_is_refused_not_sent_to_the_conversation(app: BentoApp) -> None:
    _ingest_slack_lines(app, "D0ABC123", "DM", [
        {"source_message_id": "1735241234.001200", "from_name": "Alex", "body_text": "hi", "ts": 1_735_241_234},
        {"source_message_id": "odd", "from_name": "Alex", "body_text": "no Slack id", "ts": 1_735_241_235},
    ])  # fmt: skip
    for unplaced in ("slack:odd", "slack:1735249999.000100"):  # one Slack never named so, one from elsewhere
        status, said = _slack_reply(app, "slack:D0ABC123", message_id=unplaced)
        assert status == 400
        assert "which Slack thread" in said["error"]
    assert json.loads(app.handle("GET", "/api/drafts", None, b"").body)["drafts"] == []


def test_slack_reply_draft_on_a_derived_thread_has_no_conversation(app: BentoApp) -> None:
    # A derived/placeholder thread ("slack:derived:…") is Bento-synthesised, not a real Slack channel
    # or ts, so there is nothing to post a reply into: slack_channel must stay empty (the guard then
    # falls back to the workspace match rather than claiming a conversation).
    _approve_account(app, "slack", "workspace")
    app._store.update_settings({"sync_window_days": 0})
    _ingest_slack_thread(app, "derived:abc123")
    draft = json.loads(
        app.handle(
            "POST", "/api/drafts", None, json.dumps({"kind": "reply", "thread_id": "slack:derived:abc123"}).encode()
        ).body
    )
    assert draft["source"] == "slack"
    assert draft["slack_channel"] == ""
    assert draft["slack_conv_id"] == ""  # nothing to open for a synthesised thread


def test_slack_conv_from_permalink_helper() -> None:
    # The permalink->channel-id helper: the /archives/<id>/ segment, or "" when absent/malformed.
    from bento.store import slack_conv_from_permalink

    assert slack_conv_from_permalink("https://acme.slack.com/archives/C0CHAN99/p1735241234001200") == "C0CHAN99"
    assert slack_conv_from_permalink("https://acme.slack.com/archives/C0CHAN99") == "C0CHAN99"  # no trailing slash
    assert slack_conv_from_permalink("https://acme.slack.com/team/U123") == ""  # no /archives/ segment
    assert slack_conv_from_permalink("") == ""


def _slack_thread_unread(app: BentoApp, thread_id: str) -> bool:
    threads = json.loads(app.handle("GET", "/api/threads?folder=allmail", None, b"").body)["threads"]
    row = next(t for t in threads if t["thread_id"] == thread_id)
    return bool(row["unread"])


def test_slack_unread_lights_and_clears_the_dot_from_the_sidebar(app: BentoApp) -> None:
    # Slack read-state comes from the extension's sidebar scrape (the web API doesn't expose it on Grid).
    # A conversation reported unread lights the thread's dot; reported read clears it; a conversation the
    # scrape didn't list is left as-is; an incomplete read (sidebar not found) changes nothing.
    _approve_account(app, "slack", "workspace")
    app._store.update_settings({"sync_window_days": 0})
    _ingest_slack_thread(app, "D0UNREAD1")
    _ingest_slack_thread(app, "D0OTHER2")
    assert _slack_thread_unread(app, "slack:D0UNREAD1") is False

    def post_unread(rows: list[dict], complete: bool = True) -> dict:
        return json.loads(
            app.handle(
                "POST", "/api/slack-unread", None, json.dumps({"rows": rows, "complete": complete}).encode()
            ).body
        )

    # Mark D0UNREAD1 unread, leave D0OTHER2 untouched (not listed).
    assert post_unread([{"cid": "D0UNREAD1", "unread": True}])["applied"] is True
    assert _slack_thread_unread(app, "slack:D0UNREAD1") is True
    assert _slack_thread_unread(app, "slack:D0OTHER2") is False

    # Reading it clears the dot.
    post_unread([{"cid": "D0UNREAD1", "unread": False}])
    assert _slack_thread_unread(app, "slack:D0UNREAD1") is False

    # An incomplete read (sidebar not found) must not clear a lit dot.
    post_unread([{"cid": "D0UNREAD1", "unread": True}])
    assert post_unread([{"cid": "D0UNREAD1", "unread": False}], complete=False)["applied"] is False
    assert _slack_thread_unread(app, "slack:D0UNREAD1") is True


def test_gmail_reply_draft_has_no_slack_channel(app: BentoApp) -> None:
    # The guard is Slack-only: a non-Slack reply never carries a slack_channel.
    _approve_account(app, "gmail", "you@example.com")
    app._store.update_settings({"sync_window_days": 0})
    body = json.dumps(
        {
            "account": "you@example.com",
            "source": "gmail",
            "messages": [
                {"source_message_id": "g1", "subject": "hi", "source_thread_id": "T1", "ts": 1_700_000_000},
            ],
        }
    ).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200
    draft = json.loads(
        app.handle("POST", "/api/drafts", None, json.dumps({"kind": "reply", "thread_id": "gmail:T1"}).encode()).body
    )
    assert draft["slack_channel"] == ""


def test_messages_photo_ingests_renders_a_url_and_serves_the_bytes(app: BentoApp) -> None:
    # A 1x1 PNG, base64 -- the bytes a content script captures from a rendered Messages image.
    png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
    _approve_account(app, "messages", "messages")
    app._store.update_settings({"sync_window_days": 0})
    body = json.dumps(
        {
            "account": "messages",
            "source": "messages",
            "messages": [
                {
                    "source_message_id": "p1",
                    "subject": "beach",
                    "source_thread_id": "cidphoto",
                    "ts": 1_700_000_000,
                    "photos": [{"id": "pic1", "mime": "image/png", "data": png_b64}],
                }
            ],
        }
    ).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200

    detail = json.loads(app.handle("GET", "/api/threads/messages:cidphoto", None, b"").body)
    photos = detail["messages"][0]["photos"]
    assert photos == [{"id": "pic1", "mime": "image/png", "url": "/api/media?id=pic1"}]

    # The url serves the stored bytes as an image, from Bento's own store (never an origin).
    served = app.handle("GET", "/api/media?id=pic1", None, b"")
    assert served.status == 200
    assert served.content_type == "image/png"
    assert served.body.startswith(b"\x89PNG")
    # An unknown id is a 404 (the reader simply shows nothing).
    assert app.handle("GET", "/api/media?id=nope", None, b"").status == 404


def test_gmail_attachments_are_listed_by_name_and_open(app: BentoApp) -> None:
    mail = EmailMessage()
    mail["Subject"] = "Files"
    mail["From"] = "a@example.com"
    mail.set_content("see attached")
    mail.add_attachment(b"%PDF-1.7 x", maintype="application", subtype="octet-stream", filename="Q3 report é.pdf")
    mail.add_attachment(b"\x89PNG\r\n", maintype="image", subtype="png", filename="chart.png")
    mail.add_attachment(b"<script>1</script>", maintype="text", subtype="html", filename="page.html")
    mail.add_attachment(
        b"\x89PNG", maintype="image", subtype="png", filename="logo.png", disposition="inline", cid="<logo@x>"
    )
    row = {"source_message_id": "m1", "source_thread_id": "t1", "subject": "Files", "eml": mail.as_string()}
    body = json.dumps({"account": "you@example.com", "source": "gmail", "messages": [row]}).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200

    detail = json.loads(app.handle("GET", "/api/threads/gmail:t1", None, b"").body)
    files = detail["messages"][0]["files"]
    # The logo the body places itself is not a file to list.
    assert [f["name"] for f in files] == ["Q3 report é.pdf", "chart.png", "page.html"]

    pdf, png, page = (app.handle("GET", f["url"], None, b"") for f in files)
    assert (pdf.status, pdf.content_type, pdf.body) == (200, "application/pdf", b"%PDF-1.7 x")
    assert pdf.extra_headers["Content-Disposition"] == "inline; filename*=UTF-8''Q3%20report%20%C3%A9.pdf"
    assert (png.content_type, png.body) == ("image/png", b"\x89PNG\r\n")
    # A sender's HTML must never run on Bento's origin: it can only be downloaded.
    assert page.content_type == "application/octet-stream"
    assert page.extra_headers["Content-Disposition"].startswith("attachment;")
    assert page.extra_headers["X-Content-Type-Options"] == "nosniff"

    # Too big for one request: the extension leaves the file's contents out and keeps its name.
    emptied = mail.as_string().replace(base64.b64encode(b"%PDF-1.7 x").decode(), "")
    app._store.set_message_body("gmail:m1", emptied)
    detail = json.loads(app.handle("GET", "/api/threads/gmail:t1", None, b"").body)
    assert [(f["name"], bool(f["url"])) for f in detail["messages"][0]["files"]] == [
        ("Q3 report é.pdf", False),
        ("chart.png", True),
        ("page.html", True),
    ]

    for bad in ("id=gmail:m1&n=9", "id=gmail:m1&n=-1", "id=gmail:m1&n=x", "id=gmail:nope&n=0", ""):
        assert app.handle("GET", "/api/attachment?" + bad, None, b"").status == 404


def test_diag_logs_and_returns_ok(app: BentoApp, caplog: pytest.LogCaptureFixture) -> None:
    report = {
        "type": "scrape",
        "account_n": 1,
        "rows": 12,
        "had_thread_id": True,
        "ik_found": False,
        "last_fetch_status": 200,
        "note": "ok",
    }
    with caplog.at_level("INFO", logger="bento.server"):
        r = app.handle("POST", "/api/diag", None, json.dumps(report).encode())
    assert r.status == 200
    assert json.loads(r.body) == {"ok": True}
    logged = "\n".join(caplog.messages)
    assert "diag report:" in logged
    assert "rows=12" in logged  # a value made it into the one-line summary


def test_diag_does_not_log_string_values_verbatim(app: BentoApp, caplog: pytest.LogCaptureFixture) -> None:
    # The endpoint promises "no message content": a client-supplied string (a subject, address or
    # body snippet) must NOT reach the server log verbatim -- only its shape and the key name.
    private_text = "Quarterly layoffs memo -- do not forward"
    report = {
        "subject": private_text,
        "recipients": ["a@example.com", "b@example.com"],
        "headers": {"x": 1, "y": 2},
        "rows": 12,  # a scalar: the diagnostic signal, shown verbatim
    }
    with caplog.at_level("INFO", logger="bento.server"):
        r = app.handle("POST", "/api/diag", None, json.dumps(report).encode())
    assert r.status == 200
    logged = "\n".join(caplog.messages)
    assert private_text not in logged  # the string's content never lands in the log
    assert "subject=str[" in logged  # key name kept, value reduced to a length
    assert "recipients=list[2]" in logged
    assert "headers=dict[2]" in logged
    assert "rows=12" in logged  # scalars stay verbatim -- they are the signal


def test_diag_rejects_bad_body(app: BentoApp) -> None:
    assert app.handle("POST", "/api/diag", None, b"{not json").status == 400
    assert app.handle("POST", "/api/diag", None, b"[]").status == 400


def test_diag_cors_for_extension_origin(app: BentoApp) -> None:
    r = app.handle("POST", "/api/diag", "chrome-extension://abc", b"{}")
    assert r.extra_headers["Access-Control-Allow-Origin"] == "chrome-extension://abc"


def test_ingest_cors_only_for_extension_origin(app: BentoApp) -> None:
    good = _ingest(app, [], "chrome-extension://abc")
    assert good.extra_headers["Access-Control-Allow-Origin"] == "chrome-extension://abc"
    evil = _ingest(app, [], "https://evil.example.com")
    assert "Access-Control-Allow-Origin" not in evil.extra_headers


def test_long_poll_answers_are_readable_from_the_mail_pages(app: BentoApp) -> None:
    # The long-poll runs in the Gmail and Slack tabs, so a poke reaches the extension only if those
    # pages may read the answer. Nothing else is opened to them, and no other page gets the grant.
    app._drain_on_connect = True  # answer at once instead of parking the long-poll
    gmail = app.handle("GET", "/api/sync/wait", "https://mail.google.com", b"")
    assert gmail.extra_headers["Access-Control-Allow-Origin"] == "https://mail.google.com"
    handled = app.handle("POST", "/api/sync/handled", "https://app.slack.com", b"")
    assert handled.extra_headers["Access-Control-Allow-Origin"] == "https://app.slack.com"
    # Messenger runs the same long-poll from www.messenger.com; without this grant its /api/sync/wait
    # was CORS-blocked ("Failed to fetch" every 29s) and the server's pokes never reached the extension.
    app._drain_on_connect = True
    messenger = app.handle("GET", "/api/sync/wait", "https://www.messenger.com", b"")
    assert messenger.extra_headers["Access-Control-Allow-Origin"] == "https://www.messenger.com"
    ingest = _ingest(app, [], "https://mail.google.com")
    assert "Access-Control-Allow-Origin" not in ingest.extra_headers
    app._drain_on_connect = True
    evil = app.handle("GET", "/api/sync/wait", "https://evil.example.com", b"")
    assert "Access-Control-Allow-Origin" not in evil.extra_headers


def test_long_poll_returns_a_stable_boot_id(app: BentoApp) -> None:
    # The long-poll carries a per-process boot id so a content script can tell when the server restarted
    # (a wipe/restore always restarts it) and resync. It is non-empty and stable across polls of one
    # process; a fresh app (a "restart") gets a different one.
    app._drain_on_connect = True
    first = json.loads(app.handle("GET", "/api/sync/wait", "https://mail.google.com", b"").body)
    assert first["boot_id"]
    app._drain_on_connect = True
    again = json.loads(app.handle("GET", "/api/sync/wait", "https://mail.google.com", b"").body)
    assert again["boot_id"] == first["boot_id"]  # same process -> same id
    assert isinstance(first["boot_id"], str) and len(first["boot_id"]) >= 8


def test_reload_extension_control_reaches_the_next_long_poll(app: BentoApp) -> None:
    # Settings' "Reload extension" arms a one-shot (a2856): the next long-poll tells the extension to
    # reload -- the content script relays it to the worker, which calls chrome.runtime.reload() -- then
    # it clears, so a connected copy is told exactly once.
    assert app.handle("POST", "/api/extension/reload", None, b"{}").status == 200
    app._drain_on_connect = True
    first = json.loads(app.handle("GET", "/api/sync/wait", "https://mail.google.com", b"").body)
    assert first["reload"] is True
    app._drain_on_connect = True
    again = json.loads(app.handle("GET", "/api/sync/wait", "https://mail.google.com", b"").body)
    assert again["reload"] is False


def test_ingest_rejects_bad_json(app: BentoApp) -> None:
    assert app.handle("POST", "/api/ingest", None, b"{not json").status == 400


def test_ingest_rejects_non_object_body(app: BentoApp) -> None:
    assert app.handle("POST", "/api/ingest", None, b"[]").status == 400


def test_ingest_rejects_non_list_messages(app: BentoApp) -> None:
    body = json.dumps({"messages": "nope"}).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 400


def test_health(app: BentoApp) -> None:
    _ingest(app, [{"from_address": "a@example.com", "subject": "x"}])
    data = json.loads(app.handle("GET", "/healthz", None, b"").body)
    assert data == {"status": "ok", "items": 1}


def test_index_and_static(app: BentoApp) -> None:
    r = app.handle("GET", "/", None, b"")
    assert r.status == 200
    assert b"Bento" in r.body
    r = app.handle("GET", "/static/app.js", None, b"")
    assert r.status == 200
    assert r.content_type.startswith("text/javascript")


def test_static_traversal_is_blocked(app: BentoApp) -> None:
    assert app.handle("GET", "/static/../../etc/passwd", None, b"").status in (403, 404)


def test_index_is_no_cache(app: BentoApp) -> None:
    r = app.handle("GET", "/", None, b"")
    assert r.extra_headers["Cache-Control"] == "no-cache"


def test_app_js_is_no_cache(app: BentoApp) -> None:
    # Bento's own code is not fingerprinted, so it must revalidate after a deploy.
    r = app.handle("GET", "/static/app.js", None, b"")
    assert r.extra_headers["Cache-Control"] == "no-cache"


def test_vendored_asset_is_immutable(app: BentoApp) -> None:
    # Vendored, version-stable assets (fonts under assets/, the PatternFly bundle) can cache for a year.
    fonts = app._web_dir / "assets" / "fonts"
    fonts.mkdir(parents=True)
    (fonts / "x.woff2").write_bytes(b"\x00\x01\x02\x03")
    r = app.handle("GET", "/static/assets/fonts/x.woff2", None, b"")
    assert r.status == 200
    assert r.extra_headers["Cache-Control"] == "public, max-age=31536000, immutable"

    (app._web_dir / "patternfly.min.css").write_text("body{}", encoding="utf-8")
    r = app.handle("GET", "/static/patternfly.min.css", None, b"")
    assert r.status == 200
    assert r.extra_headers["Cache-Control"] == "public, max-age=31536000, immutable"


_SW_SRC = 'const CACHE_VERSION = "bento-shell-__BENTO_BUILD__";\n'


def _sw_cache_version(body: bytes) -> str:
    m = re.search(r"bento-shell-[0-9a-f]{12}", body.decode("utf-8"))
    assert m, body
    return m.group(0)


def test_service_worker_served_at_root_versioned_and_no_cache(app: BentoApp) -> None:
    # The client registers "/sw.js"; it must resolve (nothing routed it before, so it 404'd and the
    # offline shell never activated). Served no-cache so the browser revalidates the worker each load.
    (app._web_dir / "sw.js").write_text(_SW_SRC, encoding="utf-8")
    r = app.handle("GET", "/sw.js", None, b"")
    assert r.status == 200
    assert r.content_type.startswith("text/javascript")
    assert r.extra_headers["Cache-Control"] == "no-cache"
    body = r.body.decode("utf-8")
    assert "__BENTO_BUILD__" not in body  # the build id was substituted in
    assert _sw_cache_version(r.body)


def test_service_worker_also_served_under_static(app: BentoApp) -> None:
    # /static/sw.js must get the same versioned, no-cache worker -- never the raw placeholder file.
    (app._web_dir / "sw.js").write_text(_SW_SRC, encoding="utf-8")
    r = app.handle("GET", "/static/sw.js", None, b"")
    assert r.status == 200
    assert r.extra_headers["Cache-Control"] == "no-cache"
    assert "__BENTO_BUILD__" not in r.body.decode("utf-8")


def test_service_worker_missing_is_404(app: BentoApp) -> None:
    # No sw.js in the web dir -> an honest 404, not a 200 with an empty body.
    assert app.handle("GET", "/sw.js", None, b"").status == 404


def test_cache_version_changes_when_shell_changes(tmp_path: Path) -> None:
    """A deploy that changes the shell must change the worker's cache name, so the activate handler
    drops the old cache and no stale shell can be pinned; an identical shell stays stable."""
    ext = tmp_path / "ext"
    ext.mkdir()
    (ext / "manifest.json").write_text("{}", encoding="utf-8")

    def version_for(name: str, app_js: str) -> str:
        web = tmp_path / name
        web.mkdir()
        (web / "index.html").write_text("<html></html>", encoding="utf-8")
        (web / "sw.js").write_text(_SW_SRC, encoding="utf-8")
        (web / "app.js").write_text(app_js, encoding="utf-8")
        built = BentoApp(Store(":memory:"), web_dir=web, extension_dir=ext, version="9.9.9")
        return _sw_cache_version(built.handle("GET", "/sw.js", None, b"").body)

    v1 = version_for("w1", "// build one")
    v2 = version_for("w2", "// build two -- changed")
    v1_again = version_for("w3", "// build one")
    assert v1 != v2  # a changed shell yields a new cache name
    assert v1 == v1_again  # an identical shell is stable (no needless churn)


_INDEX_SRC = (
    "<html><head>"
    '<link rel="stylesheet" href="/static/app.css?v=__BENTO_BUILD__">'
    "</head><body>Bento"
    '<script src="/static/app.js?v=__BENTO_BUILD__" defer></script>'
    '<script src="/static/app-shell.js?v=__BENTO_BUILD__" defer></script>'
    "</body></html>"
)


def _versioned_urls(body: bytes) -> list[str]:
    """Every /static/*?v=<id> asset URL in a served page, in order."""
    return re.findall(r"/static/[^\"?]+\?v=[0-9a-f]{12}", body.decode("utf-8"))


def test_index_stamps_the_build_id_onto_every_versioned_asset_url(app: BentoApp) -> None:
    # Each ?v=__BENTO_BUILD__ asset URL in index.html is stamped with the per-build id (the SAME id as the
    # worker's cache name), and no raw placeholder survives, so a deploy changes every script/stylesheet URL.
    (app._web_dir / "index.html").write_text(_INDEX_SRC, encoding="utf-8")
    (app._web_dir / "sw.js").write_text(_SW_SRC, encoding="utf-8")
    r = app.handle("GET", "/", None, b"")
    assert r.status == 200
    body = r.body.decode("utf-8")
    assert "__BENTO_BUILD__" not in body
    urls = _versioned_urls(r.body)
    assert len(urls) == 3  # app.css, app.js, app-shell.js
    build = _sw_cache_version(app.handle("GET", "/sw.js", None, b"").body).rsplit("-", 1)[1]
    assert all(u.endswith("?v=" + build) for u in urls)


def test_a_new_build_id_invalidates_every_cached_script(tmp_path: Path) -> None:
    """Prime's regression: a page must never run a MIX of old and new scripts after a deploy. A changed shell
    yields a new build id, so EVERY versioned asset URL changes -- an old cache keyed by the old URLs can match
    none of the new requests, so no stale script is ever served against a fresh index.html."""
    ext = tmp_path / "ext"
    ext.mkdir()
    (ext / "manifest.json").write_text("{}", encoding="utf-8")

    def urls_for(name: str, app_js: str) -> list[str]:
        web = tmp_path / name
        web.mkdir()
        (web / "index.html").write_text(_INDEX_SRC, encoding="utf-8")
        (web / "sw.js").write_text(_SW_SRC, encoding="utf-8")
        (web / "app.js").write_text(app_js, encoding="utf-8")
        built = BentoApp(Store(":memory:"), web_dir=web, extension_dir=ext, version="9.9.9")
        return _versioned_urls(built.handle("GET", "/", None, b"").body)

    v1 = urls_for("w1", "// build one")
    v2 = urls_for("w2", "// build two -- changed")
    assert v1 and len(v1) == len(v2)
    # Every URL differs across the two builds: the old cache's keys are wholly invalidated, never a partial mix.
    assert all(a != b for a, b in zip(v1, v2, strict=True))
    assert set(v1).isdisjoint(v2)


def test_static_index_html_is_build_stamped_like_root(app: BentoApp) -> None:
    # a2795 offline regression: /static/index.html (what the SW precaches and the app navigates to) must be
    # served through the SAME build-id substitution as "/", or its scripts carry the literal placeholder and
    # miss the build-id-keyed precache offline -- a no-network reload then paints the shell but no inbox.
    (app._web_dir / "index.html").write_text(_INDEX_SRC, encoding="utf-8")
    (app._web_dir / "sw.js").write_text(_SW_SRC, encoding="utf-8")
    static = app.handle("GET", "/static/index.html", None, b"")
    root = app.handle("GET", "/", None, b"")
    assert static.status == 200
    assert "__BENTO_BUILD__" not in static.body.decode("utf-8")  # the build id was substituted in
    assert _versioned_urls(static.body) == _versioned_urls(root.body)  # identical versioned URLs to "/"


def test_static_asset_version_is_not_counted_as_an_extension_copy(app: BentoApp) -> None:
    # a2795 regression: the SW cache-buster ?v=<build id> on /static/ assets must NOT be recorded as an
    # extension version -- otherwise Settings shows a phantom second "extension copy" that changes every build.
    app.handle("GET", "/static/app.js?v=deadbeefcafe", None, b"")
    info = json.loads(app.handle("GET", "/api/extension-info", None, b"").body)
    assert "deadbeefcafe" not in info["versions_seen"]
    # A genuine extension check-in (any non-/static endpoint tagged ?v=) is still recorded.
    app.handle("GET", "/api/status?v=0.7.0", None, b"")
    info2 = json.loads(app.handle("GET", "/api/extension-info", None, b"").body)
    assert "0.7.0" in info2["versions_seen"]


def test_extension_zip(app: BentoApp) -> None:
    r = app.handle("GET", "/extension/bento-chrome.zip", None, b"")
    assert r.status == 200
    assert r.content_type == "application/zip"
    assert r.body[:2] == b"PK"  # zip magic


def test_extension_page(app: BentoApp) -> None:
    r = app.handle("GET", "/extension/", None, b"")
    assert r.status == 200
    assert b"Load unpacked" in r.body


def test_options_preflight(app: BentoApp) -> None:
    r = app.handle("OPTIONS", "/api/ingest", "chrome-extension://abc", b"")
    assert r.status == 204
    assert r.extra_headers["Access-Control-Allow-Origin"] == "chrome-extension://abc"


def test_unknown_path_404(app: BentoApp) -> None:
    assert app.handle("GET", "/nope", None, b"").status == 404


def test_unknown_method_405(app: BentoApp) -> None:
    assert app.handle("PUT", "/api/threads", None, b"").status == 405


def test_mcp_endpoint_initialize(app: BentoApp) -> None:
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}).encode()
    r = app.handle("POST", "/mcp", None, body)
    assert r.status == 200
    assert json.loads(r.body)["result"]["serverInfo"]["name"] == "bento"


def test_mcp_endpoint_notification_is_202_empty(app: BentoApp) -> None:
    body = json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}).encode()
    r = app.handle("POST", "/mcp", None, body)
    assert r.status == 202
    assert r.body == b""


def test_mcp_endpoint_invalid_json(app: BentoApp) -> None:
    assert app.handle("POST", "/mcp", None, b"{not json").status == 400


def test_ingest_source_marks_threads(app: BentoApp) -> None:
    _approve_account(app, "slack", "workspace")
    body = json.dumps(
        {
            "account": "workspace",
            "source": "slack",
            "messages": [
                {
                    "from_name": "Dana",
                    "subject": "#general",
                    "body_text": "hi team",
                    "source_thread_id": "C1",
                },
            ],
        }
    ).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200
    data = json.loads(app.handle("GET", "/api/threads?folder=allmail", None, b"").body)
    assert data["threads"][0]["source"] == "slack"


def test_status_endpoint(app: BentoApp) -> None:
    data = json.loads(app.handle("GET", "/api/status", None, b"").body)
    assert data["connected"] is False
    assert data["items"] == 0
    assert data["last_sync"] is None
    assert data["msgr_contamination"] == 0  # a2795 Sev1: the cross-thread contamination counter for Nagios


def test_sync_reports_no_browser_connected(app: BentoApp) -> None:
    data = json.loads(app.handle("POST", "/api/sync", None, b"").body)
    assert data["connected"] is False
    assert data["synced"] is False


_RAW_EML = (
    "From: Alice Example <alice@example.com>\r\n"
    "Subject: The Real Subject\r\n"
    'Content-Type: text/plain; charset="utf-8"\r\n'
    "\r\n"
    "The real body from the full source.\r\n"
)


def _ingest_mixed(app: BentoApp) -> None:
    """Two gmail threads and one slack thread, for the folder/filter tests."""
    _ingest(
        app,
        [
            {"subject": "g1", "source_thread_id": "T1"},
            {"subject": "g2", "source_thread_id": "T2"},
        ],
    )
    _approve_account(app, "slack", "workspace")
    slack = json.dumps(
        {"account": "workspace", "source": "slack", "messages": [{"subject": "s1", "source_thread_id": "C1"}]}
    ).encode()
    app.handle("POST", "/api/ingest", None, slack)


def test_ingest_full_eml_populates_detail(app: BentoApp) -> None:
    _ingest(app, [{"source_message_id": "g1", "eml": _RAW_EML}])
    data = json.loads(app.handle("GET", "/api/threads/gmail:g1", None, b"").body)
    message = data["messages"][0]
    assert message["eml"] == _RAW_EML  # stored verbatim
    assert "The real body from the full source." in message["body_text"]
    assert data["subject"] == "The Real Subject"  # backfilled from the source


def test_folders_shape_and_counts(app: BentoApp) -> None:
    _ingest_mixed(app)
    data = json.loads(app.handle("GET", "/api/folders", None, b"").body)
    # The nav is Gmail "All inboxes" style: a unified top entry, then one section per enabled
    # account, each with its own Gmail-style folders. Sources are a tag on each row, not a folder.
    assert data["all_inboxes"]["id"] == "allinboxes"
    assert data["all_inboxes"]["label"] == "All inboxes"
    by_addr = {a["address"]: a for a in data["accounts"]}

    gmail = by_addr["you@example.com"]
    assert gmail["kind"] == "gmail"
    assert [f["id"] for f in gmail["folders"]] == [
        "inbox",
        "starred",
        "snoozed",
        "sent",
        "drafts",
        "allmail",
        "spam",
        "trash",
    ]
    gmail_folders = {f["id"]: f for f in gmail["folders"]}
    # Gmail's All Mail carries no badge at all now, Gmail-style (a2882); the list view still shows both.
    assert gmail_folders["allmail"]["count"] == 0

    slack = by_addr["workspace"]
    assert slack["kind"] == "slack"
    slack_folders = {f["id"]: f for f in slack["folders"]}
    # A chat account's Archived badge counts UNREAD conversations only (a2882); the seeded thread is read.
    assert slack_folders["allmail"]["count"] == 0


def test_threads_folder_filter(app: BentoApp) -> None:
    _ingest_mixed(app)
    # Source is a per-row tag; the list is scoped by account, not by a per-source folder.
    allmail = json.loads(app.handle("GET", "/api/threads?folder=allmail", None, b"").body)
    assert allmail["count"] == 3
    gmail = json.loads(app.handle("GET", "/api/threads?folder=allmail&account=you@example.com", None, b"").body)
    assert gmail["count"] == 2
    assert all(t["source"] == "gmail" for t in gmail["threads"])
    slack = json.loads(app.handle("GET", "/api/threads?folder=allmail&account=workspace", None, b"").body)
    assert slack["count"] == 1
    assert all(t["source"] == "slack" for t in slack["threads"])
    # Nothing is in the inbox until an inbox-truth sweep sets membership; the default view is
    # "All inboxes" (the inbox union), so it is empty too.
    assert json.loads(app.handle("GET", "/api/threads?folder=inbox", None, b"").body)["count"] == 0
    assert json.loads(app.handle("GET", "/api/threads", None, b"").body)["count"] == 0


def test_unified_starred_unions_accounts_and_count_matches_list(app: BentoApp) -> None:
    """A unified Starred under All inboxes lists every enabled account's starred threads, Gmail and
    chat alike (a2864, a2872). Its count BADGE now counts the UNREAD starred conversations, Gmail-style
    (a2882), so with both starred threads unread the badge equals the full list; a read one drops off
    the badge but stays in the list."""
    _ingest_mixed(app)
    rows = json.loads(app.handle("GET", "/api/threads?folder=allmail", None, b"").body)["threads"]
    gmail_tid = next(t["thread_id"] for t in rows if t["source"] == "gmail")
    slack_tid = next(t["thread_id"] for t in rows if t["source"] == "slack")
    # Star one Gmail and one Slack thread; both must appear in the unified (account-less) Starred view.
    assert app._store.perform_action("star", gmail_tid)
    assert app._store.perform_action("star", slack_tid)
    # Mark them unread so the unread-only badge counts them (the seeded threads ingest read).
    assert app._store.perform_action("unread", gmail_tid)
    assert app._store.perform_action("unread", slack_tid)
    listed = json.loads(app.handle("GET", "/api/threads?folder=starred", None, b"").body)
    assert listed["count"] == 2
    assert {t["source"] for t in listed["threads"]} == {"gmail", "slack"}
    # The All-inboxes Starred badge counts the unread starred conversations (both, here).
    folders = json.loads(app.handle("GET", "/api/folders", None, b"").body)
    assert folders["all_inboxes"]["starred"] == listed["count"] == 2
    # Read one again: it stays in the list (2) but drops off the unread-only badge (1) -- a2882.
    assert app._store.perform_action("read", gmail_tid)
    listed_after = json.loads(app.handle("GET", "/api/threads?folder=starred", None, b"").body)
    folders_after = json.loads(app.handle("GET", "/api/folders", None, b"").body)
    assert listed_after["count"] == 2
    assert folders_after["all_inboxes"]["starred"] == 1
    # Scoping to one account narrows the list; the unified view is the union of them all.
    gmail_only = json.loads(app.handle("GET", "/api/threads?folder=starred&account=you@example.com", None, b"").body)
    assert gmail_only["count"] == 1
    assert all(t["source"] == "gmail" for t in gmail_only["threads"])


def test_settings_get_defaults(app: BentoApp) -> None:
    data = json.loads(app.handle("GET", "/api/settings", None, b"").body)
    # With nothing stored, GET returns the deployment defaults verbatim.
    assert data == DEFAULT_SETTINGS


def test_settings_post_merges_persists_and_returns_full(app: BentoApp) -> None:
    body = json.dumps({"sources": {"gmail": False}, "model": {"project": "p1"}, "sync_interval_seconds": 60}).encode()
    r = app.handle("POST", "/api/settings", None, body)
    assert r.status == 200
    data = json.loads(r.body)
    # A partial POST deep-merges onto the defaults: only the given leaves change.
    expected = copy.deepcopy(DEFAULT_SETTINGS)
    expected["sources"]["gmail"] = False
    expected["model"]["project"] = "p1"
    expected["sync_interval_seconds"] = 60
    assert data == expected
    again = json.loads(app.handle("GET", "/api/settings", None, b"").body)
    assert again == data  # persisted


def test_settings_post_rejects_bad_types(app: BentoApp) -> None:
    bad_bodies = [
        json.dumps({"sync_interval_seconds": "soon"}).encode(),
        json.dumps({"sync_interval_seconds": True}).encode(),  # a bool is not an int here
        json.dumps({"sources": {"gmail": "yes"}}).encode(),
        json.dumps({"sources": "nope"}).encode(),
        json.dumps({"model": {"project": 1}}).encode(),
        b"{not json",
        b"[]",
    ]
    for body in bad_bodies:
        assert app.handle("POST", "/api/settings", None, body).status == 400


def test_settings_post_cors_for_extension_origin(app: BentoApp) -> None:
    r = app.handle("POST", "/api/settings", "chrome-extension://abc", b"{}")
    assert r.extra_headers["Access-Control-Allow-Origin"] == "chrome-extension://abc"


def test_settings_self_avatar_persists(app: BentoApp) -> None:
    # The self-avatar choice (the initial on Scott's own cards) deep-merges and persists like any other.
    body = json.dumps({"self_avatar": {"source": "manual", "letter": "Z"}}).encode()
    r = app.handle("POST", "/api/settings", None, body)
    assert r.status == 200
    assert json.loads(r.body)["self_avatar"] == {"source": "manual", "letter": "Z"}
    again = json.loads(app.handle("GET", "/api/settings", None, b"").body)
    assert again["self_avatar"] == {"source": "manual", "letter": "Z"}


def test_settings_self_avatar_default_is_name(app: BentoApp) -> None:
    data = json.loads(app.handle("GET", "/api/settings", None, b"").body)
    assert data["self_avatar"] == {"source": "name", "letter": ""}


def test_accounts_self_identity_from_sent_gmail(app: BentoApp) -> None:
    # /api/accounts carries `self` (name + address) for the own-message avatar initial. The name comes
    # from his sent Gmail's from_name, never an account display_name (an account label).
    before = json.loads(app.handle("GET", "/api/accounts", None, b"").body)
    assert before["self"] == {"name": "", "address": "you@example.com"}  # no sent name yet
    app._store.upsert_messages(
        "you@example.com",
        [
            webserver.IngestMessage(
                source="gmail",
                from_address="you@example.com",
                from_name="Sam Rivera",
                subject="x",
                source_thread_id="t1",
            )
        ],
    )
    after = json.loads(app.handle("GET", "/api/accounts", None, b"").body)
    assert after["self"] == {"name": "Sam Rivera", "address": "you@example.com"}


def test_settings_post_rejects_bad_self_avatar(app: BentoApp) -> None:
    bad_bodies = [
        json.dumps({"self_avatar": "nope"}).encode(),
        json.dumps({"self_avatar": {"source": "handle"}}).encode(),  # not a known source
        json.dumps({"self_avatar": {"letter": 1}}).encode(),  # letter must be a string
    ]
    for body in bad_bodies:
        assert app.handle("POST", "/api/settings", None, body).status == 400


# ---- labels ----------------------------------------------------------------


def _create_label(app: BentoApp, name: str, parent_id: int | None = None, color: str = "") -> dict:
    body = json.dumps({"name": name, "parent_id": parent_id, "color": color}).encode()
    r = app.handle("POST", "/api/labels", None, body)
    assert r.status == 200
    return json.loads(r.body)


def test_label_create_list_patch_delete(app: BentoApp) -> None:
    parent = _create_label(app, "Customers", color="#f00")
    assert parent == {
        "id": parent["id"],
        "name": "Customers",
        "path": "Customers",
        "parent_id": None,
        "color": "#f00",
        "count": 0,
        "local_only": False,
        "mirror_pending": False,
    }
    child = _create_label(app, "Acme", parent_id=parent["id"])
    assert child["path"] == "Customers/Acme"

    listed = json.loads(app.handle("GET", "/api/labels", None, b"").body)
    assert [c["path"] for c in listed["labels"]] == ["Customers", "Customers/Acme"]

    r = app.handle("PATCH", f"/api/labels/{parent['id']}", None, json.dumps({"name": "Clients"}).encode())
    assert r.status == 200
    assert json.loads(r.body)["path"] == "Clients"
    moved = {c["id"]: c["path"] for c in json.loads(app.handle("GET", "/api/labels", None, b"").body)["labels"]}
    assert moved[child["id"]] == "Clients/Acme"  # descendant followed the rename

    r = app.handle("DELETE", f"/api/labels/{parent['id']}", None, b"")
    assert json.loads(r.body) == {"deleted": parent["id"]}
    assert json.loads(app.handle("GET", "/api/labels", None, b"").body)["labels"] == []


def test_label_create_blank_is_400_and_duplicate_is_409(app: BentoApp) -> None:
    assert app.handle("POST", "/api/labels", None, json.dumps({"name": "  "}).encode()).status == 400
    _create_label(app, "Dup")
    r = app.handle("POST", "/api/labels", None, json.dumps({"name": "Dup"}).encode())
    assert r.status == 409


def test_label_patch_and_delete_missing_are_404(app: BentoApp) -> None:
    assert app.handle("PATCH", "/api/labels/999", None, json.dumps({"name": "x"}).encode()).status == 404
    assert app.handle("DELETE", "/api/labels/999", None, b"").status == 404


def test_message_labels_apply_and_missing(app: BentoApp) -> None:
    _ingest(app, [{"source_message_id": "g1", "subject": "Hi"}])
    red = _create_label(app, "Red")
    blue = _create_label(app, "Blue")
    body = json.dumps({"add": [red["id"], blue["id"]], "remove": []}).encode()
    r = app.handle("POST", "/api/messages/gmail:g1/labels", None, body)
    assert r.status == 200
    assert sorted(json.loads(r.body)["label_ids"]) == sorted([red["id"], blue["id"]])
    body = json.dumps({"add": [], "remove": [red["id"]]}).encode()
    r = app.handle("POST", "/api/messages/gmail:g1/labels", None, body)
    assert json.loads(r.body)["label_ids"] == [blue["id"]]
    missing = app.handle("POST", "/api/messages/nope/labels", None, json.dumps({"add": []}).encode())
    assert missing.status == 404


def test_thread_labels_apply_whole_thread_in_one_request(app: BentoApp) -> None:
    # A three-message thread: ONE POST to the thread endpoint labels every message, where the old
    # picker would have fired one POST per message. This is the long-thread guard -- a 1,000-message
    # chat is one request, not a thousand -- scaled to what the test harness ingests.
    _ingest(
        app,
        [
            {"source_message_id": "g1", "subject": "Hi", "source_thread_id": "T1"},
            {"source_message_id": "g2", "subject": "Re: Hi", "source_thread_id": "T1"},
            {"source_message_id": "g3", "subject": "Re: Hi", "source_thread_id": "T1"},
        ],
    )
    tag = _create_label(app, "Tagged")
    body = json.dumps({"add": [tag["id"]], "remove": []}).encode()
    r = app.handle("POST", "/api/threads/gmail:T1/labels", None, body)
    assert r.status == 200
    out = json.loads(r.body)
    # Per-message ids for the detail chips, and the thread union for the list row.
    assert out["message_labels"] == {"gmail:g1": [tag["id"]], "gmail:g2": [tag["id"]], "gmail:g3": [tag["id"]]}
    assert out["label_ids"] == [tag["id"]]
    # The row now carries the label, drawn straight from the thread's own labels.
    data = json.loads(app.handle("GET", f"/api/threads?label={tag['id']}", None, b"").body)
    assert data["count"] == 1 and data["threads"][0]["thread_id"] == "gmail:T1"
    # Removing it across the thread is likewise one request, and clears every message.
    r = app.handle("POST", "/api/threads/gmail:T1/labels", None, json.dumps({"remove": [tag["id"]]}).encode())
    assert json.loads(r.body)["message_labels"] == {"gmail:g1": [], "gmail:g2": [], "gmail:g3": []}
    detail = json.loads(app.handle("GET", "/api/threads/gmail:T1", None, b"").body)
    assert detail["labels"] == [] and all(m["labels"] == [] for m in detail["messages"])


@pytest.mark.parametrize("source", ["messages", "messenger", "linkedin"])
def test_a_label_on_a_chats_hidden_list_line_is_the_conversations(app: BentoApp, source: str) -> None:
    # The open conversation hides the list line that repeats its newest message, so a label on that line alone is
    # on none of the messages sent: the page can only learn it from the conversation (a2991).
    _approve_account(app, source, source)
    app._store.update_settings({"sync_window_days": 0})
    line = {"source_thread_id": "c1", "from_name": "Alex", "chip": "DM", "subject": "see you then", "ts": 1_700_000_000}
    line |= {"snippet": "see you then", "body_text": "see you then"}
    _ingest_as_source(app, source, source, [line | {"source_message_id": mid} for mid in ("Lc1_a", "Mc1_a")])
    tag = _create_label(app, "Tagged")
    trash = app._store.label_id_by_path("Trash")
    add = json.dumps({"add": [tag["id"], trash]}).encode()
    assert app.handle("POST", f"/api/messages/{source}:Lc1_a/labels", None, add).status == 200

    def detail() -> dict:
        return json.loads(app.handle("GET", f"/api/threads/{source}:c1", None, b"").body)

    assert [(m["message_id"], m["labels"]) for m in detail()["messages"]] == [(f"{source}:Mc1_a", [])]
    assert [label["path"] for label in detail()["labels"]] == ["Tagged"]  # never the line's stale Trash
    remove = json.dumps({"remove": [tag["id"]]}).encode()
    assert app.handle("POST", f"/api/threads/{source}:c1/labels", None, remove).status == 200
    assert detail()["labels"] == []


def test_thread_labels_missing_thread_is_404(app: BentoApp) -> None:
    _ingest(app, [{"source_message_id": "g1", "subject": "Hi", "source_thread_id": "T1"}])
    r = app.handle("POST", "/api/threads/gmail:nope/labels", None, json.dumps({"add": [1]}).encode())
    assert r.status == 404


def test_thread_labels_batch_applies_several_threads_in_one_request(app: BentoApp) -> None:
    # The Move-to Undo restores several conversations in ONE request (the exact /api/threads/labels route,
    # matched before the per-thread /api/threads/<id>/labels one). Each thread carries the same
    # message_labels/label_ids as the single route; an unknown thread is reported, not fatal.
    _ingest(
        app,
        [
            {"source_message_id": "g1", "subject": "Hi", "source_thread_id": "T1"},
            {"source_message_id": "g2", "subject": "Hey", "source_thread_id": "T2"},
        ],
    )
    tag = _create_label(app, "Tagged")
    body = json.dumps(
        {
            "threads": [
                {"thread_id": "gmail:T1", "add": [tag["id"]], "remove": []},
                {"thread_id": "gmail:nope", "add": [tag["id"]], "remove": []},
                {"thread_id": "gmail:T2", "add": [tag["id"]], "remove": []},
            ]
        }
    ).encode()
    r = app.handle("POST", "/api/threads/labels", None, body)
    assert r.status == 200
    results = json.loads(r.body)["results"]
    assert [res["thread_id"] for res in results] == ["gmail:T1", "gmail:nope", "gmail:T2"]  # item order kept
    assert results[0]["message_labels"] == {"gmail:g1": [tag["id"]]} and results[0]["label_ids"] == [tag["id"]]
    assert results[1] == {"thread_id": "gmail:nope", "error": "no such thread"}  # reported, didn't abort
    assert results[2]["message_labels"] == {"gmail:g2": [tag["id"]]} and results[2]["label_ids"] == [tag["id"]]
    # Both real threads carry the label, drawn straight from their own labels.
    rows = json.loads(app.handle("GET", f"/api/threads?label={tag['id']}", None, b"").body)
    assert {t["thread_id"] for t in rows["threads"]} == {"gmail:T1", "gmail:T2"}


def test_thread_labels_batch_rejects_a_malformed_body(app: BentoApp) -> None:
    assert app.handle("POST", "/api/threads/labels", None, json.dumps({"threads": {}}).encode()).status == 400
    bad_entry = json.dumps({"threads": [{"add": [1]}]}).encode()  # no thread_id
    assert app.handle("POST", "/api/threads/labels", None, bad_entry).status == 400


def test_bento_local_labels_on_messenger_and_linkedin(app: BentoApp) -> None:
    # S12: Messenger and LinkedIn have no native labels, so label/unlabel is Bento-local -- it applies and
    # counts like any label (never written back to the platform).
    _approve_account(app, "messenger", "messenger")
    _approve_account(app, "linkedin", "linkedin")
    app._store.update_settings({"sync_window_days": 0})
    _ingest_as_source(
        app,
        "messenger",
        "messenger",
        [
            {
                "source_message_id": "m1",
                "source_thread_id": "c1",
                "from_name": "Alice",
                "subject": "hi",
                "ts": 1_700_000_000,
            }
        ],
    )
    _ingest_as_source(
        app,
        "linkedin",
        "linkedin",
        [
            {
                "source_message_id": "l1",
                "source_thread_id": "c2",
                "from_name": "Bob",
                "subject": "yo",
                "ts": 1_700_000_001,
            }
        ],
    )
    keep = _create_label(app, "Keep")
    for mid in ("messenger:m1", "linkedin:l1"):
        r = app.handle("POST", f"/api/messages/{mid}/labels", None, json.dumps({"add": [keep["id"]]}).encode())
        assert r.status == 200, mid
        assert json.loads(r.body)["label_ids"] == [keep["id"]], mid
    # The Bento label tree counts both chat messages.
    labels = json.loads(app.handle("GET", "/api/labels", None, b"").body)["labels"]
    assert next(x for x in labels if x["id"] == keep["id"])["count"] == 2
    # Unlabel one: it drops back out, Bento-local.
    app.handle("POST", "/api/messages/messenger:m1/labels", None, json.dumps({"remove": [keep["id"]]}).encode())
    labels = json.loads(app.handle("GET", "/api/labels", None, b"").body)["labels"]
    assert next(x for x in labels if x["id"] == keep["id"])["count"] == 1


def test_threads_label_filter_and_row_chips(app: BentoApp) -> None:
    _ingest(app, [{"source_message_id": "g1", "subject": "Hi", "source_thread_id": "T1"}])
    _ingest(app, [{"source_message_id": "g2", "subject": "Yo", "source_thread_id": "T2"}])
    tag = _create_label(app, "Tagged")
    app.handle("POST", "/api/messages/gmail:g1/labels", None, json.dumps({"add": [tag["id"]]}).encode())
    data = json.loads(app.handle("GET", f"/api/threads?label={tag['id']}", None, b"").body)
    assert data["count"] == 1
    assert data["threads"][0]["thread_id"] == "gmail:T1"
    assert data["threads"][0]["labels"] == [{"id": tag["id"], "name": "Tagged", "path": "Tagged", "color": ""}]
    # All Mail still lists both, and the untagged row carries an empty labels list.
    inbox = json.loads(app.handle("GET", "/api/threads?folder=allmail", None, b"").body)
    by_thread = {t["thread_id"]: t for t in inbox["threads"]}
    assert by_thread["gmail:T2"]["labels"] == []


def test_thread_detail_carries_message_and_thread_labels(app: BentoApp) -> None:
    _ingest(app, [{"source_message_id": "g1", "subject": "Hi", "source_thread_id": "T1"}])
    tag = _create_label(app, "Tagged")
    app.handle("POST", "/api/messages/gmail:g1/labels", None, json.dumps({"add": [tag["id"]]}).encode())
    detail = json.loads(app.handle("GET", "/api/threads/gmail:T1", None, b"").body)
    chip = {"id": tag["id"], "name": "Tagged", "path": "Tagged", "color": ""}
    assert detail["labels"] == [chip]
    assert detail["messages"][0]["labels"] == [chip]


def test_ingest_label_catalog_and_source_label_sync(app: BentoApp) -> None:
    payload = {
        "source": "gmail",
        "labels": [
            {"source_label_id": "L1", "name": "Acme", "path": "Customers/Acme", "color": "#0f0"},
            {"source_label_id": "bad"},  # malformed: no path -> skipped, ingest still succeeds
        ],
        "messages": [{"source_message_id": "g1", "subject": "Hi", "source_labels": ["L1"]}],
    }
    r = app.handle("POST", "/api/ingest", None, json.dumps(payload).encode())
    assert r.status == 200
    assert json.loads(r.body)["stored"] == 1  # the contract is intact
    detail = json.loads(app.handle("GET", "/api/threads/gmail:g1", None, b"").body)
    assert detail["messages"][0]["labels"] == [
        {
            "id": detail["messages"][0]["labels"][0]["id"],
            "name": "Acme",
            "path": "Customers/Acme",
            "color": "#0f0",
        }
    ]


def test_manual_label_survives_source_label_resync(app: BentoApp) -> None:
    app.handle(
        "POST",
        "/api/ingest",
        None,
        json.dumps(
            {
                "source": "gmail",
                "labels": [{"source_label_id": "L1", "name": "Work", "path": "Work"}],
                "messages": [{"source_message_id": "g1", "subject": "Hi", "source_labels": ["L1"]}],
            }
        ).encode(),
    )
    pinned = _create_label(app, "Pinned")
    app.handle("POST", "/api/messages/gmail:g1/labels", None, json.dumps({"add": [pinned["id"]]}).encode())
    # Re-ingest the same message with NO source labels: the gmail label drops, Pinned stays.
    app.handle(
        "POST",
        "/api/ingest",
        None,
        json.dumps({"source": "gmail", "messages": [{"source_message_id": "g1", "source_labels": []}]}).encode(),
    )
    detail = json.loads(app.handle("GET", "/api/threads/gmail:g1", None, b"").body)
    assert [c["name"] for c in detail["messages"][0]["labels"]] == ["Pinned"]


# ---- optional TLS ----------------------------------------------------------

# A throwaway self-signed cert/key (CN=bento-test.local), generated once and embedded so
# the test stays hermetic and stdlib-only. load_cert_chain does not check validity dates.
_TLS_CERT = """-----BEGIN CERTIFICATE-----
MIICxDCCAaygAwIBAgIUZ7SmnzMdW3Z7eMl3r1Sx7BdLLiEwDQYJKoZIhvcNAQEL
BQAwGzEZMBcGA1UEAwwQYmVudG8tdGVzdC5sb2NhbDAgFw0yMDAxMDEwMDAwMDBa
GA8yMTIwMDEwMTAwMDAwMFowGzEZMBcGA1UEAwwQYmVudG8tdGVzdC5sb2NhbDCC
ASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAL+6vjx4DU8lXimSsAHaILcB
gbonaYEoGdZ9gOY5Zj3LV88t3IquRc8CXleD/RZRiFE2HihxqmdqcvS/RygmcSbr
H94Jsk3M5wxq8OP1YmvcR3JN80dzkBmb8NMKguxZ31ZbtfLEsAIo7Nv5Sox2e3rW
WzbbP2YXUZeS9Zg8XRDjnicPdx31NIweX5bI+FxJTbqq/A3UciKC+5Mi15oQQxs+
2yktHYY/8F3TyF+ev5qlRb7Ct5Jxh7BUunIE//qX/iIVuNwdfScSqY1+TgE1a7AU
WTvEIBiJG6B7vOEdln1dXWSmG0POzUWoMUVng66Hx3g6GHgS5WBA/vCZxVIVQFMC
AwEAATANBgkqhkiG9w0BAQsFAAOCAQEAkuKPXA7WUadMMb9NtZ75L0Am7FmyatAU
Nn8NyGMB0WfHLJtAjuZC1xwmur6Ozkgw2ic1yDFcKaPwXJmJvX7Tp6pk8BPyb1tV
ApoTFq72KEz1krjEUMvcG/xs4SlhptwAzocUK+tGa+NZzMDRl5JbYfXHj1/dNXy5
QD69qefsl/2fZjx0TjbxmTmLn97U8XouXXODuFhjmQAknnitWb05zwhHl+PilIsK
YBawVvfwNKciZh2wchQRIcqNnKUP/M/KxRHkE8SngP+oCZDgLpcb/y/oPA2GuuK3
+JDYdIaiZuKpOs+qDESrZ7mjNCx0XmKsfHHfEswew+tpuo1fR7bLCQ==
-----END CERTIFICATE-----
"""

_TLS_KEY = """-----BEGIN RSA PRIVATE KEY-----
MIIEpAIBAAKCAQEAv7q+PHgNTyVeKZKwAdogtwGBuidpgSgZ1n2A5jlmPctXzy3c
iq5FzwJeV4P9FlGIUTYeKHGqZ2py9L9HKCZxJusf3gmyTcznDGrw4/Via9xHck3z
R3OQGZvw0wqC7FnfVlu18sSwAijs2/lKjHZ7etZbNts/ZhdRl5L1mDxdEOOeJw93
HfU0jB5flsj4XElNuqr8DdRyIoL7kyLXmhBDGz7bKS0dhj/wXdPIX56/mqVFvsK3
knGHsFS6cgT/+pf+IhW43B19JxKpjX5OATVrsBRZO8QgGIkboHu84R2WfV1dZKYb
Q87NRagxRWeDrofHeDoYeBLlYED+8JnFUhVAUwIDAQABAoIBABmYZ38RE83GEk0A
fSiyIv3rYJMmYcpRPSnKNWQGs6R6Oe25lKCa5UzeZxPN1gKdvdIBpIMHsZT+u/v6
cRhmEWL9rpJovvnt6cZZnHECODJoBM24pEqcndcdX0f9Nj8xPER+F8siANE4/23a
WN5pjtB2P1USbeNGJ6lRgCHjpRT04ugPQP0a/OU0kSj8WCOTsYhonxED19ncZI4H
a3egzxO5btXCFO8BR+BghjtompDQzuzablIFmrdzmRPkXOeGr7dDKjrr+RoIlIEN
MLcwHzJimspPYT3CNgduYFbojYxZllBTxLbYYBR1QZ6kolr4WjNQdMI6NAILOuJ1
ogJa2AECgYEA3crZKmLoWCTq0h/M/BW54RgkSGKQ1Fva4HnJiwogCYIjAB+qFU4g
Yvq2gmJqq/Rx/kSTnAsFlnde3qcJ0bEuApTi3YX4Kn+GCNa3XbNuj6NI3GlkBYAn
qqsN5xF25sXMiOF1r9EXL3FlcRDF5qEhrAkHLPqcDlYpv1ahwQo3vAECgYEA3Uzn
eHbuuP4GkYuKKJQMAyXXvU5sWdADTHL5dNpAfsEXzSIBW9Bb+onuaNccb15a2NLz
LU5dq7oqXZt6f8fNUJ0AuBq2OFlf5uuwYrsCzZSZPgCDo6W1zjFuMWraFW3pwzjV
+W5p0KjUDl0A2z4RTicNdt33Z1hMENKwlAIzTFMCgYEAuBChe7jL5GL28l1r7AVH
1xQHAH+0fFii5EqORbKoddunmnGs4LOO0zYIg1qT9pMOi5tz+Tt4brAwbo2n63uk
mIXhZUDKfNKKdQlk8gF4jwJO9IUOejYqNUxyZEKtL8YWAb9CwR/AoyHzswrdgpJU
9IYli2GMY6WETgPih+cn7AECgYB9cSNgUKJfMHdOtzdYaxsoCaJyB2s5ucS06BNp
XnHip9ezCsyUW9ZXfSosOYs/wc9jSqhXjS1hs4RiTUix9/L0+Bo5QcL6zAalogH4
5SLgn5QB5k64S61ztOdOkdAPB5/Tbns0CZdnlNunTKa4oEU09MQYFhgwd4eenZ9E
Nr8XSwKBgQCb7yBdpvqgLvfx00q8AMbuaSgjlE5HbfGf2t1X621mOj3UWtGFyb/b
LF7m3M/C7TGf6RxNH02/PB7U8+zZRI8d74R/V60Tk3bMdx8/pFhTFaMbHV1zNnIm
JhgTQDV6dAabMChQyRn3gx40eCAb7Mu+qwB1CFFbdFPOyp2zqbwChw==
-----END RSA PRIVATE KEY-----
"""


def _write_cert(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cert = tmp_path / "cert.pem"
    key = tmp_path / "key.pem"
    cert.write_text(_TLS_CERT, encoding="utf-8")
    key.write_text(_TLS_KEY, encoding="utf-8")
    monkeypatch.setenv("BENTO_TLS_CERT", str(cert))
    monkeypatch.setenv("BENTO_TLS_KEY", str(key))


def test_tls_context_none_without_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("BENTO_TLS_CERT", raising=False)
    monkeypatch.delenv("BENTO_TLS_KEY", raising=False)
    assert webserver._tls_context() is None  # serve() then binds plain HTTP, as today


def test_tls_context_built_when_cert_points_at_files(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _write_cert(tmp_path, monkeypatch)
    context = webserver._tls_context()
    assert isinstance(context, ssl.SSLContext)


def test_tls_context_fails_loudly_on_unreadable_cert(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("BENTO_TLS_CERT", str(tmp_path / "missing-cert.pem"))
    monkeypatch.setenv("BENTO_TLS_KEY", str(tmp_path / "missing-key.pem"))
    with pytest.raises(FileNotFoundError):
        webserver._tls_context()


_EML_WITH_REFS = (
    "From: b@example.com\r\n"
    "To: a@example.com\r\n"
    "Subject: Re: hi\r\n"
    "Message-ID: <reply@example.com>\r\n"
    "References: <orig@example.com> <reply@example.com>\r\n"
    "\r\n"
    "the reply body\r\n"
)


def test_enumerate_pending_and_report_roundtrip(app: BentoApp) -> None:
    # Ingest only the reply, whose References imply a 2-message thread -> the thread is one short.
    _ingest(
        app,
        [{"source_message_id": "reply", "source_thread_id": "TZ", "eml": _EML_WITH_REFS}],
    )
    pending = json.loads(app.handle("GET", "/api/enumerate/pending?account=you@example.com", None, b"").body)
    assert [t["thread_hex"] for t in pending["threads"]] == ["TZ"]

    # The extension reports both message ids it read off the conversation; only the missing one is added.
    body = json.dumps({"account": "you@example.com", "thread_hex": "TZ", "message_hexes": ["reply", "orig"]}).encode()
    r = app.handle("POST", "/api/enumerate/report", None, body)
    assert r.status == 200
    assert json.loads(r.body) == {"added": 1}

    # With both rows present the thread is complete and no longer pending.
    pending2 = json.loads(app.handle("GET", "/api/enumerate/pending?account=you@example.com", None, b"").body)
    assert pending2["threads"] == []


def test_enumerate_pending_carries_want_and_have(app: BentoApp) -> None:
    # The pending payload tells the extension how many messages the thread should have (want) vs how many
    # we hold (have), so it waits for that many to render before reading instead of scraping the first one.
    _ingest(app, [{"source_message_id": "reply", "source_thread_id": "TZ", "eml": _EML_WITH_REFS}])
    pending = json.loads(app.handle("GET", "/api/enumerate/pending?account=you@example.com", None, b"").body)
    assert len(pending["threads"]) == 1
    assert pending["threads"][0]["want"] == 2
    assert pending["threads"][0]["have"] == 1


def test_bodies_report_misses_back_off_the_worklist(app: BentoApp) -> None:
    # A bodyless row the extension keeps failing to fetch: reported as a miss, it leaves the worklist after
    # the cap instead of being re-handed-out every cycle (the empty-body retry loop).
    from bento.store import _BODY_MISS_LIMIT

    _ingest(app, [{"source_message_id": "m1", "source_thread_id": "TZ"}])
    pending = json.loads(app.handle("GET", "/api/bodies/pending?account=you@example.com", None, b"").body)
    assert "gmail:m1" in {b["message_id"] for b in pending["bodies"]}

    for _ in range(_BODY_MISS_LIMIT):
        body = json.dumps({"account": "you@example.com", "bodies": [], "misses": ["gmail:m1"]}).encode()
        assert app.handle("POST", "/api/bodies/report", None, body).status == 200

    pending2 = json.loads(app.handle("GET", "/api/bodies/pending?account=you@example.com", None, b"").body)
    assert "gmail:m1" not in {b["message_id"] for b in pending2["bodies"]}


def test_opening_a_preview_has_its_text_fetched_at_once(app: BentoApp) -> None:
    # A search hit Bento holds only the preview of (a2978): opening it hands it to the extension now, each message
    # once, and the page is told when it is in, or that it isn't coming.
    def want(thread_id: str = "gmail:TZ") -> int:
        posted = app.handle("POST", "/api/bodies/want", None, json.dumps({"thread_id": thread_id}).encode())
        assert posted.status == 200
        return int(json.loads(posted.body)["waiting"])

    def waiting() -> int:
        return int(json.loads(app.handle("GET", "/api/bodies/want?thread_id=gmail:TZ", None, b"").body)["waiting"])

    def wanted() -> list[dict]:
        return json.loads(app.handle("GET", "/api/bodies/wanted?v=9.9.9", None, b"").body)["wanted"]

    def report(**what: list) -> None:
        body = json.dumps({"account": "you@example.com", "bodies": [], **what}).encode()
        assert app.handle("POST", "/api/bodies/report", None, body).status == 200

    _ingest(
        app,
        [
            {"source_message_id": "a1", "source_thread_id": "TZ", "ts": 1_300_000_000},
            {"source_message_id": "a2", "source_thread_id": "TZ", "ts": 1_300_000_100},
            {"source_message_id": "b1", "source_thread_id": "TY"},
        ],
    )
    app._sync.poke_in = lambda _seconds: pokes.append(1)
    pokes: list[int] = []
    assert app.handle("POST", "/api/bodies/want", None, b"{}").status == 400
    assert (want(), pokes) == (0, [])  # no extension to fetch it: the page doesn't wait
    assert wanted() == []  # and this is the extension's first call

    assert (want(), pokes) == (2, [1])
    assert (want(), pokes) == (2, [1])  # asked again while on its way: not fetched twice
    (handed,) = wanted()
    assert handed["account"] == "you@example.com"
    assert [b["message_id"] for b in handed["bodies"]] == ["gmail:a2", "gmail:a1"]  # the one Reply answers first
    assert (wanted(), waiting()) == ([], 2)

    eml = "From: you@example.com\nTo: Ann <ann@example.com>\nMessage-ID: <x2@example.com>\n\nThe whole note.\n"
    report(bodies=[{"message_id": "gmail:a2", "eml": eml}])
    assert waiting() == 1
    last = json.loads(app.handle("GET", "/api/threads/gmail:TZ", None, b"").body)["messages"][-1]
    assert last["body_text"] == "The whole note."
    assert last["recipients"]["to"] == [{"name": "Ann", "address": "ann@example.com"}]
    report(misses=["gmail:a1"])
    assert waiting() == 0

    assert want() == 1  # opened again: the one that failed is tried again
    app._bodies_wanted["gmail:a1"]["at"] = time.monotonic() - 31
    assert waiting() == 0  # asked too long ago to be coming
    assert (want(), len(wanted())) == (1, 1)


def test_a_preview_is_marked_and_not_summarised_as_if_it_were_the_message(
    app: BentoApp, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Opening asks for the text and for a summary at once. One made from the preview could be saved after the real
    # text landed, and stand for it from then on (a2978).
    summarised: list[str] = []
    monkeypatch.setattr(webserver, "summarize_message", lambda _s, _a, _t, body, _m: summarised.append(body) or "short")
    _ingest(app, [{"source_message_id": "p1", "source_thread_id": "TP", "snippet": "Only the first words"}])

    def opened() -> dict:
        return json.loads(app.handle("GET", "/api/threads/gmail:TP", None, b"").body)

    def summaries() -> list[dict]:
        return json.loads(app.handle("POST", "/api/threads/gmail:TP/summarize", None, b"").body)["messages"]

    assert opened()["preview_only"] is True
    assert opened()["messages"][0]["body_text"].strip() == "Only the first words"
    assert (summaries(), summarised) == ([], [])
    app._store.set_message_body("gmail:p1", "From: a@example.com\n\nOnly the first words, then the rest.\n")
    assert opened()["preview_only"] is False
    assert summaries() == [{"message_id": "gmail:p1", "summary": "short"}]
    assert summarised == ["Only the first words, then the rest."]


# ---- account approval and deletion ------------------------------------------


def _ingest_as(app: BentoApp, account: str) -> dict:
    body = json.dumps({"account": account, "messages": [{"from_address": "a@example.com", "subject": "x"}]})
    return json.loads(app.handle("POST", "/api/ingest", None, body.encode()).body)


def _accounts(app: BentoApp) -> dict:
    return json.loads(app.handle("GET", "/api/accounts", None, b"").body)


def test_new_account_is_pending_and_its_ingest_stores_nothing(app: BentoApp) -> None:
    reply = _ingest_as(app, "stray@example.com")
    assert reply["stored"] == 0
    listing = _accounts(app)
    assert [a["address"] for a in listing["accounts"]] == ["you@example.com"]
    assert [a["address"] for a in listing["pending"]] == ["stray@example.com"]
    assert app._store.count_messages() == 0


def test_approve_then_ingest_stores(app: BentoApp) -> None:
    _ingest_as(app, "new@example.com")
    pending = _accounts(app)["pending"][0]
    r = app.handle("PATCH", f"/api/accounts/{pending['id']}", None, json.dumps({"status": "approved"}).encode())
    assert r.status == 200
    assert json.loads(r.body)["enabled"] is True
    assert _ingest_as(app, "new@example.com")["stored"] == 1
    listing = _accounts(app)
    assert listing["pending"] == []
    assert {a["address"] for a in listing["accounts"]} == {"you@example.com", "new@example.com"}


def test_dismissed_account_is_not_reprompted(app: BentoApp) -> None:
    _ingest_as(app, "stray@example.com")
    pending = _accounts(app)["pending"][0]
    r = app.handle("PATCH", f"/api/accounts/{pending['id']}", None, json.dumps({"status": "dismissed"}).encode())
    assert r.status == 200
    assert _ingest_as(app, "stray@example.com")["stored"] == 0
    listing = _accounts(app)
    assert listing["pending"] == []
    assert [a["address"] for a in listing["accounts"]] == ["you@example.com"]


def test_enabling_a_disabled_account_queues_a_scoped_full_sweep(app: BentoApp) -> None:
    # Enabling a previously-disabled account should populate it at once: a one-time full sweep,
    # scoped to that account's address, is queued and the parked long-poll is poked.
    _approve_account(app, "gmail", "second@example.com")
    account_id = app._store.get_account("second@example.com").id
    app._store.update_account(account_id, enabled=False)
    app._sweep_requested = None
    r = app.handle("PATCH", f"/api/accounts/{account_id}", None, json.dumps({"enabled": True}).encode())
    assert r.status == 200
    assert app._sweep_requested == {"full": True, "account": "second@example.com"}


def test_approving_a_pending_account_queues_a_scoped_full_sweep(app: BentoApp) -> None:
    # Approving (pending -> approved + enabled) a detected account likewise queues its first sweep.
    _ingest_as(app, "new@example.com")
    pending = _accounts(app)["pending"][0]
    app._sweep_requested = None
    r = app.handle("PATCH", f"/api/accounts/{pending['id']}", None, json.dumps({"status": "approved"}).encode())
    assert r.status == 200
    assert app._sweep_requested == {"full": True, "account": "new@example.com"}


def test_cosmetic_edit_of_an_enabled_account_queues_no_sweep(app: BentoApp) -> None:
    # A non-transition edit (colour/lookback) on an already-active account must NOT queue a sweep.
    account_id = app._store.get_account("you@example.com").id
    app._sweep_requested = None
    r = app.handle("PATCH", f"/api/accounts/{account_id}", None, json.dumps({"color": "#abcdef"}).encode())
    assert r.status == 200
    assert app._sweep_requested is None


def test_enable_widens_a_pending_sweep_for_a_different_account(app: BentoApp) -> None:
    # A sweep already queued for another account must not be dropped: enabling this one widens the
    # one-shot slot to a full all-account sweep (account "") that covers both.
    _approve_account(app, "gmail", "second@example.com")
    account_id = app._store.get_account("second@example.com").id
    app._store.update_account(account_id, enabled=False)
    app._sweep_requested = {"full": True, "account": "you@example.com"}
    r = app.handle("PATCH", f"/api/accounts/{account_id}", None, json.dumps({"enabled": True}).encode())
    assert r.status == 200
    assert app._sweep_requested == {"full": True, "account": ""}


def test_enable_keeps_an_all_account_pending_sweep(app: BentoApp) -> None:
    # An all-accounts sweep already pending (account "") stays all-accounts -- never narrowed to this one.
    _approve_account(app, "gmail", "second@example.com")
    account_id = app._store.get_account("second@example.com").id
    app._store.update_account(account_id, enabled=False)
    app._sweep_requested = {"full": True, "account": ""}
    r = app.handle("PATCH", f"/api/accounts/{account_id}", None, json.dumps({"enabled": True}).encode())
    assert r.status == 200
    assert app._sweep_requested == {"full": True, "account": ""}


def test_enable_keeps_a_same_account_pending_sweep_scoped(app: BentoApp) -> None:
    # A sweep already pending for THIS account stays scoped to it (no needless widening).
    _approve_account(app, "gmail", "second@example.com")
    account_id = app._store.get_account("second@example.com").id
    app._store.update_account(account_id, enabled=False)
    app._sweep_requested = {"full": True, "account": "second@example.com"}
    r = app.handle("PATCH", f"/api/accounts/{account_id}", None, json.dumps({"enabled": True}).encode())
    assert r.status == 200
    assert app._sweep_requested == {"full": True, "account": "second@example.com"}


def test_account_status_patch_rejects_pending(app: BentoApp) -> None:
    account_id = _accounts(app)["accounts"][0]["id"]
    r = app.handle("PATCH", f"/api/accounts/{account_id}", None, json.dumps({"status": "pending"}).encode())
    assert r.status == 400


def test_delete_account_route(app: BentoApp) -> None:
    _ingest_as(app, "you@example.com")
    account = _accounts(app)["accounts"][0]
    assert account["message_count"] == 1
    r = app.handle("DELETE", f"/api/accounts/{account['id']}", None, b"")
    assert r.status == 200
    reply = json.loads(r.body)
    assert reply["removed"]["messages"] == 1
    assert _accounts(app)["accounts"] == []
    assert app._store.count_messages() == 0


def test_delete_account_unknown_is_404(app: BentoApp) -> None:
    assert app.handle("DELETE", "/api/accounts/999", None, b"").status == 404
    assert app.handle("DELETE", "/api/accounts/nope", None, b"").status == 404


def test_actions_report_stores_relabel_label_ids(app: BentoApp) -> None:
    store = app._store
    store.upsert_messages(
        "you@example.com",
        [webserver.IngestMessage(subject="x", source_message_id="m1", source_thread_id="t1")],
    )
    [message_id] = [r["message_id"] for r in store._conn.execute("SELECT message_id FROM messages")]
    label = store.find_or_create_source_label(
        SourceLabel("gmail", "Projects", "Projects", "Projects"), "you@example.com"
    )
    store.set_message_labels(message_id, [label.id], [])
    [action] = store.pending_actions("you@example.com")
    body = json.dumps({"results": [{"id": action["id"], "ok": True, "label_ids": {"Projects": "^x_7"}}]})
    assert app.handle("POST", "/api/actions/report", None, body.encode()).status == 200
    cached = store._conn.execute("SELECT gmail_label_id FROM label_sources WHERE account = 'you@example.com'")
    assert cached.fetchone()["gmail_label_id"] == "^x_7"


def test_messenger_requests_folder_lists_flagged_threads_and_the_inbox_hides_them(app: BentoApp) -> None:
    store = app._store
    store.upsert_account("messenger", "messenger")
    store.upsert_messages(
        "messenger",
        [
            webserver.IngestMessage(
                source="messenger", subject="hi", source_message_id="M9_a", source_thread_id="9", from_name="Tom"
            ),
            webserver.IngestMessage(
                source="messenger",
                subject="hi",
                source_message_id="M8_b",
                source_thread_id="8",
                from_name="Stranger",
                request="request",
            ),
        ],
    )
    store.set_inbox_truth("messenger", "messenger", {"M9_a", "M8_b"}, floor="2020-01-01T00:00:00")

    def folder(name: str) -> list[dict[str, object]]:
        body = app.handle("GET", f"/api/threads?account=messenger&folder={name}", None, b"").body
        return json.loads(body)["threads"]

    assert [t["thread_id"] for t in folder("inbox")] == ["messenger:9"]  # the request thread is hidden
    requests = folder("requests")
    assert [t["thread_id"] for t in requests] == ["messenger:8"]
    assert requests[0]["request"] == "request"


def test_messenger_spam_request_shows_in_the_spam_folder_not_requests(app: BentoApp) -> None:
    # M22 placement: a spam message-request (request='spam') goes to the Spam folder, not Requests, and is
    # hidden from the inbox like any request (Prime's decision).
    store = app._store
    store.upsert_account("messenger", "messenger")
    store.upsert_messages(
        "messenger",
        [
            webserver.IngestMessage(
                source="messenger", subject="hi", source_message_id="M7_a", source_thread_id="7", from_name="Ann"
            ),
            webserver.IngestMessage(
                source="messenger",
                subject="hi",
                source_message_id="M6_b",
                source_thread_id="6",
                from_name="You-may-know",
                request="request",
            ),
            webserver.IngestMessage(
                source="messenger",
                subject="buy now",
                source_message_id="M5_c",
                source_thread_id="5",
                from_name="Spammer",
                request="spam",
            ),
        ],
    )
    store.set_inbox_truth("messenger", "messenger", {"M7_a", "M6_b", "M5_c"}, floor="2020-01-01T00:00:00")

    def folder(name: str) -> list[str]:
        body = app.handle("GET", f"/api/threads?account=messenger&folder={name}", None, b"").body
        return [t["thread_id"] for t in json.loads(body)["threads"]]

    assert folder("inbox") == ["messenger:7"]  # both requests hidden
    assert folder("requests") == ["messenger:6"]  # only "You may know", not spam
    assert folder("spam") == ["messenger:5"]  # the spam-request surfaces here


def test_messenger_requests_reconcile_sets_classes_and_clears_stale_flags(app: BentoApp) -> None:
    # M22: a complete /requests/ walk posts each seen conversation's class; the server sets those and clears the
    # flag on any thread no longer in Messenger's Requests, so a stale flag can't strand a conversation.
    store = app._store
    store.upsert_account("messenger", "messenger")
    store.upsert_messages(
        "messenger",
        [
            webserver.IngestMessage(
                source="messenger",
                subject="a",
                source_message_id="Ma",
                source_thread_id="a",
                from_name="A",
                request="request",
            ),
            webserver.IngestMessage(
                source="messenger",
                subject="b",
                source_message_id="Mb",
                source_thread_id="b",
                from_name="B",
                request="request",
            ),
            webserver.IngestMessage(
                source="messenger", subject="c", source_message_id="Mc", source_thread_id="c", from_name="C"
            ),
        ],
    )
    # Walk saw A (now on the Spam tab) and C (a new You-may-know request); it did NOT see B -> B left Requests.
    payload = json.dumps(
        {
            "account": "messenger",
            "source": "messenger",
            "complete": True,
            "request_classes": {"a": "spam", "c": "request"},
        }
    )
    resp = json.loads(app.handle("POST", "/api/inbox-truth", None, payload.encode()).body)
    assert resp["applied"] is True
    assert resp["cleared"] == 1  # B

    def folder(name: str) -> list[str]:
        body = app.handle("GET", f"/api/threads?account=messenger&folder={name}", None, b"").body
        return [t["thread_id"] for t in json.loads(body)["threads"]]

    assert folder("requests") == ["messenger:c"]  # C set to a You-may-know request
    assert folder("spam") == ["messenger:a"]  # A moved to the Spam tab
    # B's stale flag is cleared, so it is no longer stranded in either request view.
    assert "messenger:b" not in folder("requests")
    assert "messenger:b" not in folder("spam")


def test_messenger_requests_reconcile_partial_walk_sets_but_never_clears(app: BentoApp) -> None:
    # A partial walk (complete=false) must only set classes, never clear -- a half-rendered walk can't strand or
    # un-strand anything.
    store = app._store
    store.upsert_account("messenger", "messenger")
    store.upsert_messages(
        "messenger",
        [
            webserver.IngestMessage(
                source="messenger",
                subject="d",
                source_message_id="Md",
                source_thread_id="d",
                from_name="D",
                request="request",
            ),
        ],
    )
    payload = json.dumps(
        {
            "account": "messenger",
            "source": "messenger",
            "complete": False,
            "request_classes": {},
        }
    )
    resp = json.loads(app.handle("POST", "/api/inbox-truth", None, payload.encode()).body)
    assert resp["applied"] is True
    assert resp["cleared"] == 0  # nothing cleared on a partial walk
    body = app.handle("GET", "/api/threads?account=messenger&folder=requests", None, b"").body
    assert [t["thread_id"] for t in json.loads(body)["threads"]] == ["messenger:d"]  # D still flagged


def test_messenger_react_endpoint_queues_the_reaction(app: BentoApp) -> None:
    store = app._store
    store.update_settings({"messenger_mirror": {"enabled": True, "dry_run": True}})
    store.upsert_messages(
        "messenger",
        [
            webserver.IngestMessage(
                source="messenger", subject="hi", source_message_id="M55_m1", source_thread_id="55", from_name="Tom"
            )
        ],
    )
    # An emoji Messenger does not offer is a 400, never queued.
    bad = json.dumps({"thread_id": "messenger:55", "source_message_id": "M55_m1", "emoji": "🤯"})
    assert app.handle("POST", "/api/messenger/react", None, bad.encode()).status == 400
    good = json.dumps({"thread_id": "messenger:55", "source_message_id": "M55_m1", "emoji": "👍"})
    assert app.handle("POST", "/api/messenger/react", None, good.encode()).status == 200
    [pending] = store.pending_actions("messenger")
    assert pending["action"] == "react"
    assert pending["emoji"] == "👍"
    assert pending["source_message_id"] == "M55_m1"


def test_gmail_react_endpoint_takes_any_emoji_and_refuses_a_remove(app: BentoApp) -> None:
    # S21: Gmail accepts any single emoji (no fixed offered set) and is add-only -- a remove comes back 409.
    store = app._store
    store.upsert_messages(
        "someone@example.com",
        [webserver.IngestMessage(source="gmail", subject="hi", source_message_id="gm1", source_thread_id="t1")],
    )
    good = json.dumps({"thread_id": "gmail:t1", "source_message_id": "gm1", "emoji": "🦄"})
    assert app.handle("POST", "/api/messenger/react", None, good.encode()).status == 200
    # It waits out the undo window, and the extension is woken when that ends, not before (a2902).
    assert store.pending_actions("someone@example.com") == []
    [wake] = app._sync._alarms
    assert 6 < wake - time.monotonic() <= 8
    app._sync._alarms.clear()
    store._conn.execute("UPDATE actions SET retry_after = ''")
    store._conn.commit()
    [pending] = store.pending_actions("someone@example.com")
    assert pending["action"] == "react" and pending["emoji"] == "🦄"

    def refusal() -> str:
        return str(
            json.loads(app.handle("GET", "/api/threads/gmail:t1", None, b"").body)["messages"][0]["react_refusal"]
        )

    # With the Gmail tab it may have gone out, so the page offers no change; refused, it does again (a2924).
    assert refusal() == "Gmail can't remove a sent reaction"
    change = app.handle("POST", "/api/messenger/react", None, good.replace("🦄", "🎉").encode())
    assert change.status == 409
    # Refused, it is tried again at once, so the word that it failed doesn't take minutes.
    report = {"results": [{"id": pending["id"], "turn": pending["turn"], "ok": False, "error": "HTTP 400"}]}
    assert app.handle("POST", "/api/actions/report", None, json.dumps(report).encode()).status == 200
    assert len(app._sync._alarms) == 1
    assert refusal() == ""
    remove = json.dumps({"thread_id": "gmail:t1", "source_message_id": "gm1", "emoji": "🦄", "remove": True})
    resp = app.handle("POST", "/api/messenger/react", None, remove.encode())
    assert resp.status == 409
    assert json.loads(resp.body)["error"] == "Gmail can't remove a sent reaction"


@pytest.mark.parametrize("maybe_sent", [True, False])
def test_gmail_react_held_unheard_can_be_changed_only_if_it_never_left(app: BentoApp, maybe_sent: bool) -> None:
    # a2926: "no response from tab" may hide a reaction that landed, and a changed one would put both in Gmail.
    store = app._store
    store.upsert_messages(
        "someone@example.com",
        [webserver.IngestMessage(source="gmail", subject="hi", source_message_id="gm1", source_thread_id="t1")],
    )

    def react(emoji: str) -> int:
        body = json.dumps({"thread_id": "gmail:t1", "source_message_id": "gm1", "emoji": emoji})
        return app.handle("POST", "/api/messenger/react", None, body.encode()).status

    def handed_out() -> list[dict[str, object]]:
        store._conn.execute("UPDATE actions SET retry_after = ''")
        store._conn.commit()
        return store.pending_actions("someone@example.com")

    def refusal() -> str:
        thread = json.loads(app.handle("GET", "/api/threads/gmail:t1", None, b"").body)
        return str(thread["messages"][0]["react_refusal"])

    assert react("👍") == 200
    [first] = handed_out()
    result = {"id": first["id"], "turn": first["turn"], "ok": False, "retry": True, "error": "no response from tab"}
    report = json.dumps({"results": [{**result, "maybe_sent": True} if maybe_sent else result]})
    assert app.handle("POST", "/api/actions/report", None, report.encode()).status == 200
    assert refusal() == ("Gmail may already have your reaction, and can't change it" if maybe_sent else "")
    assert react("🎉") == (409 if maybe_sent else 200)
    [again] = handed_out()  # one emoji goes out, never both
    assert again["emoji"] == ("👍" if maybe_sent else "🎉")
    store.complete_action(int(str(again["id"])), ok=True)
    assert refusal() == "Gmail can't remove a sent reaction"


def test_spam_report_action_is_accepted_only_for_an_e2ee_messenger_chat(app: BentoApp) -> None:
    store = app._store
    store.update_settings({"messenger_mirror": {"enabled": True, "dry_run": True}})
    store.upsert_messages(
        "messenger",
        [
            webserver.IngestMessage(
                source="messenger", subject="e", source_message_id="M71_a", source_thread_id="71", e2ee=True
            ),
            webserver.IngestMessage(source="messenger", subject="p", source_message_id="M72_b", source_thread_id="72"),
        ],
    )
    # The non-e2ee thread is refused (applied 0); the e2ee one queues a dry-run spam report.
    plain = json.dumps({"action": "spam", "thread_ids": ["messenger:72"]})
    assert json.loads(app.handle("POST", "/api/actions", None, plain.encode()).body)["applied"] == 0
    enc = json.dumps({"action": "spam", "thread_ids": ["messenger:71"]})
    assert json.loads(app.handle("POST", "/api/actions", None, enc.encode()).body)["applied"] == 1
    [pending] = store.pending_actions("messenger")
    assert pending["action"] == "spam"
    assert pending["dry_run"] is True


def test_confirm_live_arms_one_chosen_chat_but_never_a_bulk_action(app: BentoApp) -> None:
    # The explicit per-chat confirm lifts dry-run for a single chosen Delete/Report-spam; a confirm_live on a
    # multi-thread submit is ignored (a bulk action never carries one), so those stay in dry-run (a2795 M24/M25).
    store = app._store
    store.update_settings({"messenger_mirror": {"enabled": True, "dry_run": True}})
    store.upsert_messages(
        "messenger",
        [
            webserver.IngestMessage(
                source="messenger", subject="a", source_message_id="M81_a", source_thread_id="81", e2ee=True
            ),
            webserver.IngestMessage(
                source="messenger", subject="b", source_message_id="M82_b", source_thread_id="82", e2ee=True
            ),
        ],
    )
    bulk = json.dumps({"action": "spam", "thread_ids": ["messenger:81", "messenger:82"], "confirm_live": True})
    assert json.loads(app.handle("POST", "/api/actions", None, bulk.encode()).body)["applied"] == 2
    assert all(p["dry_run"] is True for p in store.pending_actions("messenger"))  # bulk confirm ignored
    one = json.dumps({"action": "delete", "thread_ids": ["messenger:81"], "confirm_live": True})
    assert json.loads(app.handle("POST", "/api/actions", None, one.encode()).body)["applied"] == 1
    armed = {p["action"]: p for p in store.pending_actions("messenger")}
    assert armed["delete"]["dry_run"] is False  # the single chosen chat is armed live


def test_an_action_settled_without_a_change_there_keeps_the_reason(app: BentoApp) -> None:
    # A read mark on a chat archived in Messenger: done, never rolled back, and its result says nothing was cleared.
    store = app._store
    why = "not applied at source: the chat is archived or gone there"
    rows = [webserver.IngestMessage(subject="x", source_message_id=f"m{i}", source_thread_id=f"t{i}") for i in (1, 2)]
    store.upsert_messages("you@example.com", rows)
    threads = [r["thread_id"] for r in store._conn.execute("SELECT thread_id FROM messages ORDER BY thread_id")]
    for thread_id, not_applied, kept in zip(threads, (True, False), (why, ""), strict=True):
        assert store.perform_action("archive", thread_id) is not None
        [handed] = store.pending_actions("you@example.com")
        item = {"id": handed["id"], "ok": True, "error": why, "not_applied": not_applied}
        app.handle("POST", "/api/actions/report", None, json.dumps({"results": [item]}).encode())
        row = store._conn.execute("SELECT state, result FROM actions WHERE id = ?", (handed["id"],)).fetchone()
        assert (row["state"], row["result"]) == ("done", kept)
    assert store.failed_actions_since("2000-01-01") == []


def test_actions_report_retry_holds_a_not_ready_action(app: BentoApp) -> None:
    # The extension reports retry=true when the account's Gmail tab is not ready: the batch was never
    # attempted, so the action is held pending (not failed/rolled back) and applies once the tab is up.
    store = app._store
    store.upsert_messages(
        "you@example.com",
        [webserver.IngestMessage(subject="x", source_message_id="m1", source_thread_id="t1")],
    )
    [thread_id] = [r["thread_id"] for r in store._conn.execute("SELECT thread_id FROM messages")]
    assert store.perform_action("archive", thread_id) is not None
    [handed] = store.pending_actions("you@example.com")
    body = json.dumps(
        {"results": [{"id": handed["id"], "ok": False, "retry": True, "error": "Gmail session not ready"}]}
    )
    assert app.handle("POST", "/api/actions/report", None, body.encode()).status == 200
    [(state, result)] = store._conn.execute(
        "SELECT state, result FROM actions WHERE id = ?", (handed["id"],)
    ).fetchall()
    assert state == "queued"
    # The reason the tab gave is kept even though it isn't in the "waiting: " form (a2888): a held action
    # must never surface an empty reason.
    assert result == "Gmail session not ready"
    assert store.failed_actions_since("2000-01-01") == []


def test_snooze_endpoint_queues_gmail_snooze(app: BentoApp) -> None:
    store = app._store
    store.upsert_messages(
        "you@example.com",
        [webserver.IngestMessage(subject="x", source_message_id="m1", source_thread_id="t1")],
    )
    [thread_id] = [r["thread_id"] for r in store._conn.execute("SELECT thread_id FROM messages")]
    body = json.dumps({"thread_ids": [thread_id], "until": "2099-01-04T08:00:00+00:00"}).encode()
    r = app.handle("POST", "/api/snooze", None, body)
    assert json.loads(r.body)["applied"] == 1
    [action] = store.pending_actions("you@example.com")
    assert (action["action"], action["wake_at"]) == ("snooze", "2099-01-04T08:00:00+00:00")


def _chat_thread(app: BentoApp, thread_id: str, source: str) -> str:
    """Seed one chat-source conversation (slack/messenger/linkedin/messages) in the inbox, keyed by a
    source-prefixed Bento thread id so the snooze source archive/unarchive finds it."""
    store = app._store
    store.upsert_messages(
        "you@example.com",
        [webserver.IngestMessage(subject="x", source_message_id="x1", source_thread_id="X")],
    )
    store._conn.execute(
        "UPDATE messages SET thread_id = ?, source = ?, in_inbox = 1, inbox_reason = 'test'",
        (thread_id, source),
    )
    store._conn.commit()
    return thread_id


def _thread_in_inbox(app: BentoApp, thread_id: str) -> bool:
    row = app._store._conn.execute("SELECT MAX(in_inbox) FROM messages WHERE thread_id = ?", (thread_id,)).fetchone()
    return bool(row[0])


def _snooze(app: BentoApp, thread_id: str, until: str) -> int:
    body = json.dumps({"thread_ids": [thread_id], "until": until}).encode()
    return json.loads(app.handle("POST", "/api/snooze", None, body).body)["applied"]


def test_snooze_archives_a_non_gmail_thread_at_the_source(app: BentoApp) -> None:
    store = app._store
    tid = _chat_thread(app, "linkedin:L1", "linkedin")
    assert _snooze(app, tid, "2099-01-04T08:00:00+00:00") == 1
    assert not _thread_in_inbox(app, tid)  # archived where it lives while it sleeps
    rows = store._conn.execute(
        "SELECT action, state FROM actions WHERE thread_id = ? AND actor = 'snooze'", (tid,)
    ).fetchall()
    assert [(r["action"], r["state"]) for r in rows] == [("archive", "queued")]


def test_unsnooze_unarchives_a_non_gmail_thread_at_the_source(app: BentoApp) -> None:
    store = app._store
    tid = _chat_thread(app, "linkedin:L2", "linkedin")
    assert _snooze(app, tid, "2099-01-04T08:00:00+00:00") == 1
    assert _snooze(app, tid, "") == 1  # unsnooze
    assert _thread_in_inbox(app, tid)  # unarchived at the source, back in the inbox
    actions = [
        str(r["action"])
        for r in store._conn.execute(
            "SELECT action FROM actions WHERE thread_id = ? AND actor = 'snooze' ORDER BY id", (tid,)
        )
    ]
    assert actions == ["archive", "unarchive"]


def test_a_due_source_snooze_wakes_on_a_thread_list_read(app: BentoApp) -> None:
    store = app._store
    tid = _chat_thread(app, "linkedin:L3", "linkedin")
    assert _snooze(app, tid, "2099-01-04T08:00:00+00:00") == 1
    assert not _thread_in_inbox(app, tid)
    store._conn.execute("UPDATE snoozes SET until = '2000-01-01T00:00:00+00:00'")
    store._conn.commit()
    app.handle("GET", "/api/threads", None, b"")  # a plain list read wakes it
    assert _thread_in_inbox(app, tid)
    assert store.snoozed_until(tid) == ""


def test_a_due_source_snooze_wakes_on_the_pending_accounts_poll(app: BentoApp) -> None:
    store = app._store
    tid = _chat_thread(app, "linkedin:L4", "linkedin")
    assert _snooze(app, tid, "2099-01-04T08:00:00+00:00") == 1
    store._conn.execute("UPDATE snoozes SET until = '2000-01-01T00:00:00+00:00'")
    store._conn.commit()
    app.handle("GET", "/api/actions/pending-accounts", None, b"")  # the extension's poll wakes it
    assert _thread_in_inbox(app, tid)
    assert store.snoozed_until(tid) == ""


def test_snooze_does_not_archive_a_gmail_thread(app: BentoApp) -> None:
    store = app._store
    store.upsert_messages(
        "you@example.com",
        [webserver.IngestMessage(subject="x", source_message_id="m1", source_thread_id="t1")],
    )
    [tid] = [str(r["thread_id"]) for r in store._conn.execute("SELECT thread_id FROM messages")]
    assert _snooze(app, tid, "2099-01-04T08:00:00+00:00") == 1
    # Gmail snoozes natively: a snooze action queued for the extension, never a snooze-actor archive.
    assert store._conn.execute("SELECT COUNT(*) FROM actions WHERE actor = 'snooze'").fetchone()[0] == 0
    [action] = store.pending_actions("you@example.com")
    assert action["action"] == "snooze"


def _sending_draft(app: BentoApp) -> int:
    store = app._store
    draft = store.create_draft("you@example.com", "gmail", "compose", to_addr="a@example.com", body="Hi")
    store.send_draft(draft["id"], store.arm_draft(draft["id"]))
    store.pending_sends("you@example.com")
    return int(draft["id"])


def _report_send(app: BentoApp, result: dict) -> None:
    r = app.handle("POST", "/api/sends/report", None, json.dumps({"results": [result]}).encode())
    assert json.loads(r.body)["recorded"] == 1


def test_sends_report_retry_requeues_without_failing(app: BentoApp) -> None:
    draft_id = _sending_draft(app)
    _report_send(app, {"id": draft_id, "ok": False, "retry": True, "error": "Gmail tab is in view"})
    draft = app._store.get_draft(draft_id)
    assert (draft["state"], draft["result"]) == ("queued", "Gmail tab is in view")


def test_compose_draft_takes_its_source_from_the_accounts_kind(app: BentoApp) -> None:
    # a2807: a compose has no thread to take a source from, so it must take it from the account's own
    # kind -- a Messages compose is stored source='messages' (read-only, routed right), not 'gmail'.
    _approve_account(app, "messages", "messages")
    _approve_account(app, "slack", "ws")
    body = json.dumps({"kind": "compose", "account": "messages"}).encode()
    draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
    assert draft["source"] == "messages"
    # A Gmail compose is still gmail; a Slack compose is slack.
    gmail = json.loads(
        app.handle(
            "POST", "/api/drafts", None, json.dumps({"kind": "compose", "account": "you@example.com"}).encode()
        ).body
    )
    assert gmail["source"] == "gmail"
    slack = json.loads(
        app.handle("POST", "/api/drafts", None, json.dumps({"kind": "compose", "account": "ws"}).encode()).body
    )
    assert slack["source"] == "slack"


def test_a_refused_send_reports_the_gmail_copy_it_took_out(app: BentoApp) -> None:
    store = app._store
    draft = store.create_draft(
        "you@example.com", "gmail", "reply", gmail_thread_id="1a2c43cf139689bc", to_addr="a@example.com", body="Hi"
    )
    store.copy_draft_to_gmail(draft["id"])
    [order] = store.pending_gmail_drafts("you@example.com")
    store.settle_gmail_draft(order["id"], order["turn"], "saved", order["stamp_ms"])
    store.send_draft(draft["id"], store.arm_draft(draft["id"]))
    store.pending_sends("you@example.com")
    _report_send(app, {"id": draft["id"], "ok": False, "error": "Not sent", "copy_gone": True})
    assert store.get_draft(draft["id"])["result"] == "Not sent"
    assert store.copy_draft_to_gmail(draft["id"])  # nothing changed, but Gmail has no copy any more


def test_drafts_list_shows_what_needs_scott_and_a_waiting_send_can_be_stopped(app: BentoApp) -> None:
    empty = json.loads(app.handle("POST", "/api/drafts", None, json.dumps({"kind": "compose"}).encode()).body)
    draft_id = _sending_draft(app)
    _report_send(app, {"id": draft_id, "ok": False, "retry": True, "error": "Gmail tab is in view"})
    listed = json.loads(app.handle("GET", "/api/drafts", None, b"").body)["drafts"]
    assert [d["id"] for d in listed] == [draft_id]
    assert empty["id"] not in [d["id"] for d in listed]
    assert listed[0]["result"] == "Gmail tab is in view"
    stopped = json.loads(app.handle("POST", f"/api/drafts/{draft_id}/unqueue", None, b"").body)
    assert (stopped["state"], stopped["result"]) == ("draft", "")
    assert app.handle("POST", "/api/drafts/999/unqueue", None, b"").status == 404


def test_inbox_truth_authoritative_threads_sweeps_absent_messenger_threads(app: BentoApp) -> None:
    # A complete Chats-list walk posts its conversation-id set; the server drops any in-inbox Messenger
    # thread it did not see (a2795 A01). Rows are aged so no recency guard fires.
    store = app._store
    old = (datetime.now(UTC) - timedelta(days=30)).isoformat()
    for cid in ("keep", "gone"):
        store._conn.execute(
            "INSERT INTO messages (message_id, thread_id, source, account, eml, received_at, ts_utc, in_inbox)"
            " VALUES (?,?,'messenger','me','{}',?,?,1)",
            (f"messenger:M{cid}_x", f"messenger:{cid}", old, old),
        )
    store._conn.commit()
    body = json.dumps({"account": "me", "source": "messenger", "authoritative_threads": ["keep"]}).encode()
    first = json.loads(app.handle("POST", "/api/inbox-truth", None, body).body)
    assert first["applied"] is False  # first walk is only a candidate (A01 first-walk gap)
    # Age the candidate past the confirm gap so a second agreeing walk sweeps.
    store._conn.execute(
        "UPDATE inbox_sweep_state SET candidate_at = ? WHERE source = 'messenger'",
        ((datetime.now(UTC) - timedelta(minutes=11)).isoformat(),),
    )
    store._conn.commit()
    resp = json.loads(app.handle("POST", "/api/inbox-truth", None, body).body)
    assert resp["removed"] == 1
    membership = dict(store._conn.execute("SELECT thread_id, in_inbox FROM messages").fetchall())
    assert membership == {"messenger:keep": 1, "messenger:gone": 0}


def test_inbox_truth_authoritative_with_floor_sweeps_on_the_first_walk(app: BentoApp) -> None:
    # The walk posts its deepest drawn instant (floor, epoch seconds); the removal is bounded to what it covered,
    # so a single honest walk sweeps at once -- no two-walk wait, which never let a first walk drop a chat deleted
    # below the recent window (a2884).
    store = app._store
    old = (datetime.now(UTC) - timedelta(days=30)).isoformat()
    for cid in ("keep", "gone"):
        store._conn.execute(
            "INSERT INTO messages (message_id, thread_id, source, account, eml, received_at, ts_utc, in_inbox)"
            " VALUES (?,?,'messenger','me','{}',?,?,1)",
            (f"messenger:M{cid}_x", f"messenger:{cid}", old, old),
        )
    store._conn.commit()
    floor_epoch = (datetime.now(UTC) - timedelta(days=60)).timestamp()
    body = json.dumps(
        {"account": "me", "source": "messenger", "authoritative_threads": ["keep"], "floor": floor_epoch}
    ).encode()
    resp = json.loads(app.handle("POST", "/api/inbox-truth", None, body).body)
    assert resp["applied"] is True
    assert resp["removed"] == 1  # swept on the FIRST walk, no candidate aging needed
    membership = dict(store._conn.execute("SELECT thread_id, in_inbox FROM messages").fetchall())
    assert membership == {"messenger:keep": 1, "messenger:gone": 0}


def test_inbox_truth_complete_walk_sweeps_a_stale_chat_older_than_the_list(app: BentoApp) -> None:
    # A complete walk (complete=true) reached the list's bottom, so it sweeps a chat OLDER than anything still in
    # the list on the FIRST walk, even when the walk carries a floor at the oldest drawn row -- Prime's live case,
    # a short fully-drawn Chats list that must still drop the stale "Events" chats Scott deleted months ago (a2884).
    store = app._store
    recent = (datetime.now(UTC) - timedelta(days=1)).isoformat()
    stale = datetime(2026, 10, 1, tzinfo=UTC).isoformat()
    for cid, when in [("keep", recent), ("events", stale)]:
        store._conn.execute(
            "INSERT INTO messages (message_id, thread_id, source, account, eml, received_at, ts_utc, in_inbox)"
            " VALUES (?,?,'messenger','me','{}',?,?,1)",
            (f"messenger:M{cid}_x", f"messenger:{cid}", when, when),
        )
    store._conn.commit()
    # The floor is the deepest DRAWN row (the kept recent chat) -- a floored walk would miss the older "events" chat,
    # but complete=true makes the server sweep every unseen thread regardless of age.
    floor_epoch = (datetime.now(UTC) - timedelta(days=2)).timestamp()
    body = json.dumps(
        {
            "account": "me",
            "source": "messenger",
            "authoritative_threads": ["keep"],
            "floor": floor_epoch,
            "complete": True,
        }
    ).encode()
    resp = json.loads(app.handle("POST", "/api/inbox-truth", None, body).body)
    assert resp["applied"] is True
    assert resp["removed"] == 1  # the stale chat, below the floor, swept on the FIRST walk because the walk is complete
    membership = dict(store._conn.execute("SELECT thread_id, in_inbox FROM messages").fetchall())
    assert membership == {"messenger:keep": 1, "messenger:events": 0}


def test_inbox_truth_authoritative_brings_back_a_mirrored_archive_moved_to_chats(app: BentoApp) -> None:
    # A chat archived in Bento (the archive reached Messenger) that is back in Messenger's Chats -- Messenger
    # moved it back when a reply arrived -- returns to Bento's inbox off the same authoritative walk (a2884).
    store = app._store
    hour_ago = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
    store._conn.execute(
        "INSERT INTO messages (message_id, thread_id, source, account, eml, received_at, ts_utc, in_inbox, archived_at)"
        " VALUES ('messenger:Mellek_x','messenger:ellek','messenger','me','{}',?,?,0,?)",
        (hour_ago, hour_ago, hour_ago),
    )
    store._conn.execute(
        "INSERT INTO actions (action, thread_id, account, state, landed_at, settled_at, created_at, updated_at)"
        " VALUES ('archive','messenger:ellek','me','done',?,?,?,?)",
        (hour_ago, hour_ago, hour_ago, hour_ago),
    )
    store._conn.commit()
    body = json.dumps({"account": "me", "source": "messenger", "authoritative_threads": ["ellek"]}).encode()
    resp = json.loads(app.handle("POST", "/api/inbox-truth", None, body).body)
    assert resp["back"] == 1
    row = store._conn.execute(
        "SELECT in_inbox, archived_at FROM messages WHERE thread_id = 'messenger:ellek'"
    ).fetchone()
    assert (row["in_inbox"], row["archived_at"]) == (1, "")


def test_chat_forward_composes_into_the_picked_conversation(app: BentoApp) -> None:
    # A forward on a chat source is a new message into the conversation the user picked, carrying the
    # source message's text under a "Forwarded from <label>" line. Bento composes it down the one send
    # path — no native forward dialog — so the forward lands in the target, not the source.
    _approve_account(app, "slack", "workspace")
    app._store.update_settings({"sync_window_days": 0})
    app.handle(
        "POST",
        "/api/ingest",
        None,
        json.dumps(
            {
                "account": "workspace",
                "source": "slack",
                "messages": [
                    {
                        "source_message_id": "1700000000.000111",
                        "subject": "hi",
                        "body_text": "the original words",
                        "source_thread_id": "D0SRC111",
                        "ts": 1_700_000_000,
                    }
                ],
            }
        ).encode(),
    )
    _ingest_slack_thread(app, "D0TGT222")

    draft = json.loads(
        app.handle(
            "POST",
            "/api/drafts",
            None,
            json.dumps({"kind": "forward", "thread_id": "slack:D0SRC111", "forward_to": "slack:D0TGT222"}).encode(),
        ).body
    )
    assert draft["source"] == "slack"
    assert draft["thread_id"] == "slack:D0TGT222"  # routed to the picked target, not the source
    assert draft["slack_channel"] == "D0TGT222"
    assert draft["body"].startswith("Forwarded from ")
    assert "the original words" in draft["body"]


def test_chat_forward_opens_as_a_new_message_with_the_chosen_text(app: BentoApp) -> None:
    # From the button on a message: nobody is picked yet, so it goes nowhere until the editor's To names someone.
    for account in app._store.list_accounts("pending"):
        app._store.update_account(account.id, enabled=True, status="approved")
    app._store.upsert_account("messenger", "messenger")
    lines = [
        IngestMessage(
            source="messenger",
            source_message_id=f"M{n}",
            source_thread_id="9",
            from_name="Ann",
            to="Ann",
            body_text=text,
        )
        for n, text in enumerate(("first words", "second words", ""))
    ]
    app._store.upsert_messages("messenger", lines)

    def forward(message_id: str) -> tuple[int, dict[str, Any]]:
        asked = {"kind": "forward", "thread_id": "messenger:9", "message_id": message_id}
        answer = app.handle("POST", "/api/drafts", None, json.dumps(asked).encode())
        return answer.status, json.loads(answer.body)

    status, draft = forward("messenger:M0")
    assert (status, draft["kind"], draft["source"], draft["account"], draft["thread_id"]) == (
        200,
        "compose",
        "messenger",
        "messenger",
        "",
    )
    assert draft["body"] == "Forwarded from Ann\n\nfirst words"
    assert forward("messenger:M2")[0] == 400  # no text in it
    assert forward("messenger:M7")[0] == 400  # not in this conversation


@pytest.mark.parametrize(
    ("source", "chip", "to", "heading"),
    [
        ("slack", "DM", "Ann", "DM with Ann"),
        ("slack", "Group DM", "Ann, Bob, me", "Group DM: Ann, Bob"),
        ("slack", "#general", "", "#general"),
        ("messages", "DM", "Ann", "DM with Ann"),
        ("messages", "Group DM", "Ann, Bob", "Group DM: Ann, Bob"),
        ("linkedin", "DM", "Ann", "DM with Ann"),
        ("linkedin", "InMail", "Ann", "Ann"),
        ("messenger", "DM", "Ann Lee", "Ann Lee"),
        ("messenger", "DM", "", "DM with Ann"),  # the chat's name was never read
    ],
)
def test_a_chat_forward_never_quotes_another_message(
    app: BentoApp, source: str, chip: str, to: str, heading: str
) -> None:
    # a2940: the heading used the chat's display title, which ends in its latest line (a channel's first line), so a
    # message he did not forward went out with the one he did.
    for account in app._store.list_accounts("pending"):
        app._store.update_account(account.id, enabled=True, status="approved")
    app._store.upsert_account(source, source)
    texts = ("the first words", "the chosen words", "the latest words")
    lines = [
        IngestMessage(
            source=source,
            source_message_id=f"M{n}",
            source_thread_id="C9",
            from_name="Ann",
            to=to,
            chip=chip,
            subject=text,
            body_text=text,
            ts=1_700_000_000.0 + n,
        )
        for n, text in enumerate(texts)
    ]
    app._store.upsert_messages(source, lines)
    for n, text in enumerate(texts):
        asked = {"kind": "forward", "thread_id": f"{source}:C9", "message_id": f"{source}:M{n}"}
        draft = json.loads(app.handle("POST", "/api/drafts", None, json.dumps(asked).encode()).body)
        assert draft["body"] == f"Forwarded from {heading}\n\n{text}"


def test_a_mail_forward_shows_the_message_gmail_will_add(app: BentoApp) -> None:
    # a2914: the editor was empty, so nothing said what would go. It is shown apart from the body, since Gmail adds it
    # as it sends and a copy in the body would go twice.
    lines = [
        IngestMessage(
            source_message_id=f"m{n}",
            source_thread_id="abc123",
            from_name="Ann",
            from_address="ann@example.com",
            to="me@example.com",
            subject="Plans",
            body_text=text,
            ts=1_700_000_000.0 + n,
        )
        for n, text in enumerate(("first words", "the latest words"))
    ]
    app._store.upsert_messages("me@example.com", lines)

    def drafted(kind: str) -> dict[str, Any]:
        asked = {"kind": kind, "thread_id": "gmail:abc123"}
        made = json.loads(app.handle("POST", "/api/drafts", None, json.dumps(asked).encode()).body)
        again = json.loads(app.handle("GET", f"/api/drafts/{made['id']}", None, b"").body)
        assert again.get("forwarded") == made.get("forwarded")  # and when it is opened again from Drafts
        return made

    forward = drafted("forward")
    assert forward["body"] == ""
    shown = forward["forwarded"]
    assert (shown["from"], shown["subject"], shown["to"]) == ("Ann <ann@example.com>", "Plans", "me@example.com")
    assert shown["body"] == "the latest words"
    assert "forwarded" not in drafted("reply")


def test_chat_forward_without_a_source_message_is_refused(app: BentoApp) -> None:
    _approve_account(app, "slack", "workspace")
    app._store.update_settings({"sync_window_days": 0})
    _ingest_slack_thread(app, "D0TGT222")
    r = app.handle(
        "POST",
        "/api/drafts",
        None,
        json.dumps({"kind": "forward", "thread_id": "slack:D0MISSING", "forward_to": "slack:D0TGT222"}).encode(),
    )
    assert r.status == 400


def test_chat_forward_into_an_unknown_conversation_is_refused(app: BentoApp) -> None:
    # A forged or stale forward_to names a conversation Bento does not hold. The forward is a compose into a
    # picked conversation, so it must be refused at create -- a forward draft would otherwise slip past the
    # send path's picker guard (which only fires for kind="compose") and send into the void (gatehouse #137).
    _approve_account(app, "slack", "workspace")
    app._store.update_settings({"sync_window_days": 0})
    app.handle(
        "POST",
        "/api/ingest",
        None,
        json.dumps(
            {
                "account": "workspace",
                "source": "slack",
                "messages": [
                    {
                        "source_message_id": "1700000000.000111",
                        "subject": "hi",
                        "body_text": "the original words",
                        "source_thread_id": "D0SRC111",
                        "ts": 1_700_000_000,
                    }
                ],
            }
        ).encode(),
    )
    r = app.handle(
        "POST",
        "/api/drafts",
        None,
        json.dumps({"kind": "forward", "thread_id": "slack:D0SRC111", "forward_to": "slack:D0FORGED"}).encode(),
    )
    assert r.status == 400


def test_chat_forward_patched_to_a_forged_target_is_refused_at_send(app: BentoApp) -> None:
    # A draft is PATCHable after create, so the create-time target check can be bypassed by editing the
    # forward draft's thread_id to a forged conversation. The send path guards it too: send_draft refuses a
    # picker-source forward whose target names nothing Bento holds, with a 403 (gatehouse #137).
    _approve_account(app, "slack", "workspace")
    app._store.update_settings({"sync_window_days": 0})
    app.handle(
        "POST",
        "/api/ingest",
        None,
        json.dumps(
            {
                "account": "workspace",
                "source": "slack",
                "messages": [
                    {
                        "source_message_id": "1700000000.000111",
                        "subject": "hi",
                        "body_text": "the original words",
                        "source_thread_id": "D0SRC111",
                        "ts": 1_700_000_000,
                    }
                ],
            }
        ).encode(),
    )
    _ingest_slack_thread(app, "D0TGT222")
    draft = json.loads(
        app.handle(
            "POST",
            "/api/drafts",
            None,
            json.dumps({"kind": "forward", "thread_id": "slack:D0SRC111", "forward_to": "slack:D0TGT222"}).encode(),
        ).body
    )
    # Edit the stored forward to aim at a conversation Bento never saw, then arm and send.
    app.handle("PATCH", f"/api/drafts/{draft['id']}", None, json.dumps({"thread_id": "slack:D0FORGED"}).encode())
    armed = json.loads(app.handle("POST", f"/api/drafts/{draft['id']}/arm", None, b"").body)
    r = app.handle("POST", f"/api/drafts/{draft['id']}/send", None, json.dumps({"token": armed["token"]}).encode())
    assert r.status == 403
    assert not app._store.pending_sends("slack")  # nothing was queued for the extension


def test_messenger_recipients_lists_known_conversations(app: BentoApp) -> None:
    # M03 compose picker: the recipients endpoint lists known Messenger conversations by their OWN name --
    # the other party's from_name, NOT a message preview (subject here is message text, and must not show
    # up as a recipient) -- so the picker never has to leak a search to Messenger just to populate itself.
    store = app._store
    for cid, name in (("a1", "Alice Smith"), ("b2", "Bob Jones")):
        store._conn.execute(
            "INSERT INTO messages (message_id, thread_id, source, account, from_address, from_name, subject,"
            " eml, received_at, ts_utc, in_inbox) VALUES (?,?,'messenger','me','friend',?,'last message text',"
            "'{}','2026-12-20','2026-12-20T00:00:00+00:00',1)",
            (f"messenger:M{cid}", f"messenger:{cid}", name),
        )
    store._conn.commit()
    data = json.loads(app.handle("GET", "/api/messenger/recipients", None, b"").body)
    by_name = {r["name"]: r for r in data["recipients"]}
    assert "Alice Smith" in by_name
    assert by_name["Alice Smith"]["thread_id"] == "messenger:a1"
    assert "last message text" not in by_name  # the message preview is never offered as a recipient


def test_messenger_compose_can_target_an_existing_thread(app: BentoApp) -> None:
    # M03: a Messenger compose's source and chosen conversation are PATCHable, so it sends INTO that thread.
    # The picker offers only conversations Bento already holds, so the chosen thread exists in the store.
    _approve_account(app, "messenger", "messenger")
    app._store.update_settings({"sync_window_days": 0})
    _ingest_as_source(
        app,
        "messenger",
        "messenger",
        [
            {
                "source_message_id": "m1",
                "source_thread_id": "999",
                "from_name": "Alice",
                "subject": "hi",
                "ts": 1_700_000_000,
            }
        ],
    )
    draft = json.loads(app.handle("POST", "/api/drafts", None, json.dumps({"kind": "compose"}).encode()).body)
    patch = json.dumps(
        {"account": "messenger", "source": "messenger", "thread_id": "messenger:999", "to": "Alice", "body": "hi"}
    ).encode()
    app.handle("PATCH", f"/api/drafts/{draft['id']}", None, patch)
    armed = json.loads(app.handle("POST", f"/api/drafts/{draft['id']}/arm", None, b"").body)
    app.handle("POST", f"/api/drafts/{draft['id']}/send", None, json.dumps({"token": armed["token"]}).encode())
    [pending] = app._store.pending_sends("messenger")
    assert pending["source"] == "messenger"
    assert pending["thread_id"] == "messenger:999"
    assert pending["to"] == "Alice"


def test_reply_draft_to_a_messenger_thread_is_not_stored_as_gmail(app: BentoApp) -> None:
    # A reply to a Messenger thread that has no stored detail yet (only a list-summary row, so prefill finds
    # nothing) must still carry source 'messenger' from its thread-id prefix, so it routes out the Messenger
    # send path rather than Gmail (a2795 C01).
    body = json.dumps({"kind": "reply", "thread_id": "messenger:12345"}).encode()
    draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
    assert draft["source"] == "messenger"


def test_messenger_reply_draft_carries_the_target_bubble_to_the_extension(app: BentoApp) -> None:
    # M04 direct reply: a reply draft keeps reply_to_message_id through create -> PATCH -> pending_sends, so the
    # extension can drive Messenger's own Reply on that exact bubble.
    body = json.dumps({"kind": "reply", "thread_id": "messenger:555"}).encode()
    draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
    assert draft["reply_to_message_id"] == ""
    patch = json.dumps({"account": "messenger", "body": "on it", "reply_to_message_id": "M555_ab12"}).encode()
    app.handle("PATCH", f"/api/drafts/{draft['id']}", None, patch)
    armed = json.loads(app.handle("POST", f"/api/drafts/{draft['id']}/arm", None, b"").body)
    app.handle("POST", f"/api/drafts/{draft['id']}/send", None, json.dumps({"token": armed["token"]}).encode())
    [pending] = app._store.pending_sends("messenger")
    assert pending["reply_to_message_id"] == "M555_ab12"
    assert pending["source"] == "messenger"


def test_sends_report_failure_returns_to_draft(app: BentoApp) -> None:
    draft_id = _sending_draft(app)
    _report_send(app, {"id": draft_id, "ok": False, "error": "body did not land in the compose"})
    draft = app._store.get_draft(draft_id)
    assert (draft["state"], draft["result"]) == ("draft", "body did not land in the compose")


def _folder_thread_ids(app: BentoApp, folder: str) -> list[str]:
    body = app.handle("GET", f"/api/threads?folder={folder}&account=you@example.com", None, b"").body
    return [t["thread_id"] for t in json.loads(body)["threads"]]


def test_draft_sweep_fills_drafts_folder_and_stays_out_of_sent(app: BentoApp) -> None:
    # The drafts batch carries drafts:true, so ingest must NOT sweep it into Sent (own address).
    draft_row = {
        "source": "gmail",
        "source_message_id": "d1",
        "source_thread_id": "d1",
        "from_address": "you@example.com",
        "subject": "A draft",
    }
    body = json.dumps({"account": "you@example.com", "messages": [draft_row], "drafts": True}).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200
    assert _folder_thread_ids(app, "sent") == []  # own-mail-sent sweep skipped for a drafts batch
    # A complete in:draft read: the server links exactly d1 to the Drafts folder.
    truth = json.dumps({"account": "you@example.com", "source": "gmail", "ids": ["d1"], "complete": True}).encode()
    applied = json.loads(app.handle("POST", "/api/drafts-truth", None, truth).body)
    assert (applied["applied"], applied["added"], applied["removed"]) == (True, 1, 0)
    assert _folder_thread_ids(app, "drafts") == ["gmail:d1"]
    # A later ordinary ingest from the same address runs the own-mail-sent sweep: the real send lands
    # in Sent, but the draft is excluded because it carries the Drafts label.
    sent_row = {
        "source": "gmail",
        "source_message_id": "s1",
        "source_thread_id": "s1",
        "from_address": "you@example.com",
        "subject": "A real send",
    }
    assert (
        app.handle(
            "POST", "/api/ingest", None, json.dumps({"account": "you@example.com", "messages": [sent_row]}).encode()
        ).status
        == 200
    )
    assert _folder_thread_ids(app, "sent") == ["gmail:s1"]
    assert _folder_thread_ids(app, "drafts") == ["gmail:d1"]


def test_drafts_truth_rejects_an_incomplete_sweep(app: BentoApp) -> None:
    # A truncated read must never empty the folder: it is rejected, not half-applied.
    r = app.handle(
        "POST",
        "/api/drafts-truth",
        None,
        json.dumps({"account": "you@example.com", "ids": [], "complete": False}).encode(),
    )
    assert json.loads(r.body) == {"applied": False, "skipped": "sweep incomplete"}
    assert (
        app.handle("POST", "/api/drafts-truth", None, json.dumps({"ids": [], "complete": True}).encode()).status == 400
    )


def test_full_read_gmail_labels_reach_bento_and_learned_ids_are_stored(app: BentoApp) -> None:
    store = app._store
    label = store.find_or_create_source_label(SourceLabel("gmail", "Orders", "Orders", "Orders"), "you@example.com")
    assert json.loads(app.handle("GET", "/api/gmail-labels/to-learn?account=you%40example.com", None, b"").body)[
        "paths"
    ] == ["Orders"]
    body = json.dumps({"account": "you@example.com", "label_ids": {"Orders": "^x_15"}}).encode()
    r = app.handle("POST", "/api/gmail-labels/ids", None, body)
    assert r.status == 200
    # recorded counts rows actually cached; a name with no matching Gmail label row for the account
    # records none (the observer feeds in guesses that the server must be able to drop silently).
    assert json.loads(r.body) == {"recorded": 1, "offered": 1}
    nomatch = json.dumps({"account": "you@example.com", "label_ids": {"Nope/NotAReal": "^x_99"}}).encode()
    assert json.loads(app.handle("POST", "/api/gmail-labels/ids", None, nomatch).body) == {"recorded": 0, "offered": 1}

    row = {"source": "gmail", "source_message_id": "m1", "source_thread_id": "t1", "subject": "x"}

    def ingest(truth: bool, gmail_ids: list[str]) -> None:
        payload = {
            "account": "you@example.com",
            "source": "gmail",
            "gmail_label_truth": truth,
            "messages": [{**row, "gmail_user_label_ids": gmail_ids}],
        }
        assert app.handle("POST", "/api/ingest", None, json.dumps(payload).encode()).status == 200

    ingest(False, ["^x_15"])  # a quick read carries no label truth
    [message_id] = [r["message_id"] for r in store._conn.execute("SELECT message_id FROM messages")]
    assert store.labels_for_message(message_id) == []
    ingest(True, ["^x_15"])
    assert [lbl.id for lbl in store.labels_for_message(message_id)] == [label.id]
    ingest(True, [])
    assert store.labels_for_message(message_id) == []


def test_gmail_folders_follow_gmails_labels_not_the_page_a_row_was_listed_on(app: BentoApp) -> None:
    store, me = app._store, "you@example.com"

    def post(path: str, **payload: object) -> dict:
        r = app.handle("POST", path, None, json.dumps({"account": me, "source": "gmail", **payload}).encode())
        assert r.status == 200
        return json.loads(r.body)

    def paths(hex_id: str) -> set[str]:
        return {label.path for label in store.labels_for_message(f"gmail:{hex_id}")}

    def row(hex_id: str, sender: str) -> dict:
        return {"source_message_id": hex_id, "source_thread_id": hex_id, "subject": hex_id, "from_address": sender}

    rows = [row("d1", me), row("5a", "x@example.com"), row("b1", "x@example.com"), row("c1", me)]
    post("/api/ingest", messages=rows)
    # A folder name on a listed row, even one mapped for the account, never files it.
    listed = [{**row("b1", "x@example.com"), "source_labels": ["Spam"]}]
    post("/api/ingest", messages=listed, view="sent", labels=[{"id": "Spam", "name": "Spam", "path": "Spam"}])
    assert "Spam" not in paths("b1")

    # What the early extension left behind: each folder holding the previous one's mail.
    for hex_id, wrong in (("d1", "Spam"), ("5a", "Trash"), ("b1", "Sent"), ("c1", "Trash")):
        store._conn.execute(
            "INSERT OR IGNORE INTO message_labels SELECT ?, id FROM labels WHERE path = ?", (f"gmail:{hex_id}", wrong)
        )
        store._conn.commit()
    reply = post("/api/gmail-folders", folders={"d1": [], "5a": ["Spam"]})
    assert paths("d1") == {"Sent"}  # from his own address; the drafts pass owns taking a draft out of Sent
    assert paths("5a") == {"Spam"}
    # Gmail showed neither of these, so neither moves; only the doubtful Sent one is worth a lookup.
    assert paths("c1") == {"Sent", "Trash"} and paths("b1") == {"Sent"}
    assert reply["check"] == ["b1"]
    assert post("/api/gmail-folders", folders={"b1": []}) == {
        "changed": 1,
        "check": [],
        "reminders": [],
        "ghosts": [],
    }
    assert paths("b1") == set()


def test_a_stored_draft_goes_only_once_gmail_no_longer_has_it(app: BentoApp) -> None:
    store, me = app._store, "you@example.com"

    def post(**payload: object) -> dict:
        r = app.handle("POST", "/api/gmail-folders", None, json.dumps({"account": me, **payload}).encode())
        assert r.status == 200
        return json.loads(r.body)

    ts = datetime.now(UTC).timestamp() - 3600
    row = {"source_thread_id": "a1", "from_address": me, "ts": ts}
    rows = [{**row, "source_message_id": h, "subject": h} for h in ("a1", "bad", "a2")]
    batch = json.dumps({"account": me, "source": "gmail", "messages": rows}).encode()
    assert app.handle("POST", "/api/ingest", None, batch).status == 200

    first = post(folders={"a1": ["Sent"]})
    assert sorted(g["id"] for g in first["ghosts"]) == ["a2", "bad"]
    assert {g["thread"] for g in first["ghosts"]} == {"a1"}
    assert post(folders={}, gone=["bad", 7], here=["a2"])["ghosts"] == []
    assert [m.subject for m in store.get_thread("gmail:a1").messages] == ["a1", "a2"]
    assert post(folders={}, gone=["a1", "a2"])["ghosts"] == []  # both seen: nothing to remove
    assert len(store.get_thread("gmail:a1").messages) == 2


def test_stored_snooze_reminders_go_only_once_gmail_confirms_them(app: BentoApp) -> None:
    store, me = app._store, "you@example.com"

    def post(path: str, **payload: object) -> dict:
        r = app.handle("POST", path, None, json.dumps({"account": me, "source": "gmail", **payload}).encode())
        assert r.status == 200
        return json.loads(r.body)

    def row(hex_id: str, sender: str) -> dict:
        return {"source_message_id": hex_id, "source_thread_id": "a1", "subject": hex_id, "from_address": sender}

    def stored() -> set[str]:
        return {str(r[0]) for r in store._conn.execute("SELECT message_id FROM messages")}

    nobody = "(unknown sender)"  # what Gmail itself puts on a reminder
    post("/api/ingest", messages=[row("a1", "x@example.com"), row("e1", nobody), row("e2", nobody)])
    cursor = store.sync_cursor([me])
    reply = post("/api/gmail-folders", folders={})
    assert sorted(reply["reminders"]) == ["e1", "e2"]  # they look like it, which is not enough
    assert stored() == {"gmail:a1", "gmail:e1", "gmail:e2"}
    # Gmail's label names one of them, and a real message, which is never taken out on any word.
    assert post("/api/gmail-folders", folders={}, reminders=["e1", "a1"])["reminders"] == ["e2"]
    assert stored() == {"gmail:a1", "gmail:e2"}
    assert [t.thread_id for t in store.sync_delta(cursor, [me])[0]] or store.sync_delta(cursor, [me])[1]
    assert store.remove_gmail_reminders("other@example.com", ["e2"]) == 0


def test_closing_a_gmail_reply_queues_its_copy_and_the_drafts_read_never_doubles_it(app: BentoApp) -> None:
    store, me = app._store, "you@example.com"

    def call(method: str, path: str, **payload: object) -> dict:
        r = app.handle(method, path, None, json.dumps(payload).encode() if payload else b"")
        assert r.status == 200, r.body
        return json.loads(r.body)

    row = {"source_message_id": "a1", "source_thread_id": "a1", "subject": "x", "from_address": "x@example.com"}
    call("POST", "/api/ingest", account=me, source="gmail", messages=[row])
    draft = call("POST", "/api/drafts", kind="reply", thread_id="gmail:a1", body="Sure")
    assert call("POST", f"/api/drafts/{draft['id']}/close") == {"queued": True}
    assert call("GET", "/api/gmail-drafts/pending-accounts") == {"accounts": [me]}
    (order,) = call("GET", f"/api/gmail-drafts/pending?account={me}")["drafts"]
    report = {"id": order["id"], "turn": order["turn"], "stamp_ms": order["stamp_ms"], "outcome": "saved"}
    assert call("POST", "/api/gmail-drafts/report", **report) == {"recorded": True}
    # Gmail's drafts now hold the copy and one Scott wrote in Gmail. Only his comes in.
    listed = [
        {**row, "source_message_id": h, "source_thread_id": h, "from_address": me, "gmail_draft_id": native}
        for h, native in (("c1", order["gmail_id"]), ("d1", "msg-a:r9"))
    ]
    call("POST", "/api/ingest", account=me, source="gmail", messages=listed, drafts=True)
    stored = {str(r[0]) for r in store._conn.execute("SELECT message_id FROM messages")}
    assert "gmail:d1" in stored and "gmail:c1" not in stored
    bad = app.handle("POST", "/api/gmail-drafts/report", None, b'{"id": 1, "outcome": "saved"}')
    assert bad.status == 400
    assert call("DELETE", f"/api/drafts/{draft['id']}")["deleted"]
    assert call("GET", f"/api/gmail-drafts/pending?account={me}")["drafts"][0]["discard"] is True


def test_gmail_folders_wait_for_bentos_own_change_to_land(app: BentoApp) -> None:
    store, me = app._store, "you@example.com"
    row = {"source_message_id": "a1", "source_thread_id": "a1", "subject": "x", "from_address": "x@example.com"}
    body = json.dumps({"account": me, "source": "gmail", "messages": [row]}).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200
    trash = json.dumps({"action": "trash", "thread_ids": ["gmail:a1"]}).encode()
    assert app.handle("POST", "/api/actions", None, trash).status == 200
    assert store.set_gmail_folders(me, {"a1": []}) == (0, [])  # Gmail's read predates the trash
    assert "Trash" in {label.path for label in store.labels_for_message("gmail:a1")}


# ---- newsletter nuggets ---------------------------------------------------------------------


class _FakeMemory:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []

    def __enter__(self) -> _FakeMemory:
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def list_tools(self) -> list[dict]:
        return [
            {"name": f"memory_{n}", "inputSchema": {"properties": {"query": {}, "content": {}, "id": {}}}}
            for n in ("search", "store", "delete")
        ]

    def call_tool(self, name: str, arguments: dict) -> str:
        self.calls.append((name, arguments))
        return '{"id": "ref-1"}' if name == "memory_store" else "Scott leads RHEL"


def _newsletter_thread(app: BentoApp, monkeypatch: pytest.MonkeyPatch) -> tuple[str, _FakeMemory]:
    store = app._store
    store.update_settings({"memory_server": {"side": "work", "url": "https://mem.example/mcp"}})
    memory = _FakeMemory()
    app._memory_connect = lambda _server: memory
    # No test reaches a real model: the plain per-message summary is stubbed too.
    monkeypatch.setattr(webserver, "summarize_message", lambda *_args, **_kwargs: "")
    monkeypatch.setattr(
        webserver,
        "summarize_newsletter",
        lambda *_args, **_kwargs: {"summary": "News.", "nuggets": [{"text": "A fact.", "why": "w", "tags": []}]},
    )
    store.upsert_messages(
        "you@example.com",
        [webserver.IngestMessage(subject="Weekly", source_message_id="m1", source_thread_id="t1")],
    )
    eml = "From: n@letters.example.org\r\nList-Unsubscribe: <mailto:u@x.org>\r\n\r\nbody"
    # As the body backfill leaves it: real source, its body, and the sender read from it.
    store._conn.execute(
        "UPDATE messages SET eml = ?, body_text = 'News body', from_address = 'n@letters.example.org'", (eml,)
    )
    store._conn.commit()
    [thread_id] = [r["thread_id"] for r in store._conn.execute("SELECT thread_id FROM messages")]
    return thread_id, memory


def test_opening_a_newsletter_digests_it_and_save_and_unsave_toggle(
    app: BentoApp, monkeypatch: pytest.MonkeyPatch
) -> None:
    thread_id, memory = _newsletter_thread(app, monkeypatch)
    r = app.handle("POST", f"/api/threads/{thread_id}/summarize", None, b"{}")
    [item] = json.loads(r.body)["newsletters"]
    digest = item["newsletter"]["digest"]
    assert digest["summary"] == "News."
    [nugget] = digest["nuggets"]
    # Manual by default: kept in Bento, nothing stored until Scott presses Save.
    assert (nugget["saved_at"], nugget["memory_ref"]) == ("", "")
    assert not any(name == "memory_store" for name, _ in memory.calls)
    saved = json.loads(app.handle("POST", f"/api/nuggets/{nugget['id']}/save", None, b"").body)
    assert saved["memory_ref"] == "ref-1"
    # Cached: a second open neither regenerates nor re-saves.
    app.handle("POST", f"/api/threads/{thread_id}/summarize", None, b"{}")
    assert sum(1 for name, _ in memory.calls if name == "memory_store") == 1
    assert app.handle("POST", f"/api/nuggets/{nugget['id']}/undo", None, b"").status == 200
    assert memory.calls[-1] == ("memory_delete", {"id": "ref-1"})
    # Save again after Unsave stores it again.
    assert app.handle("POST", f"/api/nuggets/{nugget['id']}/save", None, b"").status == 200
    assert sum(1 for name, _ in memory.calls if name == "memory_store") == 2
    assert app.handle("POST", "/api/nuggets/999/undo", None, b"").status == 404
    assert app.handle("POST", "/api/nuggets/999/save", None, b"").status == 404
    bad = json.dumps({"newsletter_save": "sometimes"}).encode()
    assert app.handle("POST", "/api/settings", None, bad).status == 400


def test_sender_override_turns_detection_off(app: BentoApp, monkeypatch: pytest.MonkeyPatch) -> None:
    thread_id, _ = _newsletter_thread(app, monkeypatch)
    body = json.dumps({"account": "you@example.com", "sender": "n@letters.example.org", "mode": "off"}).encode()
    assert app.handle("POST", "/api/newsletter-senders", None, body).status == 200
    detail = json.loads(app.handle("GET", f"/api/threads/{thread_id}", None, b"").body)
    assert detail["messages"][0]["newsletter"]["detected"] is False
    bad = json.dumps({"account": "you@example.com", "sender": "x", "mode": "sometimes"}).encode()
    assert app.handle("POST", "/api/newsletter-senders", None, bad).status == 400


def test_account_newsletter_fields(app: BentoApp) -> None:
    account_id = app._store.get_account("you@example.com").id
    r = app.handle("PATCH", f"/api/accounts/{account_id}", None, json.dumps({"newsletter_nuggets": True}).encode())
    row = json.loads(r.body)
    assert row["newsletter_nuggets"] is True and row["newsletter_enabled_at"]
    assert row["memory_side"] == "work" and "no memory server" in row["memory_status"]
    server = {"side": "personal", "url": "https://home.example/mcp"}
    r = app.handle("PATCH", f"/api/accounts/{account_id}", None, json.dumps({"memory_server": server}).encode())
    assert "personal accounts" in json.loads(r.body)["memory_status"]
    # A memory_server with only a token field (no side/url) is malformed and rejected; the value is
    # inert test data, not a credential.
    bad = json.dumps({"memory_server": {"token": "demo-value-123"}}).encode()
    assert app.handle("PATCH", f"/api/accounts/{account_id}", None, bad).status == 400


# ---- conversation header --------------------------------------------------------------------


def test_gmail_messages_carry_to_and_cc_from_their_headers(app: BentoApp) -> None:
    store = app._store
    store.upsert_messages(
        "you@example.com",
        [webserver.IngestMessage(subject="Plans", source_message_id="m1", source_thread_id="t1")],
    )
    eml = (
        "From: Ann <ann@example.com>\r\nTo: you@example.com, Jo Example <jo@example.com>\r\n"
        'Cc: "Lee, Kim" <kim@example.com>\r\nSubject: Plans\r\n\r\nhi'
    )
    store._conn.execute("UPDATE messages SET eml = ?", (eml,))
    [thread_id] = [r["thread_id"] for r in store._conn.execute("SELECT thread_id FROM messages")]
    detail = json.loads(app.handle("GET", f"/api/threads/{thread_id}", None, b"").body)
    assert detail["title"] == "Plans"
    recipients = detail["messages"][0]["recipients"]
    assert recipients["to"] == [
        {"name": "", "address": "you@example.com"},
        {"name": "Jo Example", "address": "jo@example.com"},
    ]
    assert recipients["cc"] == [{"name": "Lee, Kim", "address": "kim@example.com"}]


_GROUP = 'To: You@example.com, "Lee, Kim" <kim@example.com>\r\nCc: Jo <jo@example.com>, ann@example.com\r\n'


@pytest.mark.parametrize(
    ("headers", "kind", "to", "cc"),
    [
        (f"From: Ann <ann@example.com>\r\n{_GROUP}", "reply", "ann@example.com", ""),
        (f"From: ann@example.com\r\n{_GROUP}", "reply_all", "ann@example.com", "kim@example.com, jo@example.com"),
        (
            f"From: ann@example.com\r\nReply-To: Desk <desk@example.com>\r\n{_GROUP}",
            "reply_all",
            "desk@example.com",
            "kim@example.com, jo@example.com, ann@example.com",
        ),
        # His own mail: on to the people it went to, not back to himself.
        ("From: you@example.com\r\nTo: kim@example.com\r\nCc: jo@example.com\r\n", "reply", "kim@example.com", ""),
        (
            "From: you@example.com\r\nTo: kim@example.com\r\nCc: jo@example.com\r\n",
            "reply_all",
            "kim@example.com",
            "jo@example.com",
        ),
        ("From: you@example.com\r\nTo: you@example.com\r\n", "reply", "you@example.com", ""),
    ],
)
def test_a_gmail_reply_starts_with_the_people_gmail_would_pick(
    app: BentoApp, headers: str, kind: str, to: str, cc: str
) -> None:
    app._store.upsert_messages(
        "you@example.com",
        [
            webserver.IngestMessage(
                subject="Plans", source_message_id="m1", source_thread_id="t1", eml=f"{headers}Subject: Plans\r\n\r\nhi"
            )
        ],
    )
    body = json.dumps({"kind": kind, "thread_id": "gmail:t1"}).encode()
    draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
    assert (draft["to"], draft["cc"], draft["recipients_unread"]) == (to, cc, False)


_TO_GROUP = "From: ann@example.com\r\nTo: you@example.com, kim@example.com\r\n"
_TO_ANN = "From: you@example.com\r\nTo: ann@example.com\r\n"
_TO_YOU = "From: ann@example.com\r\nTo: you@example.com\r\n"


@pytest.mark.parametrize(
    ("thread", "to", "cc", "answers"),
    [
        ([_TO_GROUP, _TO_ANN], "ann@example.com", "kim@example.com", "a1"),
        (
            [_TO_GROUP, _TO_ANN, "From: you@example.com\r\nTo: bob@example.com\r\n"],
            "ann@example.com",
            "kim@example.com",
            "a1",
        ),
        # His own group mail is the one to answer, and the latest, when it is.
        (
            ["From: you@example.com\r\nTo: ann@example.com, kim@example.com\r\n", _TO_ANN],
            "ann@example.com, kim@example.com",
            "",
            "a1",
        ),
        ([_TO_ANN, _TO_GROUP], "ann@example.com", "kim@example.com", "a2"),
        # What Ann wrote to him alone stays between them, as does a conversation that never had a group.
        ([_TO_GROUP, _TO_YOU], "ann@example.com", "", "a2"),
        ([_TO_GROUP, _TO_YOU, _TO_ANN], "ann@example.com", "", "a3"),
        ([_TO_YOU, "From: you@example.com\r\nTo: bob@example.com\r\n"], "bob@example.com", "", "a2"),
    ],
)
def test_reply_all_after_his_own_answer_to_one_person_still_goes_to_the_group(
    app: BentoApp, thread: list[str], to: str, cc: str, answers: str
) -> None:
    app._store.upsert_messages(
        "you@example.com",
        [
            webserver.IngestMessage(
                subject="Plans",
                source_message_id=f"a{n}",
                source_thread_id="a1",
                eml=f"{headers}Date: Fri, 01 Jan 2027 06:0{n}:00 +0000\r\nSubject: Plans\r\n\r\nhi",
            )
            for n, headers in enumerate(thread, 1)
        ],
    )
    body = json.dumps({"kind": "reply_all", "thread_id": "gmail:a1"}).encode()
    draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
    assert (draft["to"], draft["cc"], draft["reply_to_message_id"]) == (to, cc, answers)
    assert draft["recipients_unread"] is False


@pytest.mark.parametrize(
    ("before", "to", "cc", "answers"),
    [
        ([_TO_GROUP], "ann@example.com", "kim@example.com", "a1"),
        ([_TO_GROUP, _TO_ANN], "ann@example.com", "kim@example.com", "a1"),
        ([_TO_GROUP, _TO_YOU], "ann@example.com", "", "a2"),
        ([_TO_YOU], "ann@example.com", "", "a1"),
        ([], "", "", "a1"),  # nobody is known yet, so nobody is filled in: least of all only himself
    ],
)
def test_reply_all_seconds_after_his_own_answer_never_goes_to_himself_alone(
    app: BentoApp, before: list[str], to: str, cc: str, answers: str
) -> None:
    """Gmail's list names his new answer before Bento has read who it went to (a2963)."""
    just_sent = len(before) + 1
    own = {"subject": "Plans", "source_message_id": f"a{just_sent}", "source_thread_id": "a1"}
    dated = f"Date: Fri, 01 Jan 2027 06:0{just_sent}:00 +0000"
    read = [
        webserver.IngestMessage(
            subject="Plans",
            source_message_id=f"a{n}",
            source_thread_id="a1",
            eml=f"{headers}Date: Fri, 01 Jan 2027 06:0{n}:00 +0000\r\nSubject: Plans\r\n\r\nhi",
        )
        for n, headers in enumerate(before, 1)
    ]
    listed = webserver.IngestMessage(from_address="you@example.com", date=dated.removeprefix("Date: "), **own)
    app._store.upsert_messages("you@example.com", [*read, listed])
    body = json.dumps({"kind": "reply_all", "thread_id": "gmail:a1"}).encode()
    draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
    assert (draft["to"], draft["cc"], draft["reply_to_message_id"]) == (to, cc, answers)
    assert draft["recipients_unread"] is True  # his answer may have added someone
    if before != [_TO_GROUP]:
        return
    # Sent, and then his answer is read: the next Reply all reaches the same people, with nothing left to check.
    app._store.delete_draft(draft["id"])
    stored = webserver.IngestMessage(eml=f"{_TO_ANN}{dated}\r\nSubject: Plans\r\n\r\nhi", **own)
    app._store.upsert_messages("you@example.com", [stored])
    draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
    assert (draft["to"], draft["cc"], draft["reply_to_message_id"]) == (to, cc, answers)
    assert draft["recipients_unread"] is False


@pytest.mark.parametrize(
    ("before", "to"),
    [
        ([_TO_GROUP], "ann@example.com"),
        ([_TO_GROUP, _TO_ANN], "ann@example.com"),
        ([_TO_YOU, "From: you@example.com\r\nTo: bob@example.com\r\n"], "bob@example.com"),
        ([], ""),  # nobody is known yet, so nobody is filled in: least of all only himself
    ],
)
def test_a_second_reply_seconds_after_the_first_never_goes_to_himself_alone(
    app: BentoApp, before: list[str], to: str
) -> None:
    """Gmail's list names his new answer before Bento has read who it went to (a2963)."""
    read = [
        webserver.IngestMessage(
            subject="Plans",
            source_message_id=f"a{n}",
            source_thread_id="a1",
            eml=f"{headers}Date: Fri, 01 Jan 2027 06:0{n}:00 +0000\r\nSubject: Plans\r\n\r\nhi",
        )
        for n, headers in enumerate(before, 1)
    ]
    listed = webserver.IngestMessage(
        from_address="you@example.com",
        subject="Plans",
        source_message_id="a9",
        source_thread_id="a1",
        date="Fri, 01 Jan 2027 06:09:00 +0000",
    )
    app._store.upsert_messages("you@example.com", [*read, listed])
    body = json.dumps({"kind": "reply", "thread_id": "gmail:a1"}).encode()
    draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
    assert (draft["to"], draft["cc"], draft["recipients_unread"]) == (to, "", True)


def test_reply_all_past_his_own_answer_says_when_the_group_is_not_read(app: BentoApp) -> None:
    group = webserver.IngestMessage(
        from_address="ann@example.com",
        subject="Plans",
        source_message_id="a1",
        source_thread_id="a1",
        date="Fri, 01 Jan 2027 06:01:00 +0000",
    )
    own = webserver.IngestMessage(
        subject="Plans",
        source_message_id="a2",
        source_thread_id="a1",
        eml=f"{_TO_ANN}Date: Fri, 01 Jan 2027 06:02:00 +0000\r\nSubject: Plans\r\n\r\nhi",
    )
    app._store.upsert_messages("you@example.com", [group, own])
    body = json.dumps({"kind": "reply_all", "thread_id": "gmail:a1"}).encode()
    draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
    assert (draft["reply_to_message_id"], draft["recipients_unread"]) == ("a1", True)


def test_reply_all_says_when_bento_has_not_read_who_else_got_the_mail(app: BentoApp) -> None:
    message = webserver.IngestMessage(
        from_address="ann@example.com", subject="Plans", source_message_id="m1", source_thread_id="t1"
    )
    app._store.upsert_messages("you@example.com", [message])
    for kind, unread in (("reply", False), ("reply_all", True)):
        body = json.dumps({"kind": kind, "thread_id": "gmail:t1"}).encode()
        draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
        assert (draft["to"], draft["recipients_unread"]) == ("ann@example.com", unread)


def test_slack_thread_title_names_the_conversation_and_lists_participants(app: BentoApp) -> None:
    store = app._store
    store.upsert_messages(
        "T1",
        [
            webserver.IngestMessage(
                subject="Who owns the build?",
                source="slack",
                from_name="Quinn",
                from_address="quinn",
                source_message_id="1.0",
                source_thread_id="C1",
            ),
            webserver.IngestMessage(
                subject="I do",
                source="slack",
                from_name="Scott",
                from_address="self",
                source_message_id="2.0",
                source_thread_id="C1",
            ),
        ],
    )
    store._conn.execute("UPDATE messages SET chip = 'DM', thread_id = 'slack:C1'")
    detail = json.loads(app.handle("GET", "/api/threads/slack%3AC1", None, b"").body)
    assert detail["title"] == "DM with Quinn — Who owns the build?"
    assert detail["participants"] == ["Quinn", "me"]
    store._conn.execute("UPDATE messages SET chip = '#forum-hummingbird'")
    detail = json.loads(app.handle("GET", "/api/threads/slack%3AC1", None, b"").body)
    assert detail["title"] == "#forum-hummingbird — Who owns the build?"


# ---- GET /api/sync: the IndexedDB cache's change feed -----------------------------------------

_FLOOR = "1970-01-01T00:00:00+00:00"


def _inbox_thread(app: BentoApp, source_thread_id: str, subject: str = "Hi") -> str:
    """Ingest one Gmail thread for the fixture account and put it in the inbox via an inbox-truth
    sweep (ingest alone never sets membership). Returns the Bento thread id."""
    _ingest(
        app,
        [
            {
                "from_name": "Alice",
                "from_address": "a@example.com",
                "subject": subject,
                "body_text": "hello",
                "source_thread_id": source_thread_id,
            }
        ],
    )
    store = app._store
    mids = {
        str(r["message_id"])
        for r in store._conn.execute(
            "SELECT message_id FROM messages WHERE thread_id = ?", (f"gmail:{source_thread_id}",)
        )
    }
    store.set_inbox_truth("you@example.com", "gmail", mids, floor=_FLOOR)
    return f"gmail:{source_thread_id}"


def _sync(app: BentoApp, since: str | None = None) -> dict:
    target = "/api/sync" if since is None else f"/api/sync?since={since}"
    r = app.handle("GET", target, None, b"")
    assert r.status == 200
    return json.loads(r.body)


def test_sync_reset_seeds_the_cache_with_the_inbox(app: BentoApp) -> None:
    tid = _inbox_thread(app, "T1")
    data = _sync(app)  # no cursor -> cold cache
    assert data["reset"] is True
    assert data["cursor"]  # a non-empty high-water mark the cache will send back
    assert [t["thread_id"] for t in data["threads"]] == [tid]
    # details carry the full /api/threads/<id> shape so an offline open needs no round trip.
    assert [d["thread_id"] for d in data["details"]] == [tid]
    assert data["details"][0]["messages"][0]["body_text"] == "hello"
    assert data["tombstones"]["threads"] == []


def test_sync_delta_caches_only_the_newest_page(app: BentoApp) -> None:
    # The offline cache must not hold a whole long thread: the sync feed's cached detail carries just
    # the newest page, with the full count and an older cursor so "Load older" can page the rest live.
    app._store.update_settings({"thread_page_size": 10})
    _ingest(
        app,
        [
            {
                "from_name": "Alice",
                "from_address": "a@example.com",
                "subject": f"m{i}",
                "body_text": f"body {i}",
                "source_thread_id": "LONG",
            }
            for i in range(25)
        ],
    )
    store = app._store
    mids = {
        str(r["message_id"])
        for r in store._conn.execute("SELECT message_id FROM messages WHERE thread_id = ?", ("gmail:LONG",))
    }
    store.set_inbox_truth("you@example.com", "gmail", mids, floor=_FLOOR)
    detail = next(d for d in _sync(app)["details"] if d["thread_id"] == "gmail:LONG")
    assert detail["message_count"] == 25
    assert len(detail["messages"]) == 10  # only the newest page is cached
    assert detail["older_cursor"]  # with a cursor to page the rest live


def test_sync_cursor_progresses_and_only_returns_new_changes(app: BentoApp) -> None:
    _inbox_thread(app, "T1")
    first = _sync(app)
    cursor1 = first["cursor"]
    # Nothing changed since: the delta is empty and the cursor holds.
    quiet = _sync(app, cursor1)
    assert quiet["reset"] is False
    assert quiet["threads"] == []
    assert quiet["tombstones"]["threads"] == []
    assert quiet["cursor"] >= cursor1
    # A second thread arrives and enters the inbox: it alone comes back, and the cursor advances.
    tid2 = _inbox_thread(app, "T2", subject="Second")
    delta = _sync(app, cursor1)
    assert [t["thread_id"] for t in delta["threads"]] == [tid2]
    assert [d["thread_id"] for d in delta["details"]] == [tid2]
    assert delta["cursor"] > cursor1


def test_sync_archive_leaves_a_tombstone(app: BentoApp) -> None:
    tid = _inbox_thread(app, "T1")
    cursor = _sync(app)["cursor"]
    assert app._store.perform_action("archive", tid) is not None
    delta = _sync(app, cursor)
    assert delta["threads"] == []  # it left the inbox, so it is no longer an upsert
    assert delta["tombstones"]["threads"] == [tid]
    assert delta["cursor"] > cursor


def test_sync_trash_leaves_a_tombstone(app: BentoApp) -> None:
    tid = _inbox_thread(app, "T1")
    cursor = _sync(app)["cursor"]
    assert app._store.perform_action("trash", tid) is not None
    delta = _sync(app, cursor)
    assert delta["threads"] == []
    assert delta["tombstones"]["threads"] == [tid]


def test_get_and_post_sync_coexist_on_one_path(app: BentoApp) -> None:
    _inbox_thread(app, "T1")
    # GET is the change feed...
    get_body = _sync(app)
    assert set(get_body) >= {"cursor", "reset", "threads", "details", "tombstones"}
    # ...and POST on the same path is still the phone-Refresh trigger, untouched.
    post = app.handle("POST", "/api/sync", None, b"")
    assert post.status == 200
    assert set(json.loads(post.body)) >= {"connected", "synced", "last_sync"}


def test_sync_delta_rows_carry_view_membership(app: BentoApp) -> None:
    # The change feed's thread rows carry the fields the client needs to place a new conversation into
    # exactly the views it belongs to (#121 step 5): inbox membership, account, and the user labels it
    # carries. A plain received thread sits in no reserved folder, so folders is empty.
    tid = _inbox_thread(app, "T1")
    label = _create_label(app, "Work")
    store = app._store
    (mid,) = [
        str(r["message_id"]) for r in store._conn.execute("SELECT message_id FROM messages WHERE thread_id = ?", (tid,))
    ]
    store.set_message_labels(mid, [int(label["id"])], [])
    (row,) = _sync(app)["threads"]
    assert row["thread_id"] == tid
    assert row["in_inbox"] is True
    assert row["account"] == "you@example.com"
    assert row["label_ids"] == [int(label["id"])]
    assert row["label_paths"] == ["Work"]
    assert row["folders"] == []
    assert "snoozed_until" in row


def test_sync_delta_row_keeps_every_pre_membership_key(app: BentoApp) -> None:
    # #121 step 5 only ADDS the view-membership fields to a thread row; every key the row carried
    # before stays present and unchanged, so the existing list UI and offline cache are untouched.
    tid = _inbox_thread(app, "T1")
    (row,) = _sync(app)["threads"]
    pre_membership = {
        "thread_id": tid,
        "source": "gmail",
        "account": "you@example.com",
        "from_name": "Alice",
        "from_address": "a@example.com",
        "subject": "Hi",
        "snoozed_until": "",
        "unread": False,
        "starred": False,
        "participants": ["Alice"],
        "reactions": [],
        "request": "",
        "e2ee": False,
        "labels": [],
        "categories": [],
    }
    assert {k: row[k] for k in pre_membership} == pre_membership
    # The display-only keys are present too (values depend on ingest shaping, so assert presence only).
    for key in ("title", "chip", "date", "snippet", "message_count", "last_received", "timestamp", "avatar_url"):
        assert key in row, key


def _post(app: BentoApp, path: str, payload: dict) -> dict:
    r = app.handle("POST", path, None, json.dumps(payload).encode())
    assert r.status == 200, (path, r.status, r.body)
    return json.loads(r.body)


def _categories_by_thread(app: BentoApp) -> dict[str, list[str]]:
    """The inbox list as {thread_id: categories tokens} -- exactly what drives the UI's category tabs."""
    data = json.loads(app.handle("GET", "/api/threads?folder=inbox", None, b"").body)
    return {t["thread_id"]: t["categories"] for t in data["threads"]}


def test_category_truth_surfaces_tabs_and_follows_moves(app: BentoApp) -> None:
    # A window must be set, or the truth floors are None and the sweeps no-op (as in production).
    app._store.update_settings({"sync_window_days": 3650})
    # A promotional mail and an ordinary (Primary) mail, both freshly ingested into the inbox.
    _ingest(
        app,
        [
            {
                "from_address": "shop@store.example",
                "subject": "50% off",
                "source_thread_id": "TPROMO",
                "source_message_id": "mpromo",
            },
            {
                "from_address": "bob@example.com",
                "subject": "lunch?",
                "source_thread_id": "TPRIM",
                "source_message_id": "mprim",
            },
        ],
    )
    # Inbox membership is owned by the inbox-truth sweep; category-truth only links inbox mail.
    _post(app, "/api/inbox-truth", {"account": "you@example.com", "ids": ["mpromo", "mprim"], "complete": True})

    # Before any category truth, neither thread carries a category: everything is Primary, no tabs.
    assert _categories_by_thread(app) == {"gmail:TPROMO": [], "gmail:TPRIM": []}

    # The full inbox read's Promotions membership: the promo mail is in Promotions, nothing else is.
    _post(
        app,
        "/api/category-truth",
        {"account": "you@example.com", "category": "promotions", "ids": ["mpromo"], "complete": True},
    )
    cats = _categories_by_thread(app)
    # The promo thread now surfaces under the Promotions tab; the Primary thread does not.
    assert cats["gmail:TPROMO"] == ["promotions"]
    assert cats["gmail:TPRIM"] == []

    # Gmail moves the mail from Promotions to Social: the next complete read reports it under Social
    # and absent from Promotions. Each category's truth is authoritative, so the move follows.
    _post(
        app,
        "/api/category-truth",
        {"account": "you@example.com", "category": "promotions", "ids": [], "complete": True},
    )
    _post(
        app,
        "/api/category-truth",
        {"account": "you@example.com", "category": "social", "ids": ["mpromo"], "complete": True},
    )
    cats = _categories_by_thread(app)
    assert cats["gmail:TPROMO"] == ["social"]
    assert cats["gmail:TPRIM"] == []


def test_category_truth_empty_complete_clears_a_category(app: BentoApp) -> None:
    app._store.update_settings({"sync_window_days": 3650})
    _ingest(
        app,
        [
            {
                "from_address": "shop@store.example",
                "subject": "deal",
                "source_thread_id": "TP",
                "source_message_id": "mp",
            }
        ],
    )
    _post(app, "/api/inbox-truth", {"account": "you@example.com", "ids": ["mp"], "complete": True})
    _post(
        app,
        "/api/category-truth",
        {"account": "you@example.com", "category": "promotions", "ids": ["mp"], "complete": True},
    )
    assert _categories_by_thread(app)["gmail:TP"] == ["promotions"]
    # A complete read that saw no promotional mail clears the tab (empty-but-complete is legitimate).
    out = _post(
        app,
        "/api/category-truth",
        {"account": "you@example.com", "category": "promotions", "ids": [], "complete": True},
    )
    assert out["applied"] is True
    assert _categories_by_thread(app)["gmail:TP"] == []


def test_category_truth_rejects_incomplete(app: BentoApp) -> None:
    app._store.update_settings({"sync_window_days": 3650})
    _ingest(
        app,
        [
            {
                "from_address": "shop@store.example",
                "subject": "deal",
                "source_thread_id": "TP",
                "source_message_id": "mp",
            }
        ],
    )
    _post(app, "/api/inbox-truth", {"account": "you@example.com", "ids": ["mp"], "complete": True})
    # An incomplete sweep is never half-applied -- it could wrongly strip the tab.
    out = _post(
        app,
        "/api/category-truth",
        {"account": "you@example.com", "category": "promotions", "ids": ["mp"], "complete": False},
    )
    assert out["applied"] is False
    assert _categories_by_thread(app)["gmail:TP"] == []


def test_primary_is_swept_like_any_other_category(app: BentoApp) -> None:
    # Primary is no longer the "no other category" remainder: Gmail marks a message with its personal
    # label alongside others and lists it under every matching tab, so a complete primary read is
    # accepted and stored, and a thread marked both Primary and Updates surfaces on both tabs (a2800).
    app._store.update_settings({"sync_window_days": 3650})
    _ingest(
        app,
        [
            {
                "from_address": "alerts@linode.example",
                "subject": "Linode alert",
                "source_thread_id": "TLIN",
                "source_message_id": "mlin",
                "unread": True,
            }
        ],
    )
    _post(app, "/api/inbox-truth", {"account": "you@example.com", "ids": ["mlin"], "complete": True})
    # Gmail marks this one message Primary AND Updates (a receipt-style alert in Primary).
    pri = _post(
        app,
        "/api/category-truth",
        {"account": "you@example.com", "category": "primary", "ids": ["mlin"], "complete": True},
    )
    upd = _post(
        app,
        "/api/category-truth",
        {"account": "you@example.com", "category": "updates", "ids": ["mlin"], "complete": True},
    )
    assert pri["applied"] is True
    assert upd["applied"] is True
    # The thread surfaces under both tabs...
    assert sorted(_categories_by_thread(app)["gmail:TLIN"]) == ["primary", "updates"]
    # ...and, carrying the explicit Primary marker, it still counts in Primary despite the Updates tab.
    assert app._store.count_primary_unread("you@example.com") == 1


def test_primary_excludes_tab_categories_but_not_purchases(app: BentoApp) -> None:
    # The Primary badge counts: uncategorised mail and purchase mail (Purchases is no Gmail tab, so it
    # does not pull a thread off Primary), but NOT a thread whose only category is a real tab (a2800).
    app._store.update_settings({"sync_window_days": 3650})
    _ingest(
        app,
        [
            {
                "from_address": "a@x.example",
                "subject": "plain",
                "source_thread_id": "TU",
                "source_message_id": "mu",
                "unread": True,
            },
            {
                "from_address": "shop@x.example",
                "subject": "sale",
                "source_thread_id": "TP",
                "source_message_id": "mp",
                "unread": True,
            },
            {
                "from_address": "store@x.example",
                "subject": "receipt",
                "source_thread_id": "TR",
                "source_message_id": "mr",
                "unread": True,
            },
        ],
    )
    _post(app, "/api/inbox-truth", {"account": "you@example.com", "ids": ["mu", "mp", "mr"], "complete": True})
    _post(
        app,
        "/api/category-truth",
        {"account": "you@example.com", "category": "updates", "ids": ["mp"], "complete": True},
    )
    _post(
        app,
        "/api/category-truth",
        {"account": "you@example.com", "category": "purchases", "ids": ["mr"], "complete": True},
    )
    cats = _categories_by_thread(app)
    assert cats["gmail:TU"] == []  # uncategorised -> Primary
    assert cats["gmail:TP"] == ["updates"]  # a real tab -> off Primary
    assert cats["gmail:TR"] == ["purchases"]  # purchases has no tab
    # Primary counts the uncategorised and the purchase thread, but not the Updates-only one.
    assert app._store.count_primary_unread("you@example.com") == 2


# ---- Messages inbox-truth: a deleted conversation drops out, a virtualised one never does ----------


def _ingest_message(app: BentoApp, source_message_id: str, ts: int) -> None:
    body = json.dumps(
        {
            "account": "messages",
            "source": "messages",
            "messages": [
                {
                    "source_message_id": source_message_id,
                    "source_thread_id": f"c_{source_message_id}",
                    "subject": "hi",
                    "ts": ts,
                }
            ],
        }
    ).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200


def _messages_in_inbox(app: BentoApp) -> dict[str, int]:
    rows = app._store._conn.execute(
        "SELECT message_id, in_inbox FROM messages WHERE account = 'messages' AND source = 'messages'"
    )
    return {str(r["message_id"]): int(r["in_inbox"]) for r in rows}


def test_messages_inbox_truth_floor_removes_the_deleted_but_spares_the_virtualised(app: BentoApp) -> None:
    _approve_account(app, "messages", "messages")
    app._store.update_settings({"sync_window_days": 0})  # no account window -> the floor is the drawn-list floor alone
    # Three conversations, oldest to newest: an old one scrolled off the drawn list, one still on screen,
    # and one Scott will delete in Messages. ts are seconds-since-epoch, as the extension sends.
    _ingest_message(app, "mold", 1_000_000_000)
    _ingest_message(app, "mnew", 2_000_000_000)
    _ingest_message(app, "mdel", 2_100_000_000)
    # Seed all three into the inbox (ingest never sets membership; a prior add-only pass would have).
    app._store.set_inbox_truth("messages", "messages", {"mold", "mnew", "mdel"}, floor=_FLOOR, remove=False)
    assert _messages_in_inbox(app) == {"messages:mold": 1, "messages:mnew": 1, "messages:mdel": 1}

    # Next scrape AFTER Scott deletes "mdel" in Messages: the drawn top shows only "mnew" (mold is
    # virtualised off-screen, mdel is gone). The floor sits above mold and below mnew/mdel.
    out = _post(
        app,
        "/api/inbox-truth",
        {
            "account": "messages",
            "source": "messages",
            "ids": ["mnew"],
            "complete": True,
            "removals": True,
            "floor": 1_500_000_000,
        },
    )
    assert out["applied"] is True
    inbox = _messages_in_inbox(app)
    assert inbox["messages:mdel"] == 0  # deleted in Messages, newer than the floor, absent -> swept out
    assert inbox["messages:mnew"] == 1  # still on the drawn list -> kept
    assert inbox["messages:mold"] == 1  # below the floor -> virtualised, never touched


def test_messages_inbox_truth_without_a_floor_degrades_to_add_only(app: BentoApp) -> None:
    # A removal pass that carries no usable floor (the list could not be trusted: pinned, scrolled, or no
    # parseable time) must NOT remove anything -- it falls back to an add-only pass, never emptying the
    # inbox off a list Bento cannot read top-down.
    _approve_account(app, "messages", "messages")
    app._store.update_settings({"sync_window_days": 0})
    _ingest_message(app, "mkeep", 2_000_000_000)
    _ingest_message(app, "mgone", 2_100_000_000)
    app._store.set_inbox_truth("messages", "messages", {"mkeep", "mgone"}, floor=_FLOOR, remove=False)

    out = _post(
        app,
        "/api/inbox-truth",
        {"account": "messages", "source": "messages", "ids": ["mkeep"], "complete": True, "removals": True},
    )
    assert out["applied"] is True
    inbox = _messages_in_inbox(app)
    assert inbox["messages:mgone"] == 1  # no floor -> add-only -> nothing is swept out
    assert inbox["messages:mkeep"] == 1


def test_raising_the_slack_lookback_drops_nothing_from_the_inbox(app: BentoApp) -> None:
    _approve_account(app, "slack", "T0TEAM01")
    account = app._store.get_account("T0TEAM01")
    now = datetime.now(UTC).timestamp()
    old, recent, deleted = "1.0001", "2.0001", "3.0001"
    sent = {old: now - 40 * 86400, recent: now - 86400, deleted: now - 2 * 86400}
    _post(
        app,
        "/api/ingest",
        {
            "account": "T0TEAM01",
            "source": "slack",
            "messages": [
                {"source_message_id": i, "source_thread_id": f"D0{i}", "subject": "hi", "ts": int(ts)}
                for i, ts in sent.items()
            ],
        },
    )

    def search(days: int, found: list[str]) -> set[str]:
        """One complete history search ``days`` back, as the extension posts it; returns the inbox after it."""
        truth = {"account": "T0TEAM01", "source": "slack", "ids": found, "complete": True, "removals": True}
        _post(app, "/api/inbox-truth", {**truth, "floor": now - days * 86400})
        rows = app._store._conn.execute("SELECT message_id FROM messages WHERE source = 'slack' AND in_inbox = 1")
        return {str(r["message_id"]).removeprefix("slack:") for r in rows}

    app._store.update_account(account.id, lookback_days=60)
    assert search(60, [old, recent, deleted]) == {old, recent, deleted}
    # Lowered, then raised while a two-week search was still running: that search never looked for the old one.
    app._store.update_account(account.id, lookback_days=14)
    assert search(14, [recent, deleted]) == {old, recent, deleted}
    for raised in (90, 0):  # 0 = all mail
        app._store.update_account(account.id, lookback_days=raised)
        assert search(14, [recent, deleted]) == {old, recent, deleted}
    # A message gone from inside the stretch that WAS searched still leaves, and a full search keeps the rest.
    assert search(5000, [old, recent]) == {old, recent}


def _in_inbox(app: BentoApp, source: str) -> set[str]:
    rows = app._store._conn.execute("SELECT message_id FROM messages WHERE source = ? AND in_inbox = 1", (source,))
    return {str(r["message_id"]).removeprefix(f"{source}:") for r in rows}


@pytest.mark.parametrize(
    ("source", "account", "full"),
    [("gmail", "me@example.com", False), ("gmail", "me@example.com", True), ("messages", "messages", False)],
)
def test_new_mail_reaches_the_inbox_with_an_all_mail_lookback(
    app: BentoApp, source: str, account: str, full: bool
) -> None:
    _approve_account(app, source, account)
    app._store.update_settings({"sync_window_days": 0})
    app._store.update_account(app._store.get_account(account).id, lookback_days=None)
    rows = [{"source_message_id": i, "source_thread_id": f"t{i}", "subject": "hi", "ts": 1_700_000_000} for i in "ab"]
    _post(app, "/api/ingest", {"account": account, "source": source, "messages": rows})
    _post(
        app,
        "/api/inbox-truth",
        {"account": account, "source": source, "ids": ["a", "b"], "complete": full, "removals": full},
    )
    assert _in_inbox(app, source) == {"a", "b"}
    if full:  # and what has left Gmail's inbox still leaves Bento's
        _post(app, "/api/inbox-truth", {"account": account, "source": source, "ids": ["a"], "complete": True})
        assert _in_inbox(app, source) == {"a"}


@pytest.mark.parametrize("lookback", [180, 0])
def test_a_gmail_read_never_takes_out_mail_older_than_it_looked(app: BentoApp, lookback: int) -> None:
    # The extension reads Gmail back to the global window, even for an account whose own lookback is longer.
    _approve_account(app, "gmail", "me@example.com")
    account = app._store.get_account("me@example.com")
    now = int(datetime.now(UTC).timestamp())
    ages = {"old": 120, "gone": 5, "new": 1}
    rows = [
        {"source_message_id": i, "source_thread_id": f"t{i}", "subject": "hi", "ts": now - days * 86400}
        for i, days in ages.items()
    ]
    _post(app, "/api/ingest", {"account": "me@example.com", "source": "gmail", "messages": rows})
    app._store.set_inbox_truth("me@example.com", "gmail", {"old", "gone"}, floor=_FLOOR, remove=False)
    app._store.update_settings({"sync_window_days": 90})
    app._store.update_account(account.id, lookback_days=lookback)
    _post(app, "/api/inbox-truth", {"account": "me@example.com", "source": "gmail", "ids": ["new"], "complete": True})
    assert _in_inbox(app, "gmail") == {"old", "new"}


@pytest.mark.parametrize(("route", "extra"), [("category", {"category": "promotions"}), ("drafts", {})])
def test_gmail_tabs_and_drafts_follow_gmail_with_an_all_mail_lookback(
    app: BentoApp, route: str, extra: dict[str, str]
) -> None:
    thread = _inbox_thread(app, "t1")
    rows = app._store._conn.execute("SELECT message_id, account FROM messages WHERE thread_id = ?", (thread,))
    message = rows.fetchone()
    app._store.update_settings({"sync_window_days": 0})
    app._store.update_account(app._store.get_account(message["account"]).id, lookback_days=None)
    truth = {"account": message["account"], "ids": [message["message_id"].removeprefix("gmail:")], "complete": True}
    assert _post(app, f"/api/{route}-truth", {**truth, **extra})["added"] == 1


def test_accounts_report_the_lookback_that_applies(app: BentoApp) -> None:
    _approve_account(app, "slack", "T0TEAM01")
    account = app._store.get_account("T0TEAM01")

    def effective() -> object:
        listed = json.loads(app.handle("GET", "/api/accounts", None, b"").body)["accounts"]
        return next(a["lookback_days_effective"] for a in listed if a["address"] == "T0TEAM01")

    app._store.update_settings({"sync_window_days": 45})
    app._store.update_account(account.id, lookback_days=None)
    assert effective() == 45  # inherited
    for days in (120, 0):
        app._store.update_account(account.id, lookback_days=days)
        assert effective() == days


def test_messages_inbox_truth_with_pins_sweeps_the_deleted_but_never_the_pin(app: BentoApp) -> None:
    # The a2785 fix: with a pinned conversation on top the removal pass now FIRES (floored by the unpinned
    # rows), so a deleted conversation is swept -- but the pin itself, always drawn and so always in the
    # posted ids, is never removed even though it sits ABOVE the floor.
    _approve_account(app, "messages", "messages")
    app._store.update_settings({"sync_window_days": 0})
    _ingest_message(app, "mkeep", 2_000_000_000)  # an ordinary unpinned conversation (sets the floor region)
    _ingest_message(app, "mpin", 2_050_000_000)  # pinned to the top, above the floor
    _ingest_message(app, "mdel", 2_100_000_000)  # newest, deleted in Messages
    app._store.set_inbox_truth("messages", "messages", {"mkeep", "mpin", "mdel"}, floor=_FLOOR, remove=False)

    # The drawn top still shows the pin and the ordinary row (mdel is gone); the floor sits above mkeep and
    # below the pin and mdel. The extension posts the pin in ids because a pin is always drawn.
    out = _post(
        app,
        "/api/inbox-truth",
        {
            "account": "messages",
            "source": "messages",
            "ids": ["mkeep", "mpin"],
            "complete": True,
            "removals": True,
            "floor": 2_010_000_000,
        },
    )
    assert out["applied"] is True
    inbox = _messages_in_inbox(app)
    assert inbox["messages:mdel"] == 0  # deleted, newer than the floor, absent -> swept out
    assert inbox["messages:mpin"] == 1  # pinned above the floor but always seen -> never removed
    assert inbox["messages:mkeep"] == 1  # below the floor -> untouched


# ---- gzip / cache pure helpers --------------------------------------------------------------


def test_accepts_gzip() -> None:
    from bento.webserver._helpers import _accepts_gzip

    assert _accepts_gzip("gzip") is True
    assert _accepts_gzip("gzip, deflate") is True
    assert _accepts_gzip("*") is True
    assert _accepts_gzip("") is False
    assert _accepts_gzip(None) is False
    assert _accepts_gzip("identity") is False
    assert _accepts_gzip("gzip;q=0") is False
    assert _accepts_gzip("deflate") is False


def test_is_compressible() -> None:
    from bento.webserver._helpers import _is_compressible

    assert _is_compressible("application/json", 2000) is True
    assert _is_compressible("text/html; charset=utf-8", 2000) is True
    assert _is_compressible("image/png", 2000) is False
    assert _is_compressible("application/json", 10) is False  # below the threshold


def test_merge_vary() -> None:
    from bento.webserver._helpers import _merge_vary

    assert _merge_vary("", "Accept-Encoding") == "Accept-Encoding"
    assert _merge_vary(None, "Accept-Encoding") == "Accept-Encoding"
    assert _merge_vary("Origin", "Accept-Encoding") == "Origin, Accept-Encoding"
    assert _merge_vary("Accept-Encoding", "Accept-Encoding") == "Accept-Encoding"
    assert _merge_vary("accept-encoding", "Accept-Encoding") == "accept-encoding"  # case-insensitive, no dup


# ---- Messages archive/read mirror: dry-run report, enable-backfill, validation (a2789) ----


def test_actions_report_messages_dry_run_probe_keeps_queued_and_logs(app: BentoApp) -> None:
    # A dry-run probe is not an outcome: the extension found the control it WOULD click but did not
    # click, so the action stays queued (re-probes next cycle, clicks for real once dry_run is off) and
    # the content-free probe is logged for Settings. It must never count as a refusal.
    _approve_account(app, "messages", "messages")
    app._store.update_settings({"messages_mirror": {"enabled": True, "dry_run": True}})
    _ingest_message(app, "m1", 2_000_000_000)
    assert app._store.perform_action("archive", "messages:c_m1") is not None
    [handed] = app._store.pending_actions("messages")
    body = json.dumps(
        {
            "results": [
                {
                    "id": handed["id"],
                    "ok": False,
                    "dry_run": True,
                    "probe": {
                        "found": True,
                        "allowed": True,
                        "verb": "archive",
                        "role": "menuitem",
                        "label_hash": "h1",
                    },
                }
            ]
        }
    )
    assert app.handle("POST", "/api/actions/report", None, body.encode()).status == 200
    [(state,)] = app._store._conn.execute("SELECT state FROM actions WHERE id = ?", (handed["id"],)).fetchall()
    assert state == "queued"  # not completed, not rolled back
    assert app._store.failed_actions_since("2000-01-01") == []
    recent = json.loads(app.handle("GET", "/api/messages-mirror/recent?account=messages", None, b"").body)
    assert recent["recent"][0]["probe"]["verb"] == "archive"


def test_settings_enabling_messages_mirror_backfills_local_actions(app: BentoApp) -> None:
    # Archive a text while the mirror is off (Bento-local, nothing queued), then turn the mirror on:
    # the local action is re-queued so it mirrors once.
    app._store.update_settings({"messages_mirror": {"enabled": False, "dry_run": True}})
    _approve_account(app, "messages", "messages")
    _ingest_message(app, "m1", 2_000_000_000)
    assert app._store.perform_action("archive", "messages:c_m1")["state"] == "local"
    assert app._store.pending_actions("messages") == []

    r = app.handle(
        "POST", "/api/settings", None, json.dumps({"messages_mirror": {"enabled": True, "dry_run": True}}).encode()
    )
    assert r.status == 200
    assert [a["action"] for a in app._store.pending_actions("messages")] == ["archive"]


def test_settings_rejects_a_malformed_messages_mirror(app: BentoApp) -> None:
    assert app.handle("POST", "/api/settings", None, json.dumps({"messages_mirror": "on"}).encode()).status == 400
    bad = json.dumps({"messages_mirror": {"enabled": "yes"}}).encode()
    assert app.handle("POST", "/api/settings", None, bad).status == 400


def test_messages_mirror_recent_requires_an_account(app: BentoApp) -> None:
    assert app.handle("GET", "/api/messages-mirror/recent", None, b"").status == 400


def test_open_in_google_messages_is_handed_out_once_and_never_kept_for_later(app: BentoApp) -> None:
    def post(thread_id: str) -> webserver.Response:
        return app.handle("POST", "/api/messages/open", None, json.dumps({"thread_id": thread_id}).encode())

    assert post("gmail:1").status == 400
    assert json.loads(post("messages:c1").body) == {"opening": False}  # no extension is listening
    app._sync.status = lambda: SyncResult(connected=True, synced=False, last_sync=None)
    app._sync.wait_for_request = lambda: True
    app._drain_on_connect = False

    def wait() -> str:
        return str(json.loads(app.handle("GET", "/api/sync/wait", None, b"").body)["open_messages"])

    assert wait() == ""
    assert json.loads(post("messages:c1").body) == {"opening": True}
    assert (wait(), wait()) == ("c1", "")


# ---- LinkedIn: a two-way source through the HTTP layer (a2820) ----------------------------------
def _li_rows(app: BentoApp) -> None:
    app._store.upsert_messages(
        "linkedin",
        [
            webserver.IngestMessage(
                source="linkedin",
                source_message_id="M2-abc_m1",
                source_thread_id="2-abc",
                from_name="Ned Porter",
                to="Ned Porter",
                chip="DM",
                subject="hi",
                snippet="hi",
                ts=1_700_000_000.0,
            )
        ],
    )


def test_linkedin_react_endpoint_queues_through_the_generic_path(app: BentoApp) -> None:
    # LinkedIn reacts through the SAME /api/messenger/react endpoint and queue as Messenger/Slack (a2820).
    _li_rows(app)
    bad = json.dumps({"thread_id": "linkedin:2-abc", "source_message_id": "M2-abc_m1", "emoji": "🤯"})
    assert app.handle("POST", "/api/messenger/react", None, bad.encode()).status == 400
    good = json.dumps({"thread_id": "linkedin:2-abc", "source_message_id": "M2-abc_m1", "emoji": "👍"})
    assert app.handle("POST", "/api/messenger/react", None, good.encode()).status == 200
    [pending] = app._store.pending_actions("linkedin")
    assert pending["action"] == "react" and pending["source"] == "linkedin"
    assert pending["emoji"] == "👍" and pending["source_message_id"] == "M2-abc_m1"


def test_linkedin_recipients_endpoint_uses_the_source_query(app: BentoApp) -> None:
    app._store.upsert_messages(
        "linkedin",
        [
            webserver.IngestMessage(
                source="linkedin",
                source_message_id="L2-aaa_h1",
                source_thread_id="2-aaa",
                from_name="Ned Porter",
                to="Ned Porter",
                chip="DM",
                subject="hi",
                snippet="hi",
                ts=1_700_000_000.0,
            )
        ],
    )
    data = json.loads(app.handle("GET", "/api/messenger/recipients?source=linkedin", None, b"").body)
    by_name = {r["name"]: r for r in data["recipients"]}
    assert by_name["Ned Porter"]["thread_id"] == "linkedin:2-aaa"
    # The default (no source) is still Messenger, and never returns the LinkedIn rows.
    default = json.loads(app.handle("GET", "/api/messenger/recipients", None, b"").body)
    assert "Ned Porter" not in {r["name"] for r in default["recipients"]}


def test_linkedin_reply_draft_is_not_stored_as_gmail(app: BentoApp) -> None:
    body = json.dumps({"kind": "reply", "thread_id": "linkedin:2-abc"}).encode()
    draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
    assert draft["source"] == "linkedin"


def test_linkedin_reply_send_carries_the_thread_to_the_extension(app: BentoApp) -> None:
    body = json.dumps({"kind": "reply", "thread_id": "linkedin:2-abc"}).encode()
    draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
    patch = json.dumps({"account": "linkedin", "body": "on it"}).encode()
    app.handle("PATCH", f"/api/drafts/{draft['id']}", None, patch)
    armed = json.loads(app.handle("POST", f"/api/drafts/{draft['id']}/arm", None, b"").body)
    app.handle("POST", f"/api/drafts/{draft['id']}/send", None, json.dumps({"token": armed["token"]}).encode())
    [pending] = app._store.pending_sends("linkedin")
    assert pending["source"] == "linkedin" and pending["thread_id"] == "linkedin:2-abc"


def test_linkedin_send_with_no_thread_is_refused_over_http(app: BentoApp) -> None:
    # A LinkedIn compose that never resolved to an existing conversation is refused on the single send path,
    # even though it was armed -- so nothing bypasses the web's own "pick an existing conversation" guard.
    body = json.dumps({"kind": "compose"}).encode()
    draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
    patch = {"account": "linkedin", "source": "linkedin", "thread_id": "", "to": "Ned", "body": "hi"}
    app.handle("PATCH", f"/api/drafts/{draft['id']}", None, json.dumps(patch).encode())
    armed = json.loads(app.handle("POST", f"/api/drafts/{draft['id']}/arm", None, b"").body)
    resp = app.handle("POST", f"/api/drafts/{draft['id']}/send", None, json.dumps({"token": armed["token"]}).encode())
    assert resp.status == 403
    assert app._store.pending_sends("linkedin") == []


def test_send_to_a_forged_picker_thread_is_refused_over_http(app: BentoApp) -> None:
    # A well-formed but forged/stale thread id names no conversation Bento holds, so the single send path
    # refuses it even once armed -- a picker source can only send into a conversation it already knows (S3b).
    body = json.dumps({"kind": "compose"}).encode()
    draft = json.loads(app.handle("POST", "/api/drafts", None, body).body)
    patch = {"account": "linkedin", "source": "linkedin", "thread_id": "linkedin:FORGED", "body": "hi"}
    app.handle("PATCH", f"/api/drafts/{draft['id']}", None, json.dumps(patch).encode())
    armed = json.loads(app.handle("POST", f"/api/drafts/{draft['id']}/arm", None, b"").body)
    resp = app.handle("POST", f"/api/drafts/{draft['id']}/send", None, json.dumps({"token": armed["token"]}).encode())
    assert resp.status == 403
    assert app._store.pending_sends("linkedin") == []


def test_linkedin_delete_is_refused_without_confirm_over_http(app: BentoApp) -> None:
    _li_rows(app)
    plain = json.dumps({"action": "delete", "thread_ids": ["linkedin:2-abc"]})
    assert json.loads(app.handle("POST", "/api/actions", None, plain.encode()).body)["applied"] == 0
    armed = json.dumps({"action": "delete", "thread_ids": ["linkedin:2-abc"], "confirm_live": True})
    assert json.loads(app.handle("POST", "/api/actions", None, armed.encode()).body)["applied"] == 1


def test_slack_light_read_adds_to_the_inbox_and_leaves_an_archived_chat_archived(app: BentoApp) -> None:
    # The five-minute Slack read (a2805) lists only the newest page of each search. It puts what it lists in the
    # inbox and takes nothing out, and a conversation Scott archived returns only for a message newer than that.
    _approve_account(app, "slack", "workspace")
    now = datetime.now(UTC).timestamp()

    def ingest(conversation: str, message: str, at: float) -> None:
        row = {"source_message_id": message, "source_thread_id": conversation, "subject": "hi", "ts": at}
        _post(app, "/api/ingest", {"account": "workspace", "source": "slack", "messages": [row]})

    def light(*ids: str) -> dict:
        truth = {"account": "workspace", "source": "slack", "ids": list(ids), "complete": False, "removals": False}
        return _post(app, "/api/inbox-truth", truth | {"floor": now - 14 * 86400})

    def inbox() -> set[str]:
        body = app.handle("GET", "/api/threads?account=workspace&folder=inbox", None, b"").body
        return {t["thread_id"] for t in json.loads(body)["threads"]}

    ingest("D0OLDER", "1.0001", now - 7200)
    ingest("D0NEWER", "2.0001", now - 3600)
    assert inbox() == set()  # storing a message is not enough to show it
    assert light("1.0001", "2.0001")["added"] == 2
    assert light("2.0001") == {"applied": True, "added": 0, "removed": 0}
    assert inbox() == {"slack:D0OLDER", "slack:D0NEWER"}  # the one it didn't list stays

    app._store.perform_action("archive", "slack:D0NEWER")
    light("1.0001", "2.0001")
    assert inbox() == {"slack:D0OLDER"}
    ingest("D0NEWER", "3.0001", now + 60)
    light("3.0001", "2.0001")
    assert inbox() == {"slack:D0OLDER", "slack:D0NEWER"}


def test_a_slack_message_still_being_sent_is_not_stored(app: BentoApp) -> None:
    # Slack's page draws a message on its way out under a made-up id, then again under its real one: storing
    # both filed a note to himself twice, the second unread in the inbox (a2805). Only that row is refused.
    _approve_account(app, "slack", "workspace")
    now = datetime.now(UTC).timestamp()
    rows = [
        {"source_message_id": given, "source_thread_id": "D0SELF", "from_address": "self", "to": "me", "ts": now}
        for given in (f"{int(now)}.939919", f"{int(now)}.x00002")
    ]
    batch = {"account": "workspace", "source": "slack", "messages": rows}
    assert _post(app, "/api/ingest", batch)["stored"] == 1
    stored = app._store._conn.execute("SELECT message_id FROM messages WHERE source = 'slack'").fetchall()
    assert [str(row["message_id"]) for row in stored] == [f"slack:{int(now)}.939919"]
    # Other sources' ids have their own shapes.
    assert _post(app, "/api/ingest", batch | {"source": "messages", "messages": [rows[1]]})["stored"] == 1


def test_only_the_long_poll_refusal_of_an_old_extension_is_held(app: BentoApp, monkeypatch: pytest.MonkeyPatch) -> None:
    # Held posts took all six of Chrome's connections, so the version check that would have updated the
    # extension waited behind them and Bento collected nothing for eight minutes. The server serves its
    # own version (the fixture's 9.9.9), so a ?v=0.7.0 copy is outdated and refused.
    held: list[float] = []
    monkeypatch.setattr("bento.webserver._dispatch.time.sleep", held.append)
    for path in ("/api/ingest", "/api/diag", "/api/inbox-truth"):
        assert app.handle("POST", path + "?v=0.7.0", None, b"{}").status == 426
    assert held == []
    assert app.handle("GET", "/api/sync/wait?v=0.7.0", None, b"").status == 426
    assert held == [webserver.STALE_HOLD_SECONDS]


def test_extension_at_a_different_version_is_refused_either_direction(tmp_path: Path) -> None:
    # Equality gate (a2856): any extension whose version is not exactly the server's own is refused and
    # self-reloads -- older OR newer -- so a deploy forces the reload even when it LOWERS the number
    # (the live case: a 0.7.3 copy against a 0.4.x server). An exact match is let through.
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("x", encoding="utf-8")
    (web / "app.js").write_text("x", encoding="utf-8")
    ext = tmp_path / "ext"
    ext.mkdir()
    (ext / "manifest.json").write_text("{}", encoding="utf-8")
    app = BentoApp(Store(":memory:"), web_dir=web, extension_dir=ext, version="0.4.0")
    assert app.handle("POST", "/api/diag?v=0.3.0", None, b"{}").status == 426  # older
    assert app.handle("POST", "/api/diag?v=0.7.3", None, b"{}").status == 426  # newer -- the live copy
    assert app.handle("POST", "/api/diag?v=0.4.0", None, b"{}").status != 426  # exact -> allowed


def test_a_request_without_a_version_is_not_refused(tmp_path: Path) -> None:
    # The equality gate (a2856) blocks only a REPORTED version that differs from the server's. A call that
    # omits ?v= has nothing to compare, so it is let through -- not treated as outdated. This is what keeps
    # the server's own un-stamped traffic (and any non-extension client) from 426-ing itself.
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("x", encoding="utf-8")
    (web / "app.js").write_text("x", encoding="utf-8")
    ext = tmp_path / "ext"
    ext.mkdir()
    (ext / "manifest.json").write_text("{}", encoding="utf-8")
    app = BentoApp(Store(":memory:"), web_dir=web, extension_dir=ext, version="0.4.0")
    assert app.handle("POST", "/api/diag", None, b"{}").status != 426  # no ?v= at all
    assert app.handle("POST", "/api/diag?v=", None, b"{}").status != 426  # empty ?v=


def test_linkedin_conversation_archived_on_linkedin_leaves_the_inbox(app: BentoApp) -> None:
    row = {
        "source": "linkedin", "source_message_id": "Lc1_h", "source_thread_id": "c1", "from_name": "Milo Sandberg",
        "to": "me", "chip": "DM", "subject": "hi", "snippet": "hi", "body_text": "hi", "ts": time.time(),
    }  # fmt: skip
    app._store.upsert_account("linkedin", "linkedin")
    app._store.update_account(app._store.get_account("linkedin").id, status="approved", enabled=True)
    app.handle("POST", "/api/ingest", None, json.dumps({"account": "linkedin", "messages": [row]}).encode())

    def told(ids: list[str], places: object) -> list[str]:
        body = {"account": "linkedin", "source": "linkedin", "ids": ids, "places": places, "removals": False}
        assert json.loads(app.handle("POST", "/api/inbox-truth", None, json.dumps(body).encode()).body)["applied"]
        listed = json.loads(app.handle("GET", "/api/threads?account=linkedin", None, b"").body)["threads"]
        return [t["thread_id"] for t in listed]

    assert told(["Lc1_h"], {"c1": "inbox"}) == ["linkedin:c1"]
    assert told([], {"c1": "away"}) == []
    assert told([], ["not a map"]) == []
    assert told([], {"c1": "inbox"}) == ["linkedin:c1"]


# ---- account URL (spec 003 S4a) --------------------------------------------


def _gmail_account(app: BentoApp) -> dict:
    data = json.loads(app.handle("GET", "/api/accounts", None, b"").body)
    return next(a for a in data["accounts"] if a["address"] == "you@example.com")


def test_account_json_carries_driver_url_and_pattern(app: BentoApp) -> None:
    acct = _gmail_account(app)
    assert acct["driver"] == "gmail"
    assert acct["url"] == ""  # gmail learns its URL from a tab, not at creation
    assert acct["url_pattern"].startswith("^https://mail")
    assert acct["url_example"] == "https://mail.google.com/mail/u/0/"


def test_patch_account_url_refuses_a_non_matching_url_with_the_pattern(app: BentoApp) -> None:
    acct_id = _gmail_account(app)["id"]
    body = json.dumps({"url": "https://evil.example.com/"}).encode()
    r = app.handle("PATCH", f"/api/accounts/{acct_id}", None, body)
    assert r.status == 400
    assert json.loads(r.body)["url_pattern"].startswith("^https://mail")
    # The refused value is not stored.
    assert _gmail_account(app)["url"] == ""


def test_patch_account_url_accepts_a_matching_url_and_an_empty_clear(app: BentoApp) -> None:
    acct_id = _gmail_account(app)["id"]
    body = json.dumps({"url": "https://mail.google.com/mail/u/0/"}).encode()
    r = app.handle("PATCH", f"/api/accounts/{acct_id}", None, body)
    assert r.status == 200
    assert json.loads(r.body)["url"] == "https://mail.google.com/mail/u/0/"
    # '' clears it back to unlearned.
    r2 = app.handle("PATCH", f"/api/accounts/{acct_id}", None, json.dumps({"url": ""}).encode())
    assert r2.status == 200
    assert json.loads(r2.body)["url"] == ""


# ---- S3b: the generic recipient picker endpoint and the compose guard (a2847) ----


def _ingest_as_source(app: BentoApp, account: str, source: str, messages: list[dict]) -> None:
    body = json.dumps({"account": account, "source": source, "messages": messages}).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200


def test_api_recipients_lists_known_slack_conversations(app: BentoApp) -> None:
    _approve_account(app, "slack", "workspace")
    app._store.update_settings({"sync_window_days": 0})
    _ingest_as_source(
        app,
        "workspace",
        "slack",
        [
            {
                "source_message_id": "1700000001.1",
                "source_thread_id": "D0ALEX",
                "chip": "DM",
                "to": "Alex Rivera",
                "from_name": "Alex Rivera",
                "subject": "hi",
                "ts": 1_700_000_001,
            },
            {
                "source_message_id": "1700000002.2",
                "source_thread_id": "C0GENERAL",
                "chip": "#general",
                "subject": "hi",
                "ts": 1_700_000_002,
            },
        ],
    )
    data = json.loads(app.handle("GET", "/api/recipients?source=slack&account=workspace", None, b"").body)
    by_name = {r["name"]: r["thread_id"] for r in data["recipients"]}
    assert by_name.get("Alex Rivera") == "slack:D0ALEX"
    assert by_name.get("#general") == "slack:C0GENERAL"


def test_api_recipients_lists_known_messages_conversations(app: BentoApp) -> None:
    _approve_account(app, "messages", "messages")
    app._store.update_settings({"sync_window_days": 0})
    _ingest_as_source(
        app,
        "messages",
        "messages",
        [
            {
                "source_message_id": "Lconv1_a",
                "source_thread_id": "conv1",
                "chip": "DM",
                "from_name": "Jordan Lee",
                "subject": "hey",
                "ts": 1_700_000_003,
            },
        ],
    )
    data = json.loads(app.handle("GET", "/api/recipients?source=messages", None, b"").body)
    by_name = {r["name"]: r["thread_id"] for r in data["recipients"]}
    assert by_name.get("Jordan Lee") == "messages:conv1"


def test_api_recipients_is_empty_for_an_unknown_or_non_picker_source(app: BentoApp) -> None:
    assert json.loads(app.handle("GET", "/api/recipients?source=gmail", None, b"").body)["recipients"] == []
    assert json.loads(app.handle("GET", "/api/recipients?source=nope", None, b"").body)["recipients"] == []


def test_a_picker_compose_without_a_conversation_is_refused(app: BentoApp) -> None:
    # Slack and Google Messages compose need a resolved conversation; the guard is descriptor-driven.
    for source in ("slack", "messages", "messenger"):
        r = app.handle("POST", "/api/drafts", None, json.dumps({"kind": "compose", "source": source}).encode())
        assert r.status == 400, source
        assert json.loads(r.body).get("requires_picker") is True


def test_a_gmail_compose_without_a_thread_is_allowed(app: BentoApp) -> None:
    r = app.handle("POST", "/api/drafts", None, json.dumps({"kind": "compose", "source": "gmail"}).encode())
    assert r.status == 200


def test_a_resolved_slack_compose_gets_its_channel_like_a_reply(app: BentoApp) -> None:
    _approve_account(app, "slack", "workspace")
    app._store.update_settings({"sync_window_days": 0})
    _ingest_as_source(
        app,
        "workspace",
        "slack",
        [
            {
                "source_message_id": "1700000004.4",
                "source_thread_id": "D0ALEX",
                "chip": "DM",
                "to": "Alex Rivera",
                "from_name": "Alex Rivera",
                "subject": "hi",
                "ts": 1_700_000_004,
            }
        ],
    )
    r = app.handle(
        "POST",
        "/api/drafts",
        None,
        json.dumps({"kind": "compose", "source": "slack", "thread_id": "slack:D0ALEX"}).encode(),
    )
    assert r.status == 200
    draft = json.loads(r.body)
    assert draft["slack_channel"] == "D0ALEX"  # set from the resolved thread_id, exactly as a reply


# ---- platform search (S19) -------------------------------------------------


def test_search_submit_lists_the_account_and_hands_the_query_out_once(app: BentoApp) -> None:
    # POST a search, and the account shows as pending; GET /pending returns the query and marks it handed
    # out, so a second GET for that account comes back empty (never run twice).
    body = json.dumps({"account": "a@example.com", "query": "quarterly plan"}).encode()
    r = app.handle("POST", "/api/search", None, body)
    assert r.status == 200
    assert json.loads(r.body) == {"queued": True}

    accounts = json.loads(app.handle("GET", "/api/search/pending-accounts", None, b"").body)
    assert accounts == {"accounts": ["a@example.com"]}

    first = json.loads(app.handle("GET", "/api/search/pending?account=a@example.com", None, b"").body)
    assert first == {"searches": [{"query": "quarterly plan"}]}
    # Handed out once: a second pull is empty, and the account no longer lists as pending.
    second = json.loads(app.handle("GET", "/api/search/pending?account=a@example.com", None, b"").body)
    assert second == {"searches": []}
    assert json.loads(app.handle("GET", "/api/search/pending-accounts", None, b"").body) == {"accounts": []}


def test_search_submit_rejects_empty_query_or_account(app: BentoApp) -> None:
    blank_query = json.dumps({"account": "a@example.com", "query": "  "}).encode()
    assert app.handle("POST", "/api/search", None, blank_query).status == 400
    blank_account = json.dumps({"account": "", "query": "quarterly plan"}).encode()
    assert app.handle("POST", "/api/search", None, blank_account).status == 400


def test_search_report_is_accepted(app: BentoApp) -> None:
    body = json.dumps({"account": "a@example.com", "query": "quarterly plan", "found": 0, "done": False}).encode()
    r = app.handle("POST", "/api/search/report", None, body)
    assert r.status == 200
    assert json.loads(r.body) == {"ok": True}


def test_search_status_tracks_a_query_from_submit_to_done(app: BentoApp) -> None:
    # The web UI reads per-source progress off /api/search/status: submit -> queued, hand-out -> running,
    # a done report -> done with the count, so the UI can show "searching…" per source and a clear end.
    def status(q: str) -> dict:
        return json.loads(app.handle("GET", "/api/search/status?q=" + q, None, b"").body)

    app.handle("POST", "/api/search", None, json.dumps({"account": "a@example.com", "query": "old plan"}).encode())
    assert status("old plan") == {
        "accounts": [{"account": "a@example.com", "state": "queued", "found": 0}],
        "done": False,
    }

    app.handle("GET", "/api/search/pending?account=a@example.com", None, b"")
    assert status("old plan") == {
        "accounts": [{"account": "a@example.com", "state": "running", "found": 0}],
        "done": False,
    }

    done = json.dumps({"account": "a@example.com", "query": "old plan", "found": 3, "done": True}).encode()
    app.handle("POST", "/api/search/report", None, done)
    assert status("old plan") == {
        "accounts": [{"account": "a@example.com", "state": "done", "found": 3}],
        "done": True,
    }


def test_search_submit_coalesces_a_duplicate_while_a_run_is_in_flight(app: BentoApp) -> None:
    # A resubmit of a phrase an account is already searching must NOT start a parallel run or reset its
    # status: otherwise the earlier run's late ``done`` report completes the new submission early and the UI
    # stops polling before the newer run reports (gatehouse r5112000231). A fresh run only starts once done.
    def status() -> dict:
        return json.loads(app.handle("GET", "/api/search/status?q=plan", None, b"").body)

    submit = json.dumps({"account": "a@example.com", "query": "plan"}).encode()
    assert json.loads(app.handle("POST", "/api/search", None, submit).body) == {"queued": True}
    app.handle("GET", "/api/search/pending?account=a@example.com", None, b"")  # hand out -> running, park emptied
    assert status()["accounts"] == [{"account": "a@example.com", "state": "running", "found": 0}]

    # Resubmit while that run is still running: coalesced -- queued:True, status unchanged, nothing re-parked.
    assert json.loads(app.handle("POST", "/api/search", None, submit).body) == {"queued": True}
    assert status()["accounts"] == [{"account": "a@example.com", "state": "running", "found": 0}]
    assert json.loads(app.handle("GET", "/api/search/pending-accounts", None, b"").body) == {"accounts": []}

    # The single run completes on its report.
    done = json.dumps({"account": "a@example.com", "query": "plan", "found": 2, "done": True}).encode()
    app.handle("POST", "/api/search/report", None, done)
    assert status() == {"accounts": [{"account": "a@example.com", "state": "done", "found": 2}], "done": True}

    # Once done, a resubmit is a FRESH run: back to queued and re-parked for the worker.
    assert json.loads(app.handle("POST", "/api/search", None, submit).body) == {"queued": True}
    assert status()["accounts"] == [{"account": "a@example.com", "state": "queued", "found": 0}]
    assert json.loads(app.handle("GET", "/api/search/pending-accounts", None, b"").body) == {
        "accounts": ["a@example.com"]
    }


def test_search_status_is_done_for_an_untracked_query(app: BentoApp) -> None:
    # A phrase nothing was submitted for (or that a restart dropped) reports no sources and done=true, so
    # the UI stops waiting rather than spinning forever. A report whose submit was never seen is ignored.
    assert json.loads(app.handle("GET", "/api/search/status?q=never asked", None, b"").body) == {
        "accounts": [],
        "done": True,
    }
    stray = json.dumps({"account": "a@example.com", "query": "never asked", "found": 9, "done": True}).encode()
    app.handle("POST", "/api/search/report", None, stray)
    assert json.loads(app.handle("GET", "/api/search/status?q=never asked", None, b"").body) == {
        "accounts": [],
        "done": True,
    }


def test_search_status_done_only_when_every_source_has_reported(app: BentoApp) -> None:
    # Two accounts searched for one phrase: done stays false until BOTH report, so the UI keeps the
    # slower source's "searching…" showing.
    for account in ("a@example.com", "b@example.com"):
        app.handle("POST", "/api/search", None, json.dumps({"account": account, "query": "both"}).encode())
    app.handle(
        "POST",
        "/api/search/report",
        None,
        json.dumps({"account": "a@example.com", "query": "both", "found": 1, "done": True}).encode(),
    )
    mid = json.loads(app.handle("GET", "/api/search/status?q=both", None, b"").body)
    assert mid["done"] is False
    assert {a["account"]: a["state"] for a in mid["accounts"]} == {"a@example.com": "done", "b@example.com": "queued"}
    app.handle(
        "POST",
        "/api/search/report",
        None,
        json.dumps({"account": "b@example.com", "query": "both", "found": 0, "done": True}).encode(),
    )
    assert json.loads(app.handle("GET", "/api/search/status?q=both", None, b"").body)["done"] is True


def test_search_report_unasked_settles_to_unasked_overall_done_and_is_resubmittable(app: BentoApp) -> None:
    # The worker gave up on a busy tab and reported done with asked:false -- it never ran it. That settles to
    # a distinct "unasked" state (found 0) so the UI can say "couldn't ask", overall done flips true so the
    # UI stops polling, and the same phrase can be submitted afresh (the run never actually happened) (a2923).
    def status() -> dict:
        return json.loads(app.handle("GET", "/api/search/status?q=plan", None, b"").body)

    app.handle("POST", "/api/search", None, json.dumps({"account": "a@example.com", "query": "plan"}).encode())
    app.handle("GET", "/api/search/pending?account=a@example.com", None, b"")  # hand out -> running
    report = {"account": "a@example.com", "query": "plan", "found": 0, "done": True, "asked": False}
    app.handle("POST", "/api/search/report", None, json.dumps(report).encode())
    assert status() == {"accounts": [{"account": "a@example.com", "state": "unasked", "found": 0}], "done": True}

    # "unasked" is settled, not in-flight, so a resubmit is a FRESH run: back to queued and re-parked.
    resubmit = json.dumps({"account": "a@example.com", "query": "plan"}).encode()
    assert json.loads(app.handle("POST", "/api/search", None, resubmit).body) == {"queued": True}
    assert status()["accounts"] == [{"account": "a@example.com", "state": "queued", "found": 0}]
    pending = json.loads(app.handle("GET", "/api/search/pending-accounts", None, b"").body)
    assert pending == {"accounts": ["a@example.com"]}


def test_search_report_reason_reaches_the_status_and_a_new_run_drops_it(app: BentoApp) -> None:
    # Why an account couldn't be searched rides to the UI, but only as one of the known words: anything else
    # (page text, an odd type) is dropped. Searching again starts clean (a2927).
    def run(**report: object) -> dict:
        app.handle("POST", "/api/search", None, json.dumps({"account": "a@example.com", "query": "plan"}).encode())
        app.handle("GET", "/api/search/pending?account=a@example.com", None, b"")
        body = {"account": "a@example.com", "query": "plan", "found": 0, "done": True, **report}
        app.handle("POST", "/api/search/report", None, json.dumps(body).encode())
        return json.loads(app.handle("GET", "/api/search/status?q=plan", None, b"").body)["accounts"][0]

    unasked = {"account": "a@example.com", "state": "unasked", "found": 0}
    for reason in ("busy", "no_tab", "asleep", "no_answer", "failed"):
        assert run(asked=False, reason=reason) == {**unasked, "reason": reason}
    for odd in ("no search box", "", 3, None, ["busy"], {"busy": 1}):
        assert run(asked=False, reason=odd) == unasked, odd
    run(asked=False, reason="no_tab")
    assert run(reason="no_tab") == {"account": "a@example.com", "state": "done", "found": 0}


def test_search_report_names_what_could_not_be_checked(app: BentoApp) -> None:
    # What LinkedIn lists as a match but Bento couldn't check reaches the UI, which links to it. It comes from a
    # page, so an address that isn't the service's own is dropped, and so is anything else odd (a2968).
    app._store.upsert_account("linkedin", "linkedin")
    thread = "https://www.linkedin.com/messaging/thread/2-eve==/"

    def run(unchecked: object, **report: object) -> dict:
        app.handle("POST", "/api/search", None, json.dumps({"account": "linkedin", "query": "plan"}).encode())
        app.handle("GET", "/api/search/pending?account=linkedin", None, b"")
        body = {"account": "linkedin", "query": "plan", "found": 0, "done": True, "unchecked": unchecked, **report}
        app.handle("POST", "/api/search/report", None, json.dumps(body).encode())
        return json.loads(app.handle("GET", "/api/search/status?q=plan", None, b"").body)["accounts"][0]

    done = {"account": "linkedin", "state": "done", "found": 0}
    eve = {"name": "Eve East", "url": thread, "unread": True}
    assert run([eve]) == {**done, "unchecked": [eve]}
    odd = [
        {**eve, "url": "javascript:alert(1)"},
        {**eve, "url": "https://example.com/messaging/thread/2-eve==/"},
        {**eve, "url": thread + "x" * 500},
        {**eve, "name": " "},
        {"name": 3, "url": thread},
        "Eve East",
        None,
    ]
    assert run(odd) == done  # and the run before left nothing behind
    for not_a_list in (None, "Eve East", 3, {"name": "Eve East", "url": thread}):
        assert run(not_a_list) == done
    kept = run([{"name": "E" * 500, "url": thread, "unread": "yes"}] * 80)["unchecked"]
    assert (len(kept), len(kept[0]["name"]), kept[0]["unread"]) == (50, 120, False)
    assert "unchecked" not in run([eve], asked=False, reason="busy")


def test_search_is_never_done_before_it_says_what_was_not_checked(
    app: BentoApp, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The page stops asking at "done". Polling while the report was being filed, it saw "done" without the unchecked
    # conversations and said there were no older matches (a2968, seen live).
    store = app._store
    store.upsert_account("linkedin", "linkedin")
    app.handle("POST", "/api/search", None, json.dumps({"account": "linkedin", "query": "plan"}).encode())
    app.handle("GET", "/api/search/pending?account=linkedin", None, b"")
    find, seen = store.get_account, []

    def poll_meanwhile(address: str) -> object:
        seen.append(json.loads(app.handle("GET", "/api/search/status?q=plan", None, b"").body)["done"])
        return find(address)

    monkeypatch.setattr(store, "get_account", poll_meanwhile)
    eve = {"name": "Eve East", "url": "https://www.linkedin.com/messaging/thread/2-eve==/", "unread": True}
    body = {"account": "linkedin", "query": "plan", "found": 0, "done": True, "unchecked": [eve]}
    app.handle("POST", "/api/search/report", None, json.dumps(body).encode())
    assert seen and not any(seen)
    status = json.loads(app.handle("GET", "/api/search/status?q=plan", None, b"").body)
    assert (status["done"], status["accounts"][0]["unchecked"]) == (True, [eve])


def test_search_report_non_boolean_asked_is_ignored_and_settles_to_done(app: BentoApp) -> None:
    # Only the strict boolean False means unasked. A truthy/odd ``asked`` (an older or confused client) is
    # ignored and the report settles to "done" with its count exactly as a report without the key would (a2923).
    def status() -> dict:
        return json.loads(app.handle("GET", "/api/search/status?q=plan", None, b"").body)

    for asked in ("false", 0, 1, None):  # none is boolean False
        app.handle("POST", "/api/search", None, json.dumps({"account": "a@example.com", "query": "plan"}).encode())
        app.handle("GET", "/api/search/pending?account=a@example.com", None, b"")
        report = {"account": "a@example.com", "query": "plan", "found": 2, "done": True, "asked": asked}
        app.handle("POST", "/api/search/report", None, json.dumps(report).encode())
        assert status()["accounts"] == [{"account": "a@example.com", "state": "done", "found": 2}], asked

    # ...but the strict boolean False does settle to unasked -- so this can't pass just by ignoring the key.
    app.handle("POST", "/api/search", None, json.dumps({"account": "a@example.com", "query": "plan"}).encode())
    app.handle("GET", "/api/search/pending?account=a@example.com", None, b"")
    strict = {"account": "a@example.com", "query": "plan", "found": 2, "done": True, "asked": False}
    app.handle("POST", "/api/search/report", None, json.dumps(strict).encode())
    assert status()["accounts"] == [{"account": "a@example.com", "state": "unasked", "found": 0}]


def test_search_submit_bounds_the_pending_park(app: BentoApp) -> None:
    # A worker that never polls must not let the park grow without limit: past the per-account cap a new
    # phrase is refused (queued False) rather than evicting a waiting one, and an over-long query is 400.
    from bento.webserver._search import _MAX_PENDING_PER_ACCOUNT, _MAX_QUERY_LEN

    def submit(account: str, query: str) -> webserver.Response:
        return app.handle("POST", "/api/search", None, json.dumps({"account": account, "query": query}).encode())

    for i in range(_MAX_PENDING_PER_ACCOUNT):
        assert json.loads(submit("a@example.com", f"phrase {i}").body) == {"queued": True}
    assert json.loads(submit("a@example.com", "one too many").body) == {"queued": False}
    # A phrase already parked is not a new one, so re-submitting it is still accepted.
    assert json.loads(submit("a@example.com", "phrase 0").body) == {"queued": True}
    assert submit("b@example.com", "x" * (_MAX_QUERY_LEN + 1)).status == 400


def test_inbox_view_ingest_restores_a_thread_the_search_index_hid(app: BentoApp) -> None:
    # End to end (a2862): a thread Scott archived in Bento that Gmail never actually archived, and that
    # Gmail's in:inbox SEARCH index no longer lists, is stranded out of Bento's inbox -- until Gmail's
    # own Inbox VIEW is scraped and ingested (view="#inbox"), which is Gmail's word that it IS in the
    # inbox and restores it. No search pass can bring it back, because the search never sees it.
    store = app._store
    msg = {
        "from_address": "shop@example.net",
        "subject": "Your order has shipped",
        "source_thread_id": "T1",
        "source_message_id": "M1",
        "gmail_inbox": True,
    }
    body = json.dumps({"account": "you@example.com", "view": "#inbox", "messages": [msg]}).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200

    # It was in the inbox, then Scott archived it; Gmail answered ok but never applied it. Age it past lag.
    store.set_inbox_truth("you@example.com", "gmail", {"M1"}, floor="2000-01-01", remove=False)
    store.perform_action("archive", "gmail:T1")
    [(action_id,)] = store._conn.execute("SELECT id FROM actions").fetchall()
    store.complete_action(action_id, ok=True)
    store._conn.execute(
        "UPDATE messages SET inbox_changed_at = '2026-01-01T00:00:00+00:00' WHERE inbox_reason LIKE 'user:%'"
    )
    store._conn.execute(
        "UPDATE actions SET created_at = '2026-01-01T00:00:01+00:00', landed_at = '2026-01-01T00:00:01+00:00'"
    )
    store._conn.commit()
    assert store._conn.execute("SELECT in_inbox FROM messages WHERE message_id = 'gmail:M1'").fetchone()[0] == 0

    # A row read under #inbox that Gmail doesn't label as inbox proves nothing: Gmail's address changes before its
    # list does, so these were rows of Sent, and they brought archived mail back (a2904).
    unmarked = {**msg, "gmail_inbox": False}
    for messages in ([unmarked], [unmarked, {**msg, "source_thread_id": "T2", "source_message_id": "M2"}]):
        stale = json.dumps({"account": "you@example.com", "view": "#inbox", "messages": messages}).encode()
        assert app.handle("POST", "/api/ingest", None, stale).status == 200
        assert _msg_in_inbox(app, "gmail:M1") == 0

    # Gmail's Inbox VIEW still renders the thread: scraping and ingesting that view restores membership.
    assert app.handle("POST", "/api/ingest", None, body).status == 200
    row = store._conn.execute("SELECT in_inbox, inbox_reason FROM messages WHERE message_id = 'gmail:M1'").fetchone()
    assert (row[0], row[1]) == (1, "inbox-view")


def _gmail_inbox_scrape(app: BentoApp, thread: str, mid: str) -> None:
    """Ingest one Gmail message as if scraped from the #inbox view."""
    body = json.dumps(
        {
            "account": "you@example.com",
            "view": "#inbox",
            "messages": [
                {
                    "from_address": "shop@example.net",
                    "subject": "Order",
                    "source_thread_id": thread,
                    "source_message_id": mid,
                }
            ],
        }
    ).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200


def _post_inbox_truth(app: BentoApp, ids: list[str], *, removals: bool, folder_view: bool):
    body = json.dumps(
        {
            "account": "you@example.com",
            "source": "gmail",
            "ids": ids,
            "complete": True,
            "removals": removals,
            "folder_view": folder_view,
        }
    ).encode()
    return app.handle("POST", "/api/inbox-truth", None, body)


def _msg_in_inbox(app: BentoApp, message_id: str) -> int:
    row = app._store._conn.execute("SELECT in_inbox FROM messages WHERE message_id = ?", (message_id,)).fetchone()
    return int(row[0])


def test_folder_view_inbox_truth_is_add_only_by_default(app: BentoApp) -> None:
    # Gmail's Inbox-folder (fd) read corrects the search index's blind spot, but is add-only until a live QA
    # pass proves it complete: a folder_view post must NEVER remove, even when it (wrongly) asks to (a2862).
    store = app._store
    _gmail_inbox_scrape(app, "T1", "M1")
    _gmail_inbox_scrape(app, "T2", "M2")
    store.set_inbox_truth("you@example.com", "gmail", {"M1", "M2"}, floor="2000-01-01", remove=False)
    assert _msg_in_inbox(app, "gmail:M1") == 1
    assert _msg_in_inbox(app, "gmail:M2") == 1

    # A folder-view pass that lists only M1 and ASKS to remove must still not drop M2.
    assert _post_inbox_truth(app, ["M1"], removals=True, folder_view=True).status == 200
    assert _msg_in_inbox(app, "gmail:M2") == 1


def test_folder_view_removals_only_when_the_operator_opts_in(app: BentoApp) -> None:
    # The setting is the one switch that lets a folder-view read drive removals, once QA has confirmed it.
    store = app._store
    store.update_settings({"gmail_folder_view_removals": True})
    _gmail_inbox_scrape(app, "T1", "M1")
    _gmail_inbox_scrape(app, "T2", "M2")
    store.set_inbox_truth("you@example.com", "gmail", {"M1", "M2"}, floor="2000-01-01", remove=False)
    assert _post_inbox_truth(app, ["M1"], removals=True, folder_view=True).status == 200
    assert _msg_in_inbox(app, "gmail:M2") == 0  # with the opt-in, the folder read may now remove


def test_folder_view_adds_back_a_thread_the_search_dropped(app: BentoApp) -> None:
    # The whole point (a2862): the in:inbox search never lists the thread, but Gmail's Inbox FOLDER does, so
    # an add-only folder-view post restores a thread Bento archived that Gmail never actually archived.
    store = app._store
    _gmail_inbox_scrape(app, "T1", "M1")
    store.set_inbox_truth("you@example.com", "gmail", {"M1"}, floor="2000-01-01", remove=False)
    store.perform_action("archive", "gmail:T1")
    [(action_id,)] = store._conn.execute("SELECT id FROM actions").fetchall()
    store.complete_action(action_id, ok=True)
    store._conn.execute(
        "UPDATE messages SET inbox_changed_at = '2026-01-01T00:00:00+00:00' WHERE inbox_reason LIKE 'user:%'"
    )
    store._conn.execute(
        "UPDATE actions SET created_at = '2026-01-01T00:00:01+00:00', landed_at = '2026-01-01T00:00:01+00:00'"
    )
    store._conn.commit()
    assert _msg_in_inbox(app, "gmail:M1") == 0

    assert _post_inbox_truth(app, ["M1"], removals=False, folder_view=True).status == 200
    assert _msg_in_inbox(app, "gmail:M1") == 1


def test_folder_view_restores_an_old_thread_the_window_would_drop(app: BentoApp) -> None:
    # a2876 / Mondo: Gmail's own Inbox-FOLDER (fd) listing is the authoritative label index, so a thread it
    # lists is in the inbox however old it is. A thread last touched months before the sync window that Bento
    # has out of the inbox (a stale 'label-ingest' row, like the live Mondo thread) is dropped by the age floor
    # on a rendered-view add, but a folder-view pass restores it regardless of age.
    store = app._store
    store.update_settings({"sync_window_days": 14})  # a real window, so an old thread sits outside it
    old = (datetime.now(UTC) - timedelta(days=120)).isoformat()  # well before the 14-day window
    _gmail_inbox_scrape(app, "T1", "M1")
    store._conn.execute(
        "UPDATE messages SET received_at = ?, ts_utc = ?, in_inbox = 0, inbox_reason = 'label-ingest'"
        " WHERE message_id = 'gmail:M1'",
        (old, old),
    )
    store._conn.commit()
    assert _msg_in_inbox(app, "gmail:M1") == 0

    # A rendered-view add is floored, so it leaves the old thread out...
    assert _post_inbox_truth(app, ["M1"], removals=False, folder_view=False).status == 200
    assert _msg_in_inbox(app, "gmail:M1") == 0
    # ...but the authoritative folder listing restores it regardless of age.
    assert _post_inbox_truth(app, ["M1"], removals=False, folder_view=True).status == 200
    assert _msg_in_inbox(app, "gmail:M1") == 1


def test_inbox_truth_linkedin_authoritative_sweep_removes_a_deleted_conversation(app: BentoApp) -> None:
    # a2892: /api/inbox-truth routes a LinkedIn authoritative_threads post to the generalized sweep off the
    # descriptor (no source name), so a conversation deleted at LinkedIn -- absent from a complete list walk,
    # which `places` never reports -- leaves Bento's inbox.
    store = app._store
    old = (datetime.now(UTC) - timedelta(days=30)).isoformat()
    for cid in ("keep", "gone"):
        store._conn.execute(
            "INSERT INTO messages (message_id, thread_id, source, account, eml, received_at, ts_utc, in_inbox)"
            " VALUES (?,?,'linkedin','linkedin','{}',?,?,1)",
            (f"linkedin:L{cid}_x", f"linkedin:{cid}", old, old),
        )
    store._conn.commit()
    body = json.dumps(
        {"account": "linkedin", "source": "linkedin", "authoritative_threads": ["keep"], "complete": True}
    ).encode()
    resp = json.loads(app.handle("POST", "/api/inbox-truth", None, body).body)
    assert resp["applied"] is True
    assert resp["removed"] == 1
    membership = dict(store._conn.execute("SELECT thread_id, in_inbox FROM messages").fetchall())
    assert membership == {"linkedin:keep": 1, "linkedin:gone": 0}


def test_enabling_messenger_mirror_replays_local_archives_via_settings(app: BentoApp) -> None:
    # a2893: turning the Messenger mirror on through the settings endpoint replays, once, an archive applied
    # while it was off (state 'local'), the same one-shot the Messages mirror already does.
    store = app._store
    now = datetime.now(UTC).isoformat()
    store._conn.execute(
        "INSERT INTO messages (message_id, thread_id, source, account, eml, received_at, ts_utc, in_inbox)"
        " VALUES ('messenger:McA_x', 'messenger:cA', 'messenger', 'messenger', '{}', ?, ?, 0)",
        (now, now),
    )
    store._conn.execute(
        "INSERT INTO actions (actor, action, thread_id, account, gmail_thread_ids, undo, state, created_at, updated_at)"
        " VALUES ('web', 'archive', 'messenger:cA', 'messenger', '[]', '{}', 'local', ?, ?)",
        (now, now),
    )
    store._conn.commit()
    assert store.pending_actions("messenger") == []  # local while the mirror is off
    body = json.dumps({"messenger_mirror": {"enabled": True, "dry_run": True}}).encode()
    assert app.handle("POST", "/api/settings", None, body).status == 200
    assert {e["action"] for e in store.pending_actions("messenger")} == {"archive"}  # replayed to the platform
