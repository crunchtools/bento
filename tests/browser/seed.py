"""Real-shape fixtures for the browser flow suite.

Seeds a throwaway Bento DB with data shaped like a real inbox so the seven flows
have something honest to drive: 52 Gmail threads (two pages at PAGE_SIZE 50, so
paging and back-from-page-2 are exercised), one @Action thread, an Acme customer
label for the label/move pickers, a two-message Slack DM (so Move-to and the
detail view work for Slack too), and a two-message Google Messages DM (so the
read-only chat behaviour is exercised). Throwaway data only -- no real mail.

Usage: python seed.py <db_path>
Requires bento on the path (installed, or PYTHONPATH=.../src).
"""

from __future__ import annotations

import base64
import json
import sys
from typing import Any

from bento.store import Store
from bento.store.health import SourceHealthReport

# A 1x1 transparent PNG -- enough bytes for /api/media to serve a real image/png.
_ONE_PX_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
)
_PHOTO_MEDIA_ID = "seedphoto1"  # colon-free: put_media rejects ids containing ':'

# A small HTML email body (newsletter-shaped: a header cell, an inline logo image, a link) so a
# flow can drive the sandboxed reader iframe and its dark-mode recoloring. The image is a data: URI
# (the CSP always allows data:) so it loads without the per-sender "Show images" consent.
_SAMPLE_EMAIL_HTML = (
    '<table role="presentation" width="100%" style="background-color:#ffffff;"><tr>'
    '<td style="padding:16px;">'
    '<img width="120" height="24" alt="Logo" '
    "src=\"data:image/svg+xml;utf8,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='120'"
    "%20height='24'%3E%3Crect%20width='120'%20height='24'%20fill='%23000000'/%3E%3C/svg%3E\">"
    '<h1 style="color:#1a1a1a;">Markets Daily</h1>'
    '<p style="color:#333333;">Stocks closed higher. Read the full '
    '<a href="https://example.com/wrap" style="color:#0068ff;">markets wrap</a>.</p>'
    "</td></tr></table>"
)

GMAIL_THREADS = 52  # two pages at PAGE_SIZE 50
LONG_THREAD_MESSAGES = 55  # one thread over the 50 thread-page size, so "Load older" has a second page
LONG_CHAT_MESSAGES = 40  # several screens, within one page of the thread view
DAY_SPREAD = 27  # day-of-month cycle for seeded timestamps
HOUR_SPREAD = 24  # hour-of-day cycle for seeded timestamps

_INSERT_MESSAGE = (
    "INSERT INTO messages ("
    "message_id, thread_id, source, account, in_inbox, unread, "
    "from_name, from_address, to_line, subject, date_raw, snippet, body_text, body_html, "
    "eml, received_at, ts_utc, inbox_reason, inbox_changed_at, reactions, chip, permalink, summary"
    ") VALUES (?, ?, ?, ?, 1, ?,  ?, ?, ?, ?, ?, ?, ?, ?,  ?, ?, ?, ?, ?, ?, ?, ?, ?)"
)
_INSERT_FTS = (
    "INSERT INTO messages_fts "
    "(message_id, subject, from_name, from_address, to_line, body_text, snippet) "
    "VALUES (?, ?, ?, ?, ?, ?, ?)"
)


def _insert_message(st: Store, row: dict[str, Any]) -> None:
    c = st._conn
    subject = row["subject"]
    snippet = f"{subject} …"
    body_text = f"{subject} body text for search"
    body_html = row.get("body_html", "")  # most rows are plain-text; an email body sets its HTML
    # A real inbox's messages mostly already carry a per-message summary; seed one so the
    # server's background summariser worker has nothing to do (an empty summary would put every
    # seeded message on its worklist, and its first tick -- firing 20s in, mid-suite -- would
    # block the HTTP handlers on provider calls the test seat cannot make).
    summary = f"{subject} summary."
    # Gmail defaults to an email recipient; a chat DM carries its members instead (Slack channel/DM
    # members, a text's contact) so the "to …" header line reads the same shape for every source.
    to_line = row.get("to_line", "test@example.com")
    ts = row["ts"]
    c.execute(
        _INSERT_MESSAGE,
        (
            row["message_id"],
            row["thread_id"],
            row["source"],
            row["account"],
            row["unread"],
            row["from_name"],
            row["from_address"],
            to_line,
            subject,
            ts,
            snippet,
            body_text,
            body_html,
            "",
            ts,
            ts,
            "seed",
            "",
            row.get("reactions", ""),  # stored reactions JSON, incl. reactors where seeded (a2875)
            row["chip"],
            row["permalink"],
            summary,
        ),
    )
    for lid in row["label_ids"]:
        c.execute(
            "INSERT INTO message_labels (message_id, label_id) VALUES (?, ?)",
            (row["message_id"], lid),
        )
    if st._fts:
        c.execute(
            _INSERT_FTS,
            (
                row["message_id"],
                subject,
                row["from_name"],
                row["from_address"],
                to_line,
                body_text,
                snippet,
            ),
        )


def _seed_long_chats(st: Store) -> None:
    """A long Slack DM and a long LinkedIn chat, several screens tall, so a reaction made partway up can be seen to
    leave the reader where he was (a3041). Dated old and found by their "longchat" tokens via search."""
    for source, tid, mid in (
        ("slack", "slack:D0LONG", "slack:1793000000.{:06d}"),
        ("linkedin", "linkedin:2-longchat", "linkedin:Mlongchat{}"),
    ):
        for i in range(LONG_CHAT_MESSAGES):
            _insert_message(
                st,
                {
                    "message_id": mid.format(i),
                    "thread_id": tid,
                    "source": source,
                    "account": source,
                    "unread": 0,
                    "from_name": "Lee Longchat",
                    "from_address": "",
                    "subject": f"{source.capitalize()}longchat line {i}",
                    "chip": "DM",
                    "to_line": "Lee Longchat",
                    "permalink": "",
                    "label_ids": [],
                    "ts": f"2026-11-01T10:{i:02d}:00+00:00",
                },
            )


def seed(db_path: str) -> None:
    st = Store(db_path)
    c = st._conn

    # Clear any prior rows. messages and message_labels always exist; the others are
    # optional across schema versions, so delete them only when present (an explicit
    # check, not a swallowed error) -- the throwaway fixture DB is usually empty anyway.
    tables = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    c.execute("DELETE FROM message_labels")
    c.execute("DELETE FROM messages")
    if "pending_actions" in tables:
        c.execute("DELETE FROM pending_actions")
    if "label_mirror_log" in tables:
        c.execute("DELETE FROM label_mirror_log")
    if st._fts:
        c.execute("DELETE FROM messages_fts")

    c.execute(
        "INSERT OR REPLACE INTO accounts (id, kind, address, display_name, color, enabled) "
        "VALUES (1, 'gmail', 'test@example.com', 'Test', ' ', 1)"
    )
    c.execute(
        "INSERT OR REPLACE INTO accounts (id, kind, address, display_name, color, enabled) "
        "VALUES (2, 'slack', 'slack', 'Slack', ' ', 1)"
    )
    c.execute(
        "INSERT OR REPLACE INTO accounts (id, kind, address, display_name, color, enabled) "
        "VALUES (3, 'messages', 'messages', 'Messages', ' ', 1)"
    )
    c.execute(
        "INSERT OR REPLACE INTO accounts (id, kind, address, display_name, color, enabled) "
        "VALUES (4, 'messenger', 'messenger', 'Messenger', ' ', 1)"
    )
    c.execute(
        "INSERT OR REPLACE INTO accounts (id, kind, address, display_name, color, enabled) "
        "VALUES (5, 'linkedin', 'linkedin', 'LinkedIn', ' ', 1)"
    )

    c.commit()  # the store starts its own transactions, so nothing may be left open
    arow = c.execute("SELECT id FROM labels WHERE path = '@Action'").fetchone()
    act_id = arow[0] if arow else st.create_label("@Action").id
    c.execute(
        "INSERT OR IGNORE INTO labels (name, path, parent_id, color) VALUES (?, ?, ?, ?)",
        ("Acme", "organizations/Customers/Acme", None, ""),
    )
    acme = c.execute("SELECT id FROM labels WHERE path = 'organizations/Customers/Acme'").fetchone()[0]

    # 52 Gmail threads -> two pages. Thread 0 carries @Action. Thread 1 is a real HTML email,
    # dated newest so it sits at the top of page 1, for the dark-mode / sandbox-frame flow; the
    # total stays 52 (an existing thread re-dated, not an added one).
    for i in range(GMAIL_THREADS):
        ts = f"2026-12-{1 + i % DAY_SPREAD:02d}T{i % HOUR_SPREAD:02d}:00:00+00:00"
        row = {
            "message_id": f"gmail:m{i}",
            "thread_id": f"gmail:t{i}",
            "source": "gmail",
            "account": "test@example.com",
            "unread": 1 if i % 3 == 0 else 0,
            "from_name": f"Sender {i}",
            "from_address": f"s{i}@example.com",
            "subject": f"Subject number {i}",
            "chip": "",
            "permalink": "",
            "label_ids": [act_id] if i == 0 else [],
            "ts": ts,
        }
        if i == 1:
            row["from_name"] = "Markets Daily"
            row["from_address"] = "news@example.com"
            row["subject"] = "Markets Daily: a sample HTML newsletter"
            row["body_html"] = _SAMPLE_EMAIL_HTML
            row["ts"] = "2026-12-28T12:00:00+00:00"  # newest overall -> top of page 1
        _insert_message(st, row)

    # A 2-message Slack DM so Move-to on Slack and the detail view can be exercised.
    for j, (who, body) in enumerate([("Jparrish", "ping on the thing"), ("Test", "on it, sending")]):
        _insert_message(
            st,
            {
                "message_id": f"slack:1797000000.00000{j}",  # as in its permalink
                "thread_id": "slack:D0ABC456",
                "source": "slack",
                "account": "slack",
                "unread": 1 if j == 0 else 0,
                "from_name": who,
                "from_address": "",
                "subject": body,
                "chip": "DM",
                "to_line": "Jparrish",  # the DM's other member, shown on the "to …" line
                "permalink": f"https://slack.example.com/archives/D0ABC456/p179700000000000{j}",
                "label_ids": [],
                "ts": f"2026-12-20T1{j}:00:00+00:00",
                # The first message carries a reaction with who reacted (Slack exposes reactors), so the
                # reader's hover tooltip can be exercised end to end (a2875).
                "reactions": '[{"emoji":"👍","count":2,"reactors":["June Parrish","Test"]}]' if j == 0 else "",
            },
        )

    # A 2-message Google Messages DM so the read-only chat behaviour (no reply box, Messages
    # account label) can be exercised. One text Scott sent (self/me), one from the contact.
    for j, (name, addr, body) in enumerate(
        [("me", "self", "running late, 10 min"), ("Jordan", "", "no worries, see you then")]
    ):
        _insert_message(
            st,
            {
                "message_id": f"messages:m{j}",
                "thread_id": "messages:c-rb42",
                "source": "messages",
                "account": "messages",
                "unread": 1 if j == 1 else 0,
                "from_name": name,
                "from_address": addr,
                "subject": body,
                "chip": "DM",
                "to_line": "Jordan",  # the text's contact, shown on the "to …" line
                "permalink": "",
                "label_ids": [],
                "ts": f"2026-12-21T1{j}:00:00+00:00",
            },
        )

    # A Google Messages (SMS/RCS) thread whose one message carries a photo (Messages archive/read +
    # photos). The bytes go to the media table; the message row keeps a {id, mime} ref, which the API
    # turns into a /api/media?id= url the reader renders as an inline <img>. Drives the photo flow.
    _insert_message(
        st,
        {
            "message_id": "messages:p0",
            "thread_id": "messages:photo-thread",
            "source": "messages",
            "account": "messages",
            "unread": 1,
            "from_name": "Alex Photo",
            "from_address": "",
            "subject": "picture from the trail",
            "chip": "SMS",
            "permalink": "",
            "label_ids": [],
            "ts": "2026-12-22T09:00:00+00:00",
        },
    )
    c.commit()
    st.put_media(_PHOTO_MEDIA_ID, "image/png", _ONE_PX_PNG)
    c.execute(
        "UPDATE messages SET photos = ? WHERE message_id = ?",
        (json.dumps([{"id": _PHOTO_MEDIA_ID, "mime": "image/png"}]), "messages:p0"),
    )

    # A ONE-row Messages conversation whose only stored line is Scott's own (a2771). The sender is
    # "me", so the list name column must fall back to the contact (the to … line), not a bare "me".
    _insert_message(
        st,
        {
            "message_id": "messages:solo0",
            "thread_id": "messages:c-solo",
            "source": "messages",
            "account": "messages",
            "unread": 0,
            "from_name": "me",
            "from_address": "self",
            "subject": "on my way, 5 min",
            "chip": "DM",
            "to_line": "Casey",  # the contact; the only name that is not "me"
            "permalink": "",
            "label_ids": [],
            "ts": "2026-12-24T09:00:00+00:00",
        },
    )

    # A ONE-row Slack DM Scott posted in, same shape: the DM's other member names the row (a2771).
    _insert_message(
        st,
        {
            "message_id": "slack:solo0",
            "thread_id": "slack:D0SOLO",
            "source": "slack",
            "account": "slack",
            "unread": 0,
            "from_name": "me",
            "from_address": "self",
            "subject": "shipping it now",
            "chip": "DM",
            "to_line": "Devin",  # the DM's other member, shown on the "to …" line
            "permalink": "https://slack.example.com/archives/D0SOLO/p1797000000000099",
            "label_ids": [],
            "ts": "2026-12-25T09:00:00+00:00",
        },
    )

    # A Slack CHANNEL post with no single recipient (a2793): its to_line is empty, so recipientHint
    # returns "" and the card shows NO "to …" line at all -- the old "to …" placeholder was the bug
    # Scott saw on channel posts and texts. Dated old so it sorts to the bottom, out of the paging
    # flows' way; found by its unique "Channelpost" token via search.
    _insert_message(
        st,
        {
            "message_id": "slack:chan0",
            "thread_id": "slack:Cchannel",
            "source": "slack",
            "account": "slack",
            "unread": 0,
            "from_name": "Priya",
            "from_address": "",
            "subject": "Channelpost deploy is green, nice work",
            "chip": "#general",
            "to_line": "",  # a channel post names no single recipient -> no "to …" line
            "permalink": "https://slack.example.com/archives/Cchannel/p1797000000000100",
            "label_ids": [],
            "ts": "2026-11-15T09:00:00+00:00",
        },
    )

    # An unread Messenger chat: opening one now marks it read (a2859), Bento-local unless the mirror is on. Dated
    # old and found by its unique "Unreadchat" token via search, like the channel post above.
    _insert_message(
        st,
        {
            "message_id": "messenger:Munread0",
            "thread_id": "messenger:7001",
            "source": "messenger",
            "account": "messenger",
            "unread": 1,
            "from_name": "Robin Unreadchat",
            "from_address": "",
            "subject": "Unreadchat lunch on friday?",
            "chip": "DM",
            "to_line": "Robin Unreadchat",
            "permalink": "",
            "label_ids": [],
            "ts": "2026-11-14T09:00:00+00:00",
        },
    )

    # A single long Gmail conversation (55 messages) so the thread view's paging is exercised: the
    # detail loads the newest page (50) with a "Load older" control, and one click brings the rest in.
    # Dated well before the other threads so it sorts to the bottom of the list, leaving the inbox
    # list-paging flows undisturbed; found by its unique "Pagingthread" token via search.
    for i in range(LONG_THREAD_MESSAGES):
        _insert_message(
            st,
            {
                "message_id": f"gmail:pg{i}",
                "thread_id": "gmail:tpaging",
                "source": "gmail",
                "account": "test@example.com",
                "unread": 0,
                "from_name": f"Pager {i}",
                "from_address": f"p{i}@example.com",
                "subject": f"Pagingthread {i}",
                "chip": "",
                "permalink": "",
                "label_ids": [],
                "ts": f"2026-11-02T{i // 60:02d}:{i % 60:02d}:00+00:00",
            },
        )

    _seed_long_chats(st)
    c.commit()

    # One health report for the Gmail account, so the Accounts list (a2863 folds health into each row)
    # has a real live status to show: signed in, tab awake, and a recent sync. The account's url is set
    # to the same url_key the report and the read stamp key on, so all three land on one source_health row.
    gmail_url = "https://mail.google.com/mail/u/0/"
    c.execute("UPDATE accounts SET url = ? WHERE id = 1", (gmail_url,))
    c.commit()
    st.record_source_health(
        SourceHealthReport(
            driver="gmail",
            url_key=gmail_url,
            account="test@example.com",
            tab_state="awake",
            answering=True,
            signed_in="yes",
        )
    )
    st.stamp_source_read("test@example.com", stored=True)

    print(
        f"seeded 52 gmail + 1 long gmail thread ({LONG_THREAD_MESSAGES} msgs) + 1 slack DM (2 msgs)"
        f" + 1 messages DM (2 msgs) + 1 messages photo + 1 solo slack DM + 1 solo messages DM"
        f" + 1 slack channel post (no recipient) + 1 unread messenger DM"
        f" + 1 long slack DM + 1 long linkedin chat ({LONG_CHAT_MESSAGES} msgs each);"
        f" @Action id {act_id} Acme id {acme}"
    )


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("usage: python seed.py <db_path>", file=sys.stderr)
        raise SystemExit(2)
    seed(sys.argv[1])
