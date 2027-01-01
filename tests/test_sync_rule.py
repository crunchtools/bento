# SPDX-License-Identifier: AGPL-3.0-or-later
"""What Scott does in Bento stands until the site, in a read that began after it landed there, shows it (a2985).

``SyncRule`` plays Scott, the browser and a site against each other in any order Hypothesis can think of. The site is
slow to show its own changes, its reads arrive late, out of order or never, clicks get lost or refused, somebody changes
things there by hand, and new messages come in. Through all of it:

1. Nothing Scott did is undone while it is unconfirmed.
2. A read that began before his change landed changes nothing he did, however late it arrives.
3. A read of another view than the inbox, or one that leaves a field out, changes nothing at all.
4. Once the site has confirmed a change, the next read that says otherwise undoes it, with no new message.
5. Once it is quiet, Bento shows what the site has.
6. A Google Messages list read that began before his archive landed never brings the chat back, not even with a text
   that is newer than the archive.
"""

from __future__ import annotations

import json
import sqlite3
import time
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import ClassVar

import pytest
from hypothesis import HealthCheck, settings
from hypothesis import strategies as st
from hypothesis.stateful import RuleBasedStateMachine, initialize, precondition, rule, run_state_machine_as_test

from bento.store import Store
from bento.store.intents import read_began
from bento.webserver import BentoApp
from bento.webserver._helpers import _read_began_at

_ME = "you@example.com"
_SOURCES = ("gmail", "slack", "messenger", "messages", "linkedin")
_FIELD = {"archive": "inbox", "unarchive": "inbox", "read": "unread", "unread": "unread"}
_BACK = {"archive": "unarchive", "unarchive": "archive", "read": "unread", "unread": "read"}
_VALUE = {"archive": False, "unarchive": True, "read": False, "unread": True}


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="microseconds")


@dataclass(frozen=True)
class Shown:
    """One conversation as the site has it, or as a view of it shows it."""

    inbox: bool = True
    unread: bool = False
    messages: tuple[str, ...] = ()


@dataclass(frozen=True)
class Look:
    """One read of the site: when it began, and what it saw."""

    began: str
    shown: Shown


@dataclass
class Press:
    """The latest thing Scott did about one field."""

    id: int
    value: bool
    landed: str = ""
    confirmed: str = ""


@dataclass
class Site:
    """A site with one conversation that matters, and another that never changes."""

    store: Store
    source: str
    truth: Shown = Shown()
    shown: Shown = Shown()
    presses: dict[str, Press] = field(default_factory=dict)
    sent: list[dict[str, object]] = field(default_factory=list)
    #: The seconds ``an_hour_passes`` has let go by, now and when each message came in.
    passed: float = 0
    passed_then: dict[str, float] = field(default_factory=dict)

    def __post_init__(self) -> None:
        self.account = _ME if self.source == "gmail" else self.source
        self.app = BentoApp(self.store, web_dir=Path("/nonexistent"), extension_dir=Path("/nonexistent"), version="0")
        self.store.upsert_account(self.source, self.account)
        for account in self.store.list_accounts("pending"):
            self.store.update_account(account.id, status="approved", enabled=True)
        self.cid = {"gmail": "18c1a2b3c4d5e6f7", "slack": "D4242"}.get(self.source, "4242")
        self.thread = f"{self.source}:{self.cid}"

    # --- the site -------------------------------------------------------------------------------------------------

    def message(self, seconds: float) -> None:
        time.sleep(0.002)  # two in one millisecond would share an id
        at = datetime.now(UTC) + timedelta(seconds=seconds)
        mid = f"{(int(at.timestamp() * 1000) << 20) + 7:016x}" if self.source == "gmail" else f"{at.timestamp():.6f}"
        self.passed_then[mid] = self.passed
        self.truth = Shown(inbox=True, unread=True, messages=(*self.truth.messages, mid))

    def said_at(self, mid: str) -> float:
        """The time the site shows on a message: as much longer ago as has gone by since."""
        at = (int(mid, 16) >> 20) / 1000 if self.source == "gmail" else float(mid)
        return at - (self.passed - self.passed_then[mid])

    # --- the extension --------------------------------------------------------------------------------------------

    def post(self, path: str, began: str, **fields: object) -> dict[str, object]:
        stamp = {"observed_at": began, "sent_at": _now()} if began else {}
        body = json.dumps({"account": self.account, "source": self.source, **fields, **stamp}).encode()
        answer = self.app.handle("POST", path, None, body)
        assert answer.status == 200
        return dict(json.loads(answer.body))

    def rows(self, shown: Shown, *, says_unread: bool = True) -> list[dict[str, object]]:
        """The conversation as the site's list draws it: Gmail each message, a chat its latest line."""
        each = self.source in ("gmail", "slack")
        drawn = [mid for mid in shown.messages if each or mid == shown.messages[-1]]
        return [
            {
                "source_message_id": mid if each else f"L{self.cid}_x",
                "source_thread_id": self.cid,
                "from_name": "Alex",
                "from_address": "alex@example.com",
                "to": "me",
                "subject": "Lunch",
                "snippet": f"message {mid}",
                "chip": "" if self.source == "gmail" else "DM",
                "ts": self.said_at(mid),
                **({"unread": shown.unread and mid == shown.messages[-1]} if says_unread else {}),
            }
            for mid in drawn
        ]

    def deliver(self, look: Look) -> None:
        shown, began = look.shown, look.began
        rows = self.rows(shown)
        if rows != self.sent or self.source in ("gmail", "slack"):  # a chat tab sends a line only when it changed
            answer = self.post("/api/ingest", began, messages=rows, view="")
            self.sent = [] if answer.get("again") else rows  # or when Bento asks for it again
        if self.source in ("messenger", "linkedin") and shown.inbox:  # what the list draws is added, whatever its age
            drawn = [row["source_message_id"] for row in self.rows(shown)]
            self.post("/api/inbox-truth", began, view="inbox", ids=drawn, removals=False)
        if self.source == "slack":
            sidebar = [{"cid": self.cid, "unread": shown.unread}]
            self.post("/api/slack-unread", began, rows=sidebar, complete=True)
        elif self.source == "messenger":
            listed = [*([self.cid] if shown.inbox else []), "1", "2"]
            self.post("/api/inbox-truth", began, view="inbox", authoritative_threads=listed, complete=True)
        elif self.source == "linkedin":
            places = {self.cid: "inbox" if shown.inbox else "away"}
            self.post("/api/inbox-truth", began, view="inbox", places=places, removals=False)
        else:
            mine = [row["source_message_id"] for row in self.rows(shown)] if shown.inbox else []
            floor = {"floor": 1} if self.source == "messages" else {}
            self.post("/api/inbox-truth", began, view="inbox", ids=[*mine, "ffff"], complete=True, **floor)

    # --- Bento ---------------------------------------------------------------------------------------------------

    def bento(self) -> Shown:
        rows = self.store._conn.execute(
            "SELECT MAX(in_inbox) AS inbox, MAX(unread) AS unread FROM messages WHERE thread_id = ?", (self.thread,)
        ).fetchone()
        return Shown(bool(rows["inbox"]), bool(rows["unread"]))

    def knows(self, mid: str) -> bool:
        words = f"message {mid}"
        found = self.store._conn.execute("SELECT 1 FROM messages WHERE snippet = ? LIMIT 1", (words,))
        return found.fetchone() is not None

    def an_hour_passes(self) -> None:
        """Move everything that has happened back by more than the wait for a confirmation."""

        def back(at: str) -> str:
            return (datetime.fromisoformat(at) - timedelta(minutes=61)).isoformat(timespec="microseconds") if at else ""

        conn = self.store._conn
        conn.create_function("back", 1, back)
        conn.execute(
            "UPDATE actions SET created_at = back(created_at), updated_at = back(updated_at),"
            " landed_at = back(landed_at), settled_at = back(settled_at), retry_after = back(retry_after)"
        )
        conn.execute(
            "UPDATE messages SET received_at = back(received_at), ts_utc = back(ts_utc),"
            " inbox_changed_at = back(inbox_changed_at), archived_at = back(archived_at)"
        )
        conn.commit()
        self.passed += 61 * 60
        self.sent = []  # by then a tab sends a line again, changed or not

    def compared(self, shown: Shown) -> dict[str, bool]:
        """What of ``shown`` Bento takes from this source: Slack's list says nothing about an archive."""
        fields = {"unread": shown.unread}
        return fields if self.source == "slack" else {**fields, "inbox": shown.inbox}


class SyncRule(RuleBasedStateMachine):
    source = ""
    reached: ClassVar[Counter[str]] = Counter()

    def __init__(self) -> None:
        super().__init__()
        self.store = Store(":memory:")
        mirror = {"enabled": True, "dry_run": False}
        self.store.update_settings({"messages_mirror": mirror, "messenger_mirror": mirror})
        self.site = Site(self.store, self.source)
        self.looks: list[Look] = []
        self.taken: list[tuple[int, str, int]] = []
        self.newest = ""  # when the latest read that has arrived began
        self.move: Press | None = None  # his latest archive or move back, whatever has come in since

    def teardown(self) -> None:
        """It goes quiet: everything waiting is done, the page catches up, and time passes."""
        try:
            for _ in range(4):
                self.hand_out()
                while self.taken:
                    action_id, action, turn = self.taken.pop(0)
                    self._apply(action)
                    self.store.complete_action(action_id, ok=True, turn=turn)
                self.site.shown = self.site.truth
                self.site.deliver(Look(_now(), self.site.shown))
                self.site.an_hour_passes()
            self.site.deliver(Look(_now(), self.site.shown))
            assert self.store.accounts_with_pending_actions() == []
            want, got = self.site.compared(self.site.truth), self.site.compared(self.site.bento())
            if self.source == "messenger" and got["unread"] and not want["inbox"]:
                want["inbox"] = got["inbox"]  # a list read never takes an unread chat out (reconcile_inbox_from_walk)
            assert got == want, f"quiet, but the site has {want} and Bento shows {got}"
        finally:
            self.store.close()

    @initialize()
    def a_conversation(self) -> None:
        self.site.message(-86400)
        self.site.truth = Shown(True, False, self.site.truth.messages)
        self.site.shown = self.site.truth
        self.site.deliver(Look(_now(), self.site.shown))
        assert self.site.bento() == Shown(inbox=self.site.bento().inbox, unread=False)

    # --- Scott ---------------------------------------------------------------------------------------------------

    @rule(action=st.sampled_from(["archive", "unarchive", "read", "unread"]))
    def press(self, action: str) -> None:
        if self.source == "slack" and _FIELD[action] == "inbox":
            return
        if self.site.compared(self.site.bento())[_FIELD[action]] == _VALUE[action]:
            return  # the button isn't there
        done = self.store.perform_action(action, self.site.thread)
        assert done is not None
        press = self.site.presses[_FIELD[action]] = Press(int(done["id"]), _VALUE[action])
        if _FIELD[action] == "inbox":
            self.move = press

    # --- the browser ---------------------------------------------------------------------------------------------

    @rule()
    def hand_out(self) -> None:
        self.store._conn.execute("UPDATE actions SET retry_after = ''")
        self.store._conn.commit()
        self.site.sent = []  # a tab that is given something to do sends its lines again
        for entry in self.store.pending_actions(self.site.account):
            self.taken.append((int(entry["id"]), str(entry["action"]), int(entry["turn"])))

    @rule(how=st.sampled_from(["does it", "does it", "does it", "loses it", "refuses"]))
    def click(self, how: str) -> None:
        """The oldest one handed out is tried. A lost click is reported as done, as the page looked fine."""
        if not self.taken:
            self.hand_out()
        if not self.taken:
            return
        action_id, action, turn = self.taken.pop(0)
        if how == "does it":
            self._apply(action)
        self.store.complete_action(action_id, ok=how != "refuses", error="no" if how == "refuses" else "", turn=turn)
        self._note_reports()

    def _apply(self, action: str) -> None:
        truth = self.site.truth
        inbox = _VALUE[action] if _FIELD[action] == "inbox" else truth.inbox
        unread = _VALUE[action] if _FIELD[action] == "unread" else truth.unread
        self.site.truth = Shown(inbox, unread, truth.messages)

    def _note_reports(self) -> None:
        if self.move is not None:  # its press may be gone from ``presses`` by now
            asked = "SELECT landed_at FROM actions WHERE id = ?"
            self.move.landed = str(self.store._conn.execute(asked, (self.move.id,)).fetchone()["landed_at"])
        for name, press in list(self.site.presses.items()):
            row = self.store._conn.execute("SELECT state, landed_at FROM actions WHERE id = ?", (press.id,)).fetchone()
            press.landed = str(row["landed_at"])
            if str(row["state"]) == "failed":
                del self.site.presses[name]

    # --- the site ------------------------------------------------------------------------------------------------

    @rule(heard=st.booleans())
    def the_page_catches_up(self, heard: bool) -> None:
        self.site.shown = self.site.truth
        if heard:
            self._arrives(Look(_now(), self.site.shown))

    @rule(action=st.sampled_from(["archive", "unarchive", "read", "unread"]), heard=st.booleans())
    def somebody_changes_it_there(self, action: str, heard: bool) -> None:
        self._apply(action)
        if heard:
            self.the_page_catches_up(heard=True)

    @rule()
    def a_message_comes_in(self) -> None:
        self.site.message(0)

    # --- reads ---------------------------------------------------------------------------------------------------

    @rule()
    def look(self) -> None:
        self.looks.append(Look(_now(), self.site.shown))

    @precondition(lambda self: self.looks)
    @rule(data=st.data())
    def a_read_is_lost(self, data: st.DataObject) -> None:
        self.looks.pop(data.draw(st.integers(0, len(self.looks) - 1)))

    @rule(data=st.data())
    def a_read_arrives(self, data: st.DataObject) -> None:
        """One of the reads on their way, in any order, or one begun just now."""
        which = data.draw(st.integers(0, len(self.looks)))
        self._arrives(self.looks.pop(which) if which < len(self.looks) else Look(_now(), self.site.shown))

    @rule(action=st.sampled_from(["archive", "unarchive", "read", "unread"]), then=st.integers(0, 2))
    def press_while_a_read_is_out(self, action: str, then: int) -> None:
        """The race itself: a read begins, he presses, the change lands, and the read arrives after it. Then, perhaps,
        the page shows the change, and somebody changes it back there."""
        look = Look(_now(), self.site.shown)
        self.press(action)
        self.click("does it")
        self._arrives(look)
        self._arrives(Look(_now(), self.site.shown))  # and the page still shows the old state
        if then:
            self.the_page_catches_up(heard=True)
        if then == 2:
            self.somebody_changes_it_there(_BACK[action], heard=True)
            self._arrives(look)

    def _arrives(self, look: Look) -> None:
        before = self.site.compared(self.site.bento())
        overtaken, self.newest = look.began < self.newest, max(look.began, self.newest)
        news = not self.site.knows(look.shown.messages[-1])
        self.site.deliver(look)
        after = self.site.compared(self.site.bento())
        shown = self.site.compared(look.shown)
        move = self.move
        if self.source == "messages" and move is not None and not move.value and look.began <= move.landed:
            self.reached["news from before"] += news and look.shown.inbox
            assert after["inbox"] == before["inbox"], "a list read from before his archive landed moved the chat"
        for name, press in list(self.site.presses.items()):
            if news and shown[name]:
                del self.site.presses[name]  # a new message puts it back in the inbox, unread
                continue
            stale = not press.landed or look.began <= press.landed
            if shown[name] != press.value:  # the reads that used to undo it
                self.reached["stale" if stale else "after" if press.confirmed else "lagging"] += 1
            if stale:
                assert after[name] == before[name], f"a read from before the {name} landed changed it"
            elif shown[name] == press.value:
                press.confirmed = press.confirmed or _now()
            elif press.confirmed and not overtaken and not (name == "inbox" and self._stays_listed()):
                assert after[name] == shown[name], f"the site took his {name} back, and Bento doesn't show it"
            if not press.confirmed:
                assert after[name] == press.value, f"his {name} was undone before the site confirmed it"

    def _stays_listed(self) -> bool:
        """A Messenger list read never takes an unread chat out (reconcile_inbox_from_walk)."""
        return self.source == "messenger" and self.site.bento().unread

    @rule(view=st.sampled_from(["search", "archived", "requests"]), inbox=st.booleans(), unread=st.booleans())
    def a_read_of_another_view(self, view: str, inbox: bool, unread: bool) -> None:
        """The list column holds search results, say, and is taken for the inbox."""
        site, known = self.site, self.site.shown.messages[:1]
        before = site.bento()
        drawn = Shown(inbox, unread, known)
        if self.source in ("gmail", "slack"):  # a chat's list line is its latest, so an old one is no such read
            site.post("/api/ingest", _now(), messages=site.rows(drawn), view="search")
        ids = [row["source_message_id"] for row in site.rows(drawn)] if inbox else ["ffff"]
        site.post("/api/inbox-truth", _now(), view=view, ids=ids, complete=True, floor=1)
        listed = [site.cid] if inbox else ["1", "2"]
        site.post("/api/inbox-truth", _now(), view=view, authoritative_threads=listed, complete=True)
        places = {site.cid: "inbox" if inbox else "away"}
        site.post("/api/inbox-truth", _now(), view=view, places=places, removals=False)
        assert site.bento() == before

    @precondition(lambda self: self.site.knows(self.site.shown.messages[-1]))
    @rule()
    def a_bare_read(self) -> None:
        """The rows come without saying whether they are read."""
        before = self.site.bento()
        self.site.post("/api/ingest", _now(), messages=self.site.rows(self.site.shown, says_unread=False))
        assert self.site.bento() == before


class TextsSyncRule(SyncRule):
    """Google Messages, with one more race tried often."""

    @rule(late=st.booleans())
    def a_message_beats_his_archive_to_the_site(self, late: bool) -> None:
        """He archives, a message comes in, and a read lists it before the site has done the archive. The read arrives
        after that, and perhaps again once the site has shown the chat gone (a3014)."""
        self.press("archive")
        self.a_message_comes_in()
        self.site.shown = self.site.truth
        look = Look(_now(), self.site.shown)
        time.sleep(0.002)  # a read's start is only known to about a millisecond
        self.click("does it")
        self._arrives(look)
        if late:
            self.the_page_catches_up(heard=True)
            self._arrives(look)


@pytest.mark.parametrize("source", _SOURCES)
def test_what_scott_did_stands_until_the_site_confirms_it(source: str) -> None:
    """The same runs every time, so a push never fails by chance. Without ``derandomize`` each run tries new ones."""
    reached: Counter[str] = Counter()
    rules = TextsSyncRule if source == "messages" else SyncRule
    machine = type(f"SyncRule_{source}", (rules,), {"source": source, "reached": reached})
    run_state_machine_as_test(
        machine,
        settings=settings(
            max_examples=60,
            derandomize=True,
            database=None,
            stateful_step_count=30,
            deadline=None,
            suppress_health_check=[HealthCheck.too_slow, HealthCheck.filter_too_much],
        ),
    )
    races = ("stale", "lagging", "after", *(["news from before"] if source == "messages" else []))
    assert min(reached[kind] for kind in races) >= 5, f"too few of the races tried: {reached}"


# --- What happened live ----------------------------------------------------------------------------------------------


@pytest.fixture
def store() -> Iterator[Store]:
    made = Store(":memory:")
    mirror = {"enabled": True, "dry_run": False}
    made.update_settings({"messages_mirror": mirror, "messenger_mirror": mirror})
    yield made
    made.close()


def _known(store: Store, source: str, *, unread: bool = False) -> Site:
    site = Site(store, source)
    site.message(-86400)
    site.truth = site.shown = replace(site.truth, unread=unread)
    site.deliver(Look(_now(), site.shown))
    return site


def _lands(site: Site, action: str) -> None:
    done = site.store.perform_action(action, site.thread)
    assert done is not None
    [entry] = site.store.pending_actions(site.account)
    site.store.complete_action(int(done["id"]), ok=True, turn=int(str(entry["turn"])))


def test_a_slack_chat_marked_unread_does_not_flip_back(store: Store) -> None:
    """12:21:45 UTC on 2027-01-01: marked unread in Bento, and read again 20 seconds later, as Slack's sidebar still
    said read (a2984)."""
    site = _known(store, "slack")
    before = Look(_now(), site.shown)
    _lands(site, "unread")
    for look in (before, Look(_now(), site.shown), Look(_now(), site.shown)):
        site.deliver(look)
        assert site.bento().unread
    site.deliver(Look(_now(), replace(site.shown, unread=True)))  # the sidebar has caught up
    site.deliver(Look(_now(), site.shown))  # he reads it in Slack
    assert not site.bento().unread


@pytest.mark.parametrize("action", ["unread", "archive"])
@pytest.mark.parametrize("source", _SOURCES)
def test_only_a_read_begun_after_it_landed_confirms_or_undoes_it(store: Store, source: str, action: str) -> None:
    site = _known(store, source)
    name, value = _FIELD[action], _VALUE[action]
    if name not in site.compared(site.shown):
        return
    old, new = site.shown, replace(site.shown, **{name: value})
    agrees, disagrees = Look(_now(), new), Look(_now(), old)
    _lands(site, action)
    for look, why in (
        (agrees, "it was so before he pressed it, for all Bento knows"),
        (Look(_now(), old), "so this is the site lagging"),
        (Look(_now(), new), "and this confirms it"),
        (disagrees, "this one is late"),
    ):
        site.deliver(look)
        assert getattr(site.bento(), name) is value, why
    site.deliver(Look(_now(), old))
    assert getattr(site.bento(), name) is not value, "changed back at the site since"


@pytest.mark.parametrize("source", ["messages", "messenger", "linkedin"])
def test_a_list_line_read_earlier_and_heard_later_is_no_news(store: Store, source: str) -> None:
    site = _known(store, source)
    early = Look(_now(), site.shown)
    site.message(-60)
    site.deliver(Look(_now(), replace(site.truth, unread=False)))
    site.deliver(replace(early, shown=replace(early.shown, unread=True)))
    assert not site.bento().unread
    assert site.knows(site.truth.messages[-1])


def test_a_late_read_takes_nothing_out_of_the_gmail_inbox(store: Store) -> None:
    site = _known(store, "gmail")
    late = Look(_now(), replace(site.shown, inbox=False))
    _lands(site, "archive")
    site.deliver(Look(_now(), replace(site.shown, inbox=False)))  # confirmed
    site.deliver(Look(_now(), site.shown))  # and moved back in Gmail
    site.deliver(late)
    assert site.bento().inbox


def test_a_slack_message_after_he_read_the_chat_is_not_hidden_by_his_mark(store: Store) -> None:
    site = _known(store, "slack", unread=True)
    _lands(site, "read")
    site.message(1)
    site.deliver(Look(_now(), site.truth))
    assert site.bento().unread


def test_messenger_search_results_do_not_pass_for_the_chat_list(store: Store) -> None:
    """The results are drawn in the chat list's column. Read as the list, they took the chats they didn't name out of
    the inbox, and put archived ones back (a2979)."""
    site = _known(store, "messenger")
    site.post("/api/inbox-truth", _now(), view="search", authoritative_threads=["1", "2"], complete=True)
    assert site.bento().inbox
    _lands(site, "archive")
    site.deliver(Look(_now(), replace(site.shown, inbox=False)))  # Messenger confirms it
    hit = site.rows(site.shown)
    site.post("/api/ingest", _now(), messages=hit, view="search")
    for ids in ({"ids": [hit[0]["source_message_id"]], "removals": False}, {"authoritative_threads": [site.cid, "1"]}):
        site.post("/api/inbox-truth", _now(), view="search", complete=True, **ids)
    assert not site.bento().inbox


def test_his_gmail_reply_listed_bare_keeps_what_bento_knew_of_it(store: Store) -> None:
    """Gmail lists his new reply before it says who it went to, or whether it is read: what it leaves out is no news."""
    site = _known(store, "gmail")
    site.message(0)
    full = {
        **site.rows(site.truth)[-1],
        "from_name": "You",
        "from_address": _ME,
        "to": "alex@example.com",
        "body_text": "Noon works.",
        "unread": True,
    }
    site.post("/api/ingest", _now(), messages=[full])
    bare = {key: full[key] for key in ("source_message_id", "source_thread_id", "from_address")}
    known = (
        "SELECT from_name, from_address, to_line, subject, snippet, body_text, ts_utc, unread, in_inbox"
        " FROM messages WHERE message_id = ?"
    )
    before = tuple(store._conn.execute(known, (f"gmail:{full['source_message_id']}",)).fetchone())
    assert before[2] == "alex@example.com"
    assert before[7] == 1
    site.post("/api/ingest", _now(), messages=[bare])
    assert tuple(store._conn.execute(known, (f"gmail:{full['source_message_id']}",)).fetchone()) == before


def test_a_reaction_holds_until_a_read_shows_it(store: Store) -> None:
    site = _known(store, "messenger")
    bubble = {**site.rows(site.shown)[0], "source_message_id": f"M{site.cid}_b1", "reactions_read": True}

    def reads(began: str, *emoji: str) -> str:
        site.post("/api/ingest", began, messages=[{**bubble, "reactions": [{"emoji": e, "count": 1} for e in emoji]}])
        return str(store._conn.execute("SELECT reactions FROM messages WHERE message_id LIKE '%_b1'").fetchone()[0])

    reads(_now())
    done = store.queue_messenger_react(site.thread, str(bubble["source_message_id"]), "👍")
    assert done is not None
    [entry] = store.pending_actions(site.account)
    before = _now()
    store.complete_action(int(done["id"]), ok=True, turn=int(str(entry["turn"])))
    assert "👍" in reads(before)
    assert "👍" in reads(_now())  # Messenger doesn't draw it yet
    assert "👍" in reads(_now(), "👍")  # now it does
    assert "👍" in reads(before)  # a read from before still proves nothing
    assert "👍" not in reads(_now())  # he took it off in Messenger


# --- Changed at the site, with no new message (a3009) ----------------------------------------------------------------


@pytest.mark.parametrize("mirrored", [True, False])
@pytest.mark.parametrize("source", ["messenger", "messages"])
def test_a_chat_he_read_in_bento_and_marked_unread_at_the_site_is_unread(
    store: Store, source: str, mirrored: bool
) -> None:
    """Same line, same time: nothing tells it from a line that stayed bold, but that it was seen read in between."""
    store.update_settings({f"{source}_mirror": {"enabled": mirrored, "dry_run": False}})
    site = _known(store, source, unread=True)
    if mirrored:
        _lands(site, "read")
    else:
        store.perform_action("read", site.thread)
    site.deliver(Look(_now(), site.shown))  # still bold there
    assert not site.bento().unread
    site.deliver(Look(_now(), replace(site.shown, unread=False)))
    assert not site.bento().unread
    site.deliver(Look(_now(), site.shown))  # he marks it unread there
    assert site.bento().unread


def test_a_messenger_line_that_stays_bold_never_undoes_his_read(store: Store) -> None:
    """A group chat's line can stay bold for good after it was read (a2873), the hour's wait included. Once it has been
    seen read, however late, bold is news."""
    site = _known(store, "messenger", unread=True)
    _lands(site, "read")
    for _ in range(3):
        site.deliver(Look(_now(), site.shown))
        assert not site.bento().unread
        site.an_hour_passes()
    site.deliver(Look(_now(), replace(site.shown, unread=False)))
    site.deliver(Look(_now(), site.shown))
    assert site.bento().unread


@pytest.mark.parametrize("action", ["archive", "trash"])
def test_a_text_chat_moved_back_on_the_phone_is_back_in_the_inbox(store: Store, action: str) -> None:
    site = _known(store, "messages")
    lagging = Look(_now(), site.shown)
    _lands(site, action)
    late = Look(_now(), site.shown)
    site.deliver(lagging)
    site.deliver(Look(_now(), site.shown))  # the page still lists it
    assert not site.bento().inbox
    site.deliver(Look(_now(), replace(site.shown, inbox=False)))  # now it doesn't
    for old in (lagging, late):
        site.deliver(old)
        assert not site.bento().inbox, "a read from before it was seen gone says nothing"
    drawn = [row["source_message_id"] for row in site.rows(site.shown)]
    site.post("/api/inbox-truth", _now(), view="inbox", ids=drawn, removals=False)  # unarchived on his phone
    assert site.bento().inbox
    stamps = "SELECT COUNT(*) FROM messages WHERE archived_at <> ''"
    assert store._conn.execute(stamps).fetchone()[0] == 0
    trashed = "SELECT COUNT(*) FROM message_labels JOIN labels ON labels.id = label_id WHERE path = 'Trash'"
    assert store._conn.execute(trashed).fetchone()[0] == 0


@pytest.mark.parametrize("to_himself", [False, True])
@pytest.mark.parametrize("action", ["archive", "trash"])
def test_a_list_read_from_before_the_archive_landed_does_not_bring_the_chat_back(
    store: Store, monkeypatch: pytest.MonkeyPatch, action: str, to_himself: bool
) -> None:
    """A text came after he pressed archive and before Google Messages did it, so it went away with the chat. The list
    read in between arrived last, and put the chat back: the text is newer than the archive (a3014)."""
    site = _known(store, "messages")
    drawn = site.rows
    if to_himself:  # his notes to himself come in by another way: the line itself, not the list
        mine = {"from_name": "You", "from_address": "self", "to": "me"}
        monkeypatch.setattr(site, "rows", lambda shown, **how: [{**row, **mine} for row in drawn(shown, **how)])
        site.deliver(Look(_now(), site.shown))
    done = store.perform_action(action, site.thread)
    assert done is not None
    [entry] = store.pending_actions(site.account)
    site.message(0)
    between = Look(_now(), site.truth)
    time.sleep(0.005)  # a read's start is only known to about a millisecond, so leave more than that before it lands
    store.complete_action(int(done["id"]), ok=True, turn=int(str(entry["turn"])))
    site.deliver(between)
    assert site.knows(site.truth.messages[-1]), "the text itself is kept"
    assert not site.bento().inbox
    site.deliver(Look(_now(), replace(between.shown, inbox=False)))  # Google Messages shows it gone
    site.deliver(between)
    assert not site.bento().inbox
    site.deliver(Look(_now(), site.truth))  # and a read from after that lists it: it is back there
    assert site.bento().inbox


def test_a_text_that_comes_after_the_archive_landed_brings_the_chat_back(store: Store) -> None:
    site = _known(store, "messages")
    _lands(site, "archive")
    site.message(0)
    site.deliver(Look(_now(), site.truth))
    assert site.bento().inbox


def test_a_text_chat_archived_in_bento_alone_stays_archived(store: Store) -> None:
    """Google Messages never heard of this archive, so listing the chat says nothing, whatever it heard before."""
    site = _known(store, "messages")
    _lands(site, "archive")
    site.deliver(Look(_now(), replace(site.shown, inbox=False)))
    site.deliver(Look(_now(), site.shown))
    assert site.bento().inbox
    store.update_settings({"messages_mirror": {"enabled": False, "dry_run": False}})
    done = store.perform_action("archive", site.thread)
    assert done is not None
    assert done["state"] == "local"
    for _ in range(2):
        site.deliver(Look(_now(), site.shown))
        assert not site.bento().inbox
        site.an_hour_passes()


@pytest.mark.parametrize("action", ["archive", "trash"])
def test_mail_gmail_never_moved_comes_back_and_is_not_sent_again(store: Store, action: str) -> None:
    """Gmail said yes and did nothing. The first full read past the wait puts the mail back, so there was never
    anything left for a second try, which used to be written for this."""
    site = _known(store, "gmail")
    _lands(site, action)
    site.deliver(Look(_now(), site.shown))
    assert not site.bento().inbox
    site.an_hour_passes()
    site.deliver(Look(_now(), site.shown))
    assert site.bento().inbox
    assert store.pending_actions(site.account) == []


# --- When a read began -----------------------------------------------------------------------------------------------


def _ago(seconds: float) -> str:
    return (datetime.now(UTC) - timedelta(seconds=seconds)).isoformat()


@pytest.mark.parametrize(
    ("observed", "sent", "age"),
    [
        (30, 0, 30),
        (30, 10, 30),  # twenty seconds old when it was sent, and ten on the way
        (-3570, -3600, 30),  # the browser's clock is an hour ahead
        (-60, 0, 0),  # nothing is read in the future
    ],
)
def test_a_read_is_as_old_as_the_browser_says(observed: float, sent: float, age: float) -> None:
    began = _read_began_at({"observed_at": _ago(observed), "sent_at": _ago(sent)})
    assert abs((datetime.now(UTC) - datetime.fromisoformat(read_began(began))).total_seconds() - age) < 5


@pytest.mark.parametrize("stamp", [{}, {"observed_at": "soon", "sent_at": "later"}, {"observed_at": 5}])
def test_a_read_that_does_not_say_when_it_began_counts_as_an_old_one(store: Store, stamp: dict[str, object]) -> None:
    assert _read_began_at(stamp) is None
    site = _known(store, "slack")
    _lands(site, "unread")
    rows = [{"cid": site.cid, "unread": False}]
    for unread in (True, False):  # it can't confirm the mark either, so the next one doesn't undo it
        rows[0]["unread"] = unread
        site.post("/api/slack-unread", "", rows=rows, complete=True, **stamp)
    assert site.bento().unread


@pytest.mark.parametrize("source", ["messages", "messenger", "linkedin"])
def test_a_chat_tab_is_asked_for_a_line_again_until_the_mark_is_confirmed(store: Store, source: str) -> None:
    """A tab sends a line only when it changes, so one that came too early would be the last Bento heard of it."""
    site = _known(store, source, unread=True)

    def again(*, unread: bool) -> object:
        rows = site.rows(replace(site.shown, unread=unread))
        return site.post("/api/ingest", _now(), messages=rows).get("again")

    assert again(unread=True) is None
    done = store.perform_action("read", site.thread)
    assert done is not None
    assert again(unread=True) == [f"L{site.cid}_x"]
    [entry] = store.pending_actions(site.account)
    assert again(unread=False) == [f"L{site.cid}_x"]  # the page shows it before the tab has said it is done
    store.complete_action(int(done["id"]), ok=True, turn=int(str(entry["turn"])))
    assert again(unread=False) is None
    assert not site.bento().unread


def test_past_an_hour_the_site_wins_and_the_log_says_so(store: Store, caplog: pytest.LogCaptureFixture) -> None:
    site = _known(store, "slack")
    _lands(site, "unread")
    site.an_hour_passes()
    with caplog.at_level("WARNING", logger="bento.store"):
        for _ in range(2):
            site.deliver(Look(_now(), site.shown))
    assert not site.bento().unread
    assert [r.getMessage() for r in caplog.records] == ["action 1 (unread on slack) was never confirmed: the site wins"]


def test_what_was_done_before_landings_were_kept_waits_for_no_read(tmp_path: Path) -> None:
    path = tmp_path / "bento.db"
    store = Store(str(path))
    _lands(_known(store, "slack"), "unread")
    store.close()
    with sqlite3.connect(path) as old:
        old.execute("DROP INDEX idx_actions_unsettled")
        old.execute("ALTER TABLE actions DROP COLUMN landed_at")
        old.execute("ALTER TABLE actions DROP COLUMN settled_at")
    old.close()
    store = Store(str(path))
    row = store._conn.execute("SELECT landed_at, settled_at, updated_at FROM actions").fetchone()
    assert row["landed_at"] == row["settled_at"] == row["updated_at"] != ""
    assert store.set_slack_unread([("D4242", False)], observed_at=_now()) == (0, 1)
    store.close()
