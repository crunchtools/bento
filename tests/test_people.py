# SPDX-License-Identifier: AGPL-3.0-or-later
"""People search for a new message (a2869): the editor's question, the extension's answer, and the send it allows."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from bento.sources._contract import new_person_id
from bento.store import Store
from bento.webserver import BentoApp

PERSON = {"id": "ACoAdee", "name": "Dee Dunn", "headline": "Baker", "connected": True}


@pytest.fixture
def store() -> Store:
    held = Store(":memory:")
    held.upsert_account(address="linkedin", kind="linkedin")
    held.upsert_account(address="a@example.com", kind="gmail")
    return held


@pytest.fixture
def app(tmp_path: Path, store: Store) -> BentoApp:
    for name in ("web", "ext"):
        (tmp_path / name).mkdir()
    (tmp_path / "web" / "index.html").write_text("<html></html>", encoding="utf-8")
    (tmp_path / "ext" / "manifest.json").write_text("{}", encoding="utf-8")
    return BentoApp(store, web_dir=tmp_path / "web", extension_dir=tmp_path / "ext", version="9.9.9")


def _post(app: BentoApp, path: str, **body: object) -> tuple[int, dict]:
    r = app.handle("POST", path, None, json.dumps(body).encode())
    return r.status, json.loads(r.body)


def _get(app: BentoApp, path: str) -> dict:
    return json.loads(app.handle("GET", path, None, b"").body)


def test_a_search_is_handed_out_once_and_shows_who_was_found(app: BentoApp) -> None:
    view = "/api/people?account=linkedin&name=Dee%20Dunn"
    assert _post(app, "/api/people", account="linkedin", name=" Dee Dunn ") == (200, {"queued": True})
    assert _get(app, view) == {"done": False, "people": [], "error": ""}
    assert _get(app, "/api/people/pending") == {"searches": [{"account": "linkedin", "name": "Dee Dunn"}]}
    _post(app, "/api/people", account="linkedin", name="Dee Dunn")  # asked again while it runs: still one search
    assert _get(app, "/api/people/pending") == {"searches": []}
    junk = [{"id": "a/b", "name": "Bad Id"}, {"id": "ACoAx", "name": " "}, "text"]
    _post(app, "/api/people/report", account="linkedin", name="Dee Dunn", people=[PERSON, *junk], error="")
    shown = {"name": "Dee Dunn", "headline": "Baker", "connected": True, "thread_id": "linkedin:new:ACoAdee"}
    assert _get(app, view) == {"done": True, "people": [shown], "error": ""}
    _post(app, "/api/people", account="linkedin", name="Dee Dunn")  # once answered, asking again looks again
    assert len(_get(app, "/api/people/pending")["searches"]) == 1


def test_a_search_that_failed_says_why_and_an_unasked_answer_is_dropped(app: BentoApp) -> None:
    _post(app, "/api/people", account="linkedin", name="Dee")
    _post(app, "/api/people/report", account="linkedin", name="Dee", people=[], error="LinkedIn isn't open")
    assert _get(app, "/api/people?account=linkedin&name=Dee") == {
        "done": True,
        "people": [],
        "error": "LinkedIn isn't open",
    }
    _post(app, "/api/people/report", account="linkedin", name="Nobody", people=[PERSON])
    assert app.handle("GET", "/api/people?account=linkedin&name=Nobody", None, b"").status == 404


@pytest.mark.parametrize(
    ("account", "name"), [("linkedin", " "), ("linkedin", "x" * 101), ("a@example.com", "Dee"), ("nowhere", "Dee")]
)
def test_only_a_name_and_an_account_that_can_look_it_up_are_taken(app: BentoApp, account: str, name: str) -> None:
    assert _post(app, "/api/people", account=account, name=name)[0] == 400


def test_the_id_of_a_picked_person() -> None:
    assert new_person_id("linkedin:new:ACoA_d-1", "linkedin") == "ACoA_d-1"
    for other in ("linkedin:new:", "linkedin:new:a&b", "linkedin:2-abc==", "slack:new:x", ""):
        assert new_person_id(other, "linkedin") is None, other


@pytest.mark.parametrize(
    ("source", "kind", "thread_id", "queued"),
    [
        ("linkedin", "compose", "linkedin:new:ACoAdee", True),
        ("linkedin", "compose", "linkedin:new:", False),
        ("linkedin", "compose", "linkedin:2-stale==", False),
        ("linkedin", "forward", "linkedin:new:ACoAdee", False),
        ("messages", "compose", "messages:new:x", False),
    ],
)
def test_only_a_picked_person_may_be_sent_to_without_a_conversation(
    store: Store, source: str, kind: str, thread_id: str, *, queued: bool
) -> None:
    draft = store.create_draft(
        account="linkedin", source=source, kind=kind, thread_id=thread_id, to_addr="Dee Dunn", body="hi"
    )
    token = store.arm_draft(draft["id"])
    assert token
    sent = store.send_draft(draft["id"], token)
    assert sent is not None
    assert (sent.get("state") == "queued") is queued
