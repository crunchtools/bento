# SPDX-License-Identifier: AGPL-3.0-or-later
"""Source health (a2849 S7-srv, server half): the ``source_health`` table, its report/view store
methods, and the ``/api/sources/health`` endpoints. No live service, no message content."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from bento.sources import SOURCES
from bento.store import Store
from bento.webserver import BentoApp

_GMAIL_URL = "https://mail.google.com/mail/u/0/"


@pytest.fixture
def app(tmp_path: Path) -> BentoApp:
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("<html><body>Bento</body></html>", encoding="utf-8")
    (web / "app.js").write_text("// bento", encoding="utf-8")
    ext = tmp_path / "ext"
    ext.mkdir()
    (ext / "manifest.json").write_text("{}", encoding="utf-8")
    return BentoApp(Store(":memory:"), web_dir=web, extension_dir=ext, version="9.9.9")


def _approve_gmail(store: Store, address: str, url: str = _GMAIL_URL) -> None:
    store.upsert_account("gmail", address)
    store.update_account(store.get_account(address).id, status="approved", enabled=True)
    store.learn_account_url(address, url)


def test_post_health_then_view_roundtrips(app: BentoApp) -> None:
    report = {
        "driver": "gmail",
        "url_key": _GMAIL_URL,
        "account": "you@example.com",
        "tab_state": "awake",
        "answering": True,
        "signed_in": "yes",
        "duplicates": 2,
        "last_error": "rate limited",
    }
    r = app.handle("POST", "/api/sources/health", None, json.dumps(report).encode())
    assert r.status == 200
    assert json.loads(r.body) == {"ok": True}

    r = app.handle("GET", "/api/sources/health", None, b"")
    assert r.status == 200
    rows = json.loads(r.body)["health"]
    assert len(rows) == 1
    row = rows[0]
    assert row["driver"] == "gmail"
    assert row["url_key"] == _GMAIL_URL
    assert row["account"] == "you@example.com"
    assert row["tab_state"] == "awake"
    assert row["answering"] is True
    assert row["signed_in"] == "yes"
    assert row["duplicates"] == 2
    assert row["last_error"] == "rate limited"
    assert row["reported_at"]  # stamped now
    # No read has been stamped, so the read/store times are empty and the source reads as quiet.
    assert row["last_read_at"] == ""
    assert row["last_stored_at"] == ""
    assert row["quiet"] is True


def test_bad_report_is_rejected(app: BentoApp) -> None:
    # A free-text tab_state is refused, so only known state words are ever stored (spec §5).
    bad = {"driver": "gmail", "url_key": _GMAIL_URL, "tab_state": "whatever the page said"}
    r = app.handle("POST", "/api/sources/health", None, json.dumps(bad).encode())
    assert r.status == 400
    # A missing driver is refused too.
    r = app.handle("POST", "/api/sources/health", None, json.dumps({"url_key": _GMAIL_URL}).encode())
    assert r.status == 400


def test_quiet_flips_with_read_age() -> None:
    store = Store(":memory:")
    _approve_gmail(store, "you@example.com")
    # A read just finished: not quiet.
    store.stamp_source_read("you@example.com", stored=True)
    row = next(r for r in store.source_health_view() if r["driver"] == "gmail")
    assert row["quiet"] is False
    assert row["last_read_at"]
    assert row["last_stored_at"]  # stored=True stamped it too

    # Push the last read well past the driver's cadence: now quiet.
    cadence = SOURCES["gmail"].health_cadence_s
    assert cadence > 0
    store._conn.execute("UPDATE source_health SET last_read_at = '2000-01-01T00:00:00+00:00' WHERE driver = 'gmail'")
    row = next(r for r in store.source_health_view() if r["driver"] == "gmail")
    assert row["quiet"] is True


def test_read_before_report_records_row() -> None:
    # A stamp with no prior tab report still lands a row (so an early read is not lost).
    store = Store(":memory:")
    _approve_gmail(store, "you@example.com")
    store.stamp_source_read("you@example.com", stored=False)
    rows = store.source_health_view()
    assert [r["url_key"] for r in rows] == [_GMAIL_URL]
    assert rows[0]["last_read_at"]
    assert rows[0]["last_stored_at"] == ""  # a read that stored nothing


def test_unknown_account_is_ignored() -> None:
    store = Store(":memory:")
    store.stamp_source_read("nobody@example.com", stored=True)
    assert store.source_health_view() == []


def test_frozen_messages_tab_is_recorded(app: BentoApp) -> None:
    # Today's blind spot: a frozen Google Messages tab is reported and readable.
    report = {
        "driver": "messages",
        "url_key": "https://messages.google.com/web/",
        "tab_state": "frozen",
        "answering": False,
        "signed_in": "yes",
    }
    assert app.handle("POST", "/api/sources/health", None, json.dumps(report).encode()).status == 200
    rows = json.loads(app.handle("GET", "/api/sources/health", None, b"").body)["health"]
    frozen = next(r for r in rows if r["driver"] == "messages")
    assert frozen["tab_state"] == "frozen"
    assert frozen["answering"] is False


def test_work_waiting_counts() -> None:
    store = Store(":memory:")
    _approve_gmail(store, "you@example.com")
    acct = "you@example.com"
    now = "2026-12-31T00:00:00+00:00"
    inserts = [
        # A plain queued action, a held one (held_since set, still queued), and a failed one.
        ("archive", "t1", acct, "queued", "", now, now),
        ("archive", "t2", acct, "queued", now, now, now),
        ("archive", "t3", acct, "failed", "", now, now),
    ]
    store._conn.executemany(
        "INSERT INTO actions (action, thread_id, account, state, held_since, created_at, updated_at)"
        " VALUES (?,?,?,?,?,?,?)",
        inserts,
    )
    store._conn.execute(
        "INSERT INTO drafts (account, state, created_at, updated_at) VALUES (?, 'failed', ?, ?)",
        (acct, now, now),
    )
    store._conn.commit()  # close the implicit tx the direct inserts opened before a _tx method runs
    store.stamp_source_read(acct, stored=False)
    row = next(r for r in store.source_health_view() if r["account"] == acct)
    assert row["queued"] == 2  # the plain queued plus the held one (both state 'queued')
    assert row["held"] == 1
    assert row["failed"] == 2  # one failed action plus one failed draft


def test_counts_skipped_while_account_unknown(app: BentoApp) -> None:
    # A row still learning its account ('') carries zero work counts, not a crash.
    report = {"driver": "gmail", "url_key": _GMAIL_URL, "tab_state": "awake", "account": ""}
    app.handle("POST", "/api/sources/health", None, json.dumps(report).encode())
    row = json.loads(app.handle("GET", "/api/sources/health", None, b"").body)["health"][0]
    assert row["account"] == ""
    assert row["queued"] == 0 and row["held"] == 0 and row["failed"] == 0


def test_view_carries_no_extra_free_text(app: BentoApp) -> None:
    # The health row holds only state words, counts, times, the account and its url_key -- and the one
    # allowed free-text field, last_error. Assert the view's keys are exactly that set, no more (spec §5).
    report = {
        "driver": "gmail",
        "url_key": _GMAIL_URL,
        "account": "you@example.com",
        "tab_state": "silent",
        "last_error": "signed out",
    }
    app.handle("POST", "/api/sources/health", None, json.dumps(report).encode())
    row = json.loads(app.handle("GET", "/api/sources/health", None, b"").body)["health"][0]
    assert set(row) == {
        "driver",
        "url_key",
        "account",
        "tab_state",
        "answering",
        "signed_in",
        "duplicates",
        "reported_at",
        "last_read_at",
        "last_stored_at",
        "last_error",
        "quiet",
        "queued",
        "held",
        "failed",
    }
