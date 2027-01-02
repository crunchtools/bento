# SPDX-License-Identifier: AGPL-3.0-or-later
"""The people-search API (src/bento/webserver/_people.py): submit, hand-out, report, view.

Drives BentoApp.handle(...) as a pure router, matching tests/test_webserver.py's harness. Asserts
the behaviour read off _people.py: request validation, per-account capability, the queued/running/done
and stale lifecycle, the bounded in-memory store's eviction, and the _person sanitiser.
"""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path

import pytest

from bento.store import Store
from bento.webserver import BentoApp, _people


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
    # A Gmail account exists but cannot look people up (no picker_people_search); the people tests add
    # a Slack/LinkedIn account when they need a capable one.
    store.upsert_account("gmail", "you@example.com")
    store.update_account(store.get_account("you@example.com").id, status="approved", enabled=True)
    return BentoApp(store, web_dir=web, extension_dir=ext, version="9.9.9")


def _capable(app: BentoApp, kind: str = "slack", address: str = "workspace") -> str:
    """Register and approve an account whose source declares picker_people_search, and return its address."""
    store = app._store
    store.upsert_account(kind, address)
    store.update_account(store.get_account(address).id, status="approved", enabled=True)
    return address


def _submit(app: BentoApp, account: str, name: str, origin: str | None = None) -> tuple[int, dict]:
    r = app.handle("POST", "/api/people", origin, json.dumps({"account": account, "name": name}).encode())
    return r.status, json.loads(r.body)


def _pending(app: BentoApp) -> list[dict]:
    return json.loads(app.handle("GET", "/api/people/pending", None, b"").body)["searches"]


def _report(app: BentoApp, account: str, name: str, **more: object) -> tuple[int, dict]:
    body = json.dumps({"account": account, "name": name, **more}).encode()
    r = app.handle("POST", "/api/people/report", None, body)
    return r.status, json.loads(r.body)


def _view(app: BentoApp, account: str, name: str) -> tuple[int, dict]:
    r = app.handle("GET", f"/api/people?account={account}&name={name}", None, b"")
    return r.status, json.loads(r.body)


# ---- submit: request validation --------------------------------------------


def test_submit_rejects_non_json_and_non_object_body(app: BentoApp) -> None:
    assert app.handle("POST", "/api/people", None, b"{not json").status == 400
    assert app.handle("POST", "/api/people", None, b"[]").status == 400


@pytest.mark.parametrize(
    "payload",
    [
        {},  # neither field
        {"account": "workspace"},  # no name
        {"name": "Alex"},  # no account
        {"account": "workspace", "name": "   "},  # blank after strip
        {"account": "workspace", "name": 5},  # name not a string
        {"account": 1, "name": "Alex"},  # account not a string
    ],
)
def test_submit_requires_account_and_name(app: BentoApp, payload: dict) -> None:
    r = app.handle("POST", "/api/people", None, json.dumps(payload).encode())
    assert r.status == 400
    assert json.loads(r.body)["error"] == "account and name are required"


def test_submit_rejects_oversized_name(app: BentoApp) -> None:
    account = _capable(app)
    status, body = _submit(app, account, "A" * (_people._MAX_NAME_LEN + 1))
    assert status == 400
    assert body["error"] == "name is too long"
    # The name-length cap is checked before the account lookup, so it stands even for a name at the cap
    # that would otherwise queue.
    assert _submit(app, account, "A" * _people._MAX_NAME_LEN)[0] == 200


# ---- submit: per-account capability ----------------------------------------


def test_submit_unsupported_account_is_refused(app: BentoApp) -> None:
    # Gmail exists but has no picker_people_search; an account not in the store at all is likewise refused.
    status, body = _submit(app, "you@example.com", "Alex")
    assert status == 400
    assert body["error"] == "this account can't look people up"
    assert _submit(app, "ghost@example.com", "Alex") == (400, {"error": "this account can't look people up"})
    # Nothing was queued for a refused account.
    assert app._people_searches == {}


@pytest.mark.parametrize("kind", ["slack", "linkedin"])
def test_submit_supported_account_queues(app: BentoApp, kind: str) -> None:
    account = _capable(app, kind, address=kind)
    status, body = _submit(app, account, "  Alex Rivera  ")
    assert (status, body) == (200, {"queued": True})
    # The key stores the STRIPPED name; the search starts queued, empty, and tagged with the source id.
    held = app._people_searches[(account, "Alex Rivera")]
    assert held["state"] == "queued"
    assert held["source"] == kind
    assert held["people"] == [] and held["error"] == ""


def test_submit_cors_for_extension_origin(app: BentoApp) -> None:
    account = _capable(app)
    r = app.handle(
        "POST", "/api/people", "chrome-extension://abc", json.dumps({"account": account, "name": "Alex"}).encode()
    )
    assert r.extra_headers["Access-Control-Allow-Origin"] == "chrome-extension://abc"


# ---- pending: handed out once, marks running -------------------------------


def test_pending_hands_each_search_out_once_and_marks_it_running(app: BentoApp) -> None:
    account = _capable(app)
    _submit(app, account, "Alex")
    _submit(app, account, "Sam")
    handed = _pending(app)
    assert {(s["account"], s["name"]) for s in handed} == {(account, "Alex"), (account, "Sam")}
    # Flipped to running, so a second poll hands out nothing (the extension picks each up once).
    assert app._people_searches[(account, "Alex")]["state"] == "running"
    assert _pending(app) == []


# ---- view: pending and done response shapes --------------------------------


def test_view_unknown_search_is_404(app: BentoApp) -> None:
    status, body = _view(app, "workspace", "Nobody")
    assert status == 404
    assert body["error"] == "no such search"


def test_view_shape_while_pending_then_done(app: BentoApp) -> None:
    account = _capable(app)
    _submit(app, account, "Alex")
    status, pending = _view(app, account, "Alex")
    assert status == 200
    assert pending == {"done": False, "people": [], "error": ""}
    # Running is still "not done" from the viewer's side.
    _pending(app)
    assert _view(app, account, "Alex")[1]["done"] is False

    _report(app, account, "Alex", people=[{"id": "u1", "name": "Alex Rivera"}])
    status, done = _view(app, account, "Alex")
    assert status == 200
    assert set(done) == {"done", "people", "error"}
    assert done["done"] is True
    assert done["error"] == ""
    assert [p["name"] for p in done["people"]] == ["Alex Rivera"]


def test_view_matches_on_stripped_name(app: BentoApp) -> None:
    # submit keys on the stripped name; the view strips too, so the editor reads the search back by name.
    account = _capable(app)
    _submit(app, account, "  Alex  ")
    assert _view(app, account, "Alex")[0] == 200


# ---- lifecycle: reuse, done re-queue, stale --------------------------------


def test_resubmit_while_running_does_not_restart_it(app: BentoApp) -> None:
    # A fresh, in-flight search is reused: a re-submit must not bump it back to queued (and re-hand it out).
    account = _capable(app)
    _submit(app, account, "Alex")
    _pending(app)  # -> running
    assert _submit(app, account, "Alex") == (200, {"queued": True})
    assert app._people_searches[(account, "Alex")]["state"] == "running"
    assert _pending(app) == []  # still running, not re-handed-out


def test_resubmit_after_done_requeues(app: BentoApp) -> None:
    account = _capable(app)
    _submit(app, account, "Alex")
    _report(app, account, "Alex", people=[{"id": "u1", "name": "Alex Rivera"}])
    assert app._people_searches[(account, "Alex")]["state"] == "done"
    # Asking again for a finished search starts it over (the editor wants a fresh look).
    _submit(app, account, "Alex")
    held = app._people_searches[(account, "Alex")]
    assert held["state"] == "queued"
    assert held["people"] == []  # the done result was cleared
    assert [(s["account"], s["name"]) for s in _pending(app)] == [(account, "Alex")]


def test_stale_running_search_requeues(app: BentoApp) -> None:
    # A running search left unanswered past _STALE_S is started over on the next submit, so a dropped
    # hand-out (the tab closed) is not stuck running forever.
    account = _capable(app)
    _submit(app, account, "Alex")
    _pending(app)  # -> running
    app._people_searches[(account, "Alex")]["at"] = time.monotonic() - (_people._STALE_S + 10)
    _submit(app, account, "Alex")
    assert app._people_searches[(account, "Alex")]["state"] == "queued"
    assert [(s["account"], s["name"]) for s in _pending(app)] == [(account, "Alex")]


# ---- bounded store: eviction -----------------------------------------------


def test_store_is_bounded_and_evicts_the_oldest(app: BentoApp) -> None:
    account = _capable(app)
    total = _people._MAX_SEARCHES + 1
    for i in range(total):
        assert _submit(app, account, f"person{i}")[0] == 200
    assert len(app._people_searches) == _people._MAX_SEARCHES
    # The first one submitted is the oldest and has been dropped; the rest remain.
    assert _view(app, account, "person0")[0] == 404
    assert _view(app, account, "person1")[0] == 200
    assert _view(app, account, f"person{total - 1}")[0] == 200


# ---- report: sanitisation, caps, unknown, bad body -------------------------


def test_report_rejects_bad_body(app: BentoApp) -> None:
    assert app.handle("POST", "/api/people/report", None, b"{not json").status == 400
    assert app.handle("POST", "/api/people/report", None, b"[]").status == 400


def test_report_for_unknown_search_is_a_noop_ok(app: BentoApp) -> None:
    # A report whose (account, name) matches no live search is accepted but stored nowhere: a late
    # report for an evicted/expired search can't resurrect it.
    status, body = _report(app, "workspace", "Ghost", people=[{"id": "u1", "name": "X"}])
    assert (status, body) == (200, {"ok": True})
    assert app._people_searches == {}


def test_report_sanitises_and_drops_malformed_people_and_ids(app: BentoApp) -> None:
    account = _capable(app)
    _submit(app, account, "Alex")
    people = [
        {"id": "abc-123", "name": "  Alice  ", "headline": "Engineer", "connected": True},  # kept, trimmed
        "not-a-dict",  # dropped: not an object
        {"name": "Bob"},  # dropped: no id
        {"id": "has space", "name": "Carol"},  # dropped: id has a non-[\w-] char
        {"id": "a@b", "name": "Dave"},  # dropped: '@' not allowed in an id
        {"id": "x" * 101, "name": "Eve"},  # dropped: id longer than 100
        {"id": "u2", "name": "   "},  # dropped: name blank after strip
        {"id": "u3", "name": "Frank", "headline": 42},  # kept: headline coerced to a string
        {"id": "u4", "name": "Gwen", "connected": "true"},  # kept: connected only True for the bool
    ]
    _report(app, account, "Alex", people=people)
    found = app._people_searches[(account, "Alex")]["people"]
    assert [p["name"] for p in found] == ["Alice", "Frank", "Gwen"]
    alice, frank, gwen = found
    assert alice == {
        "name": "Alice",
        "headline": "Engineer",
        "connected": True,
        "thread_id": "slack:new:abc-123",  # prefixed with the SOURCE id, not the account address
    }
    assert frank["headline"] == "42"  # a non-string headline is coerced, not dropped
    assert frank["connected"] is False  # absent -> False
    assert gwen["connected"] is False  # "true" (a string) is not the bool True
    assert gwen["thread_id"] == "slack:new:u4"


def test_report_thread_id_uses_the_source_not_the_account(app: BentoApp) -> None:
    # The thread id a new message carries is prefixed with the source id, not the account address.
    account = _capable(app, "linkedin", address="li")
    _submit(app, account, "Alex")
    _report(app, account, "Alex", people=[{"id": "p1", "name": "Alex"}])
    assert app._people_searches[(account, "Alex")]["people"][0]["thread_id"] == "linkedin:new:p1"


def test_report_caps_people_and_field_lengths(app: BentoApp) -> None:
    account = _capable(app)
    _submit(app, account, "Alex")
    many = [{"id": f"u{i}", "name": f"Person {i}"} for i in range(_people._MAX_PEOPLE + 5)]
    _report(app, account, "Alex", people=many)
    assert len(app._people_searches[(account, "Alex")]["people"]) == _people._MAX_PEOPLE

    _submit(app, account, "Long")
    _report(
        app,
        account,
        "Long",
        people=[{"id": "u1", "name": "N" * 400, "headline": "H" * 400}],
        error="E" * 400,
    )
    held = app._people_searches[(account, "Long")]
    person = held["people"][0]
    assert len(person["name"]) == _people._MAX_FIELD_LEN
    assert len(person["headline"]) == _people._MAX_FIELD_LEN
    assert len(held["error"]) == _people._MAX_FIELD_LEN


def test_report_captures_error_and_replaces_people(app: BentoApp) -> None:
    account = _capable(app)
    _submit(app, account, "Alex")
    _report(app, account, "Alex", people=[{"id": "u1", "name": "Alex"}])
    # A later report with an error and no usable people clears the list and records the error; done stands.
    _report(app, account, "Alex", people="nope", error="rate limited")
    status, view = _view(app, account, "Alex")
    assert status == 200
    assert view == {"done": True, "people": [], "error": "rate limited"}


def test_new_people_verified_safe_under_concurrent_mutation(app: BentoApp) -> None:
    # new_people_verified iterates _people_searches on the send path while request handlers add, mutate and
    # evict it from their own threads. Unlocked, that raised "dictionary changed size during iteration" and
    # the send failed (gatehouse HIGH). Churn the dict from another thread while verifying in a tight loop.
    account = _capable(app)
    _submit(app, account, "target")
    _pending(app)
    _report(app, account, "target", people=[{"id": "ABC", "name": "Aud"}])
    assert app.new_people_verified(account, "slack", ["ABC"]) is True

    errors: list[Exception] = []
    stop = threading.Event()

    def churn() -> None:
        i = 0
        try:
            while not stop.is_set():
                i += 1
                name = f"name-{i}"  # a fresh key each time: grows the dict past _MAX_SEARCHES, forcing eviction
                _submit(app, account, name)
                _pending(app)  # flips queued -> running, iterating the dict
                _report(app, account, name, people=[{"id": f"P{i}", "name": "x"}])
        except Exception as exc:  # surface any raced failure to the asserting thread
            errors.append(exc)

    worker = threading.Thread(target=churn)
    worker.start()
    try:
        for _ in range(3000):
            # The send path's check must never raise while the dict is mutating under it.
            assert isinstance(app.new_people_verified(account, "slack", ["ABC"]), bool)
    finally:
        stop.set()
        worker.join(timeout=10)

    assert not errors, f"concurrent mutator raised: {errors[0]!r}"
    assert not worker.is_alive()
