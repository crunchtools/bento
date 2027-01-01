# SPDX-License-Identifier: AGPL-3.0-or-later
"""Source health (a2849 S7-srv, server half): the ``source_health`` table, its report/view store
methods, and the ``/api/sources/health`` endpoints. No live service, no message content."""

from __future__ import annotations

import json
import time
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


def test_last_answer_at_stamps_when_answering_and_holds_when_not(app: BentoApp) -> None:
    # The server stamps last_answer_at whenever a tab reports itself answering, so a future operator
    # interface can read how long a tab has been quiet -- without the extension tracking it (a2976).
    def post(tab_state: str, answering: bool) -> dict:
        report = {
            "driver": "messages",
            "url_key": "https://messages.google.com/web/",
            "tab_state": tab_state,
            "answering": answering,
        }
        app.handle("POST", "/api/sources/health", None, json.dumps(report).encode())
        return json.loads(app.handle("GET", "/api/sources/health", None, b"").body)["health"][0]

    # First report: asleep, not answering -- no answer time yet.
    row = post("asleep", False)
    assert row["last_answer_at"] == ""
    # Then it answers: the answer time is stamped now.
    row = post("awake", True)
    answered_at = row["last_answer_at"]
    assert answered_at
    # It goes quiet again: the last answer time is held, not cleared, so "how long asleep" is knowable.
    row = post("asleep", False)
    assert row["last_answer_at"] == answered_at
    assert row["tab_state"] == "asleep"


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
        "last_answer_at",
        "last_read_at",
        "last_stored_at",
        "last_error",
        "open_attempts",
        "open_state",
        "next_open_at",
        "quiet",
        "queued",
        "held",
        "failed",
    }


# ---- version gating, validator branches, and sync integration (a2849 S7-srv review) -----------


def test_sources_health_post_is_version_gated_but_get_is_not(app: BentoApp, tmp_path: Path) -> None:
    # The same path serves an extension POST and a web GET: an outdated extension's POST is refused
    # (426), while the web UI's GET stays available whatever version it carries (or none).
    (tmp_path / "ext" / "manifest.json").write_text('{"version": "0.7.1"}', encoding="utf-8")
    assert app.handle("POST", "/api/sources/health?v=0.7.0", None, b"{}").status == 426
    assert app.handle("GET", "/api/sources/health", None, b"").status == 200
    assert app.handle("GET", "/api/sources/health?v=0.7.0", None, b"").status == 200


@pytest.mark.parametrize(
    "bad",
    [
        {"driver": "", "url_key": _GMAIL_URL},  # empty driver
        {"url_key": _GMAIL_URL},  # missing driver
        {"driver": "gmail", "url_key": 5},  # url_key not a string
        {"driver": "gmail", "url_key": _GMAIL_URL, "account": 5},  # account not a string
        {"driver": "gmail", "url_key": _GMAIL_URL, "last_error": 5},  # last_error not a string
        {"driver": "gmail", "url_key": _GMAIL_URL, "tab_state": "whatever"},  # not a known state word
        {"driver": "gmail", "url_key": _GMAIL_URL, "signed_in": "maybe"},  # not yes|no|''
        {"driver": "gmail", "url_key": _GMAIL_URL, "answering": "yes"},  # not a boolean
        {"driver": "gmail", "url_key": _GMAIL_URL, "duplicates": True},  # a bool is not an int here
        {"driver": "gmail", "url_key": _GMAIL_URL, "duplicates": "2"},  # not an int
        {"driver": "gmail", "url_key": _GMAIL_URL, "duplicates": -1},  # a count is never negative
        {"driver": "gmail", "url_key": "https://evil.example.com/"},  # not the driver's page host at all
        {"driver": "gmail", "url_key": _GMAIL_URL, "last_error": "x" * 500},  # free text beyond the cap
    ],
)
def test_invalid_report_is_rejected_and_records_nothing(app: BentoApp, bad: dict) -> None:
    assert app.handle("POST", "/api/sources/health", None, json.dumps(bad).encode()).status == 400
    assert json.loads(app.handle("GET", "/api/sources/health", None, b"").body)["health"] == []


def _health_row(app: BentoApp, account: str) -> dict:
    rows = json.loads(app.handle("GET", "/api/sources/health", None, b"").body)["health"]
    return next(r for r in rows if r["account"] == account)


def test_ingest_stamps_read_and_store_on_the_account_health(app: BentoApp) -> None:
    # A completed ingest that lands a row stamps both last_read_at and last_stored_at for the account.
    _approve_gmail(app._store, "you@example.com")
    msg = {
        "source": "gmail",
        "source_message_id": "g1",
        "subject": "hi",
        "from_address": "sender@example.com",
        "snippet": "x",
    }
    body = json.dumps({"account": "you@example.com", "messages": [msg]}).encode()
    assert json.loads(app.handle("POST", "/api/ingest", None, body).body)["stored"] >= 1
    row = _health_row(app, "you@example.com")
    assert row["last_read_at"]
    assert row["last_stored_at"]


def test_inbox_truth_stamps_a_read_that_stores_nothing(app: BentoApp) -> None:
    # Inbox-truth is a read that sets membership but never stores rows: last_read_at is stamped,
    # last_stored_at stays empty.
    _approve_gmail(app._store, "you@example.com")
    body = json.dumps(
        {"account": "you@example.com", "source": "gmail", "ids": [], "places": {}, "removals": False}
    ).encode()
    assert app.handle("POST", "/api/inbox-truth", None, body).status == 200
    row = _health_row(app, "you@example.com")
    assert row["last_read_at"]
    assert row["last_stored_at"] == ""


# ---- open bookkeeping on the report (a2849 S9b-srv) ---------------------------------------------


def test_report_carries_open_bookkeeping(app: BentoApp) -> None:
    # A report folds its auto-open state into the same (driver, url_key) row that carries tab state,
    # and the view surfaces all three columns.
    report = {
        "driver": "gmail",
        "url_key": _GMAIL_URL,
        "account": "you@example.com",
        "tab_state": "absent",
        "open_attempts": 3,
        "open_state": "waiting",
        "next_open_at": "2026-12-31T00:05:00+00:00",
    }
    assert app.handle("POST", "/api/sources/health", None, json.dumps(report).encode()).status == 200
    row = _health_row(app, "you@example.com")
    assert row["open_attempts"] == 3
    assert row["open_state"] == "waiting"
    assert row["next_open_at"] == "2026-12-31T00:05:00+00:00"


@pytest.mark.parametrize(
    "bad",
    [
        {"driver": "gmail", "url_key": _GMAIL_URL, "open_state": "whatever"},  # not a known open state
        {"driver": "gmail", "url_key": _GMAIL_URL, "open_attempts": -1},  # a count is never negative
        {"driver": "gmail", "url_key": _GMAIL_URL, "open_attempts": True},  # a bool is not an int here
        {"driver": "gmail", "url_key": _GMAIL_URL, "next_open_at": 5},  # not a string
        {"driver": "gmail", "url_key": _GMAIL_URL, "next_open_at": "x" * 50},  # beyond the cap
    ],
)
def test_bad_open_bookkeeping_is_rejected(app: BentoApp, bad: dict) -> None:
    assert app.handle("POST", "/api/sources/health", None, json.dumps(bad).encode()).status == 400
    assert json.loads(app.handle("GET", "/api/sources/health", None, b"").body)["health"] == []


# ---- the control endpoint and its one-shot (a2849 S9b-srv) --------------------------------------


def _control(app: BentoApp, account_id: object, action: str) -> object:
    return app.handle("POST", f"/api/sources/{account_id}/control", None, json.dumps({"action": action}).encode())


def _wait(app: BentoApp) -> dict:
    # Answer the long-poll at once instead of parking it, matching how the sync-wait tests drive it.
    app._drain_on_connect = True
    return json.loads(app.handle("GET", "/api/sync/wait", "https://mail.google.com", b"").body)


def test_allowed_control_parks_a_one_shot(app: BentoApp) -> None:
    _approve_gmail(app._store, "you@example.com")
    account_id = app._store.get_account("you@example.com").id
    r = _control(app, account_id, "read_now")
    assert r.status == 200
    assert json.loads(r.body) == {"ok": True}
    # A control that was never allowed never parks: a refused wake leaves the queue empty.
    assert _wait(app)["control"] == [
        {"account": "you@example.com", "driver": "gmail", "url_key": _GMAIL_URL, "action": "read_now"}
    ]
    # The long-poll hands a parked control over exactly once; a second poll's list is empty.
    assert _wait(app)["control"] == []


def test_wake_is_forbidden_for_messages(app: BentoApp) -> None:
    # Google Messages is reattach-only and never reloaded, so wake is refused with a reason (409).
    app._store.upsert_account("messages", "msgs@example.com")
    account_id = app._store.get_account("msgs@example.com").id
    r = _control(app, account_id, "wake")
    assert r.status == 409
    assert json.loads(r.body)["error"]  # a terse reason string
    assert _wait(app)["control"] == []  # the refusal parked nothing


def test_open_tab_and_close_duplicates_forbidden_for_messages(app: BentoApp) -> None:
    # Defense in depth: Google Messages is reattach-only and never opened by Bento, so the server
    # refuses open_tab AND close_duplicates with a reason (409) even if the UI greying were bypassed.
    app._store.upsert_account("messages", "msgs@example.com")
    account_id = app._store.get_account("msgs@example.com").id
    for action in ("open_tab", "close_duplicates"):
        r = _control(app, account_id, action)
        assert r.status == 409, action
        assert json.loads(r.body)["error"], action  # a terse reason string
    assert _wait(app)["control"] == []  # neither refusal parked anything


def test_open_tab_refused_while_learning_url(app: BentoApp) -> None:
    # A gmail account whose url is still '' is not opened: Bento does not know its page yet.
    app._store.upsert_account("gmail", "you@example.com")
    app._store.update_account(app._store.get_account("you@example.com").id, status="approved", enabled=True)
    account_id = app._store.get_account("you@example.com").id
    r = _control(app, account_id, "open_tab")
    assert r.status == 409
    assert "learning its URL" in json.loads(r.body)["error"]


def test_open_tab_resets_the_open_backoff(app: BentoApp) -> None:
    _approve_gmail(app._store, "you@example.com")
    account_id = app._store.get_account("you@example.com").id
    # Pre-seed a source that has given up opening.
    app._store._conn.execute(
        "INSERT INTO source_health (driver, url_key, open_state, open_attempts) VALUES ('gmail', ?, 'gave_up', 5)",
        (_GMAIL_URL,),
    )
    app._store._conn.commit()
    assert _control(app, account_id, "open_tab").status == 200
    health = json.loads(app.handle("GET", "/api/sources/health", None, b"").body)["health"]
    gmail = next(r for r in health if r["driver"] == "gmail")
    assert gmail["open_state"] == "idle"
    assert gmail["open_attempts"] == 0


def test_unknown_control_and_unknown_account(app: BentoApp) -> None:
    _approve_gmail(app._store, "you@example.com")
    account_id = app._store.get_account("you@example.com").id
    assert _control(app, account_id, "do_a_barrel_roll").status == 400
    assert _control(app, 999999, "read_now").status == 404
    assert _control(app, "not-a-number", "read_now").status == 404


def test_newest_control_per_account_replaces_the_old(app: BentoApp) -> None:
    # One account holds one pending control: a later control replaces the earlier, so the queue
    # cannot grow and the extension always sees the newest intent.
    _approve_gmail(app._store, "you@example.com")
    account_id = app._store.get_account("you@example.com").id
    _control(app, account_id, "read_now")
    _control(app, account_id, "reattach")
    assert len(app._pending_controls) == 1
    controls = _wait(app)["control"]
    assert [c["action"] for c in controls] == ["reattach"]


def test_queue_is_bounded_while_the_extension_is_away(app: BentoApp) -> None:
    # A client that keeps pressing while nothing drains the queue cannot grow it without end: one
    # entry per account, so distinct accounts add up but repeats for one account do not.
    _approve_gmail(app._store, "a@example.com")
    _approve_gmail(app._store, "b@example.com")
    a_id = app._store.get_account("a@example.com").id
    for _ in range(50):
        _control(app, a_id, "read_now")
    assert len(app._pending_controls) == 1
    _control(app, app._store.get_account("b@example.com").id, "read_now")
    assert len(app._pending_controls) == 2


def test_a_control_past_its_ttl_is_dropped(app: BentoApp) -> None:
    # A control the extension never collected ages out: an old parked_at is pruned, not handed over.
    _approve_gmail(app._store, "you@example.com")
    account_id = app._store.get_account("you@example.com").id
    _control(app, account_id, "read_now")
    app._pending_controls["you@example.com"]["parked_at"] = time.monotonic() - 10_000
    assert _wait(app)["control"] == []
    assert app._pending_controls == {}
