# SPDX-License-Identifier: AGPL-3.0-or-later
"""People search for a new message (a2869): the editor's question, the extension's answer, and the send it allows."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from bento.sources._contract import new_people_ids, new_person_id, new_phone_number
from bento.store import Store
from bento.webserver import BentoApp

PERSON = {"id": "ACoAdee", "name": "Dee Dunn", "headline": "Baker", "connected": True}


@pytest.fixture
def store() -> Store:
    held = Store(":memory:")
    held.upsert_account(address="linkedin", kind="linkedin")
    held.upsert_account(address="a@example.com", kind="gmail")
    held.upsert_account(address="E0GRID01", kind="slack")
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


def test_the_ids_of_a_picked_group() -> None:
    assert new_people_ids("linkedin:new:ACoAdee", "linkedin") == ["ACoAdee"]
    assert new_people_ids("linkedin:new:ACoAdee,ACoA_b-1", "linkedin") == ["ACoAdee", "ACoA_b-1"]
    for other in ("ACoAdee,", ",ACoAdee", "ACoAdee,ACoAdee", "ACoAdee,a&b", "ACoAdee, ACoAbob", ""):
        assert new_people_ids(f"linkedin:new:{other}", "linkedin") is None, other


@pytest.mark.parametrize(
    ("source", "kind", "thread_id", "queued"),
    [
        ("linkedin", "compose", "linkedin:new:ACoAdee", True),
        ("linkedin", "compose", "linkedin:new:ACoAdee,ACoAbob", True),
        ("linkedin", "compose", "linkedin:new:ACoAdee,ACoAdee", False),
        ("linkedin", "forward", "linkedin:new:ACoAdee,ACoAbob", False),
        ("linkedin", "compose", "linkedin:new:", False),
        ("linkedin", "compose", "linkedin:2-stale==", False),
        ("linkedin", "forward", "linkedin:new:ACoAdee", False),
        ("messages", "compose", "messages:new:x", False),
        ("messages", "compose", "messages:new:24273", False),
        ("messages", "compose", "messages:new:13305550123", True),
        ("messages", "forward", "messages:new:13305550123", False),
        ("slack", "compose", "slack:new:13305550123", False),
    ],
)
def test_only_a_picked_person_or_a_whole_number_may_be_sent_to_without_a_conversation(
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


def _compose_to(app: BentoApp, thread_id: str) -> tuple[int, dict]:
    """Write a new Slack message to ``thread_id`` the way the editor does, and press Send."""
    draft = _post(app, "/api/drafts", kind="compose", account="E0GRID01")[1]
    path = f"/api/drafts/{draft['id']}"
    app.handle("PATCH", path, None, json.dumps({"thread_id": thread_id, "to": "Dee Dunn"}).encode())
    body = {"account": "E0GRID01", "source": "slack", "to": "Dee Dunn", "body": "hi"}
    app.handle("PATCH", path, None, json.dumps(body).encode())
    return _post(app, f"{path}/send", token=_post(app, f"{path}/arm")[1]["token"])


def test_a_slack_message_goes_out_to_a_member_he_never_wrote_to(app: BentoApp, store: Store) -> None:
    """Picked from Slack's people search, with no conversation in Bento (a2941)."""
    assert _post(app, "/api/people", account="E0GRID01", name="Dee Dunn")[0] == 200
    dee = {"id": "U0DEE", "name": "Dee Dunn", "headline": "Baker", "connected": True}
    _post(app, "/api/people/report", account="E0GRID01", name="Dee Dunn", people=[dee], error="")
    [person] = _get(app, "/api/people?account=E0GRID01&name=Dee%20Dunn")["people"]
    assert person["thread_id"] == "slack:new:U0DEE"
    assert _compose_to(app, person["thread_id"])[0] == 200
    [send] = store.pending_sends("E0GRID01")
    # The person, and never a blank place: an older extension takes that as whatever Slack has open.
    assert (send["thread_id"], send["slack_channel"], send["slack_conv_id"]) == ("slack:new:U0DEE", "new:U0DEE", "")


@pytest.mark.parametrize("thread_id", ["slack:new:", "slack:new:U0DEE,U0BOB", "slack:new:a&b", "slack:D0STALE", ""])
def test_a_slack_message_to_nobody_in_particular_is_refused(app: BentoApp, store: Store, thread_id: str) -> None:
    assert _compose_to(app, thread_id)[0] != 200
    assert store.pending_sends("E0GRID01") == []


def test_the_number_behind_a_new_text() -> None:
    """The web sends the digits of the numbers both pages agree on, and only those are taken (a2911)."""
    for shown, number in json.loads((Path(__file__).parent / "js" / "phone-numbers.json").read_text(encoding="utf-8")):
        if number:
            assert new_phone_number(f"messages:new:{number[1:]}", "messages") == number, shown
    for other in ("messages:new:", "messages:new:24273", "messages:new:+13305550123", "messages:new:1330555012", "x"):
        assert new_phone_number(other, "messages") is None, other
