# SPDX-License-Identifier: AGPL-3.0-or-later
"""People search for a new message: the compose editor asks a service who carries a name, the extension
asks the service's own search in the open tab, and Scott picks the person from what it found.

Only for a source that declares ``picker_people_search`` (LinkedIn, Slack): many people share a name there, so a
typed name never sends by itself. What was found lives IN MEMORY only, bounded, and goes with the process.

No name, headline or typed query is ever logged: these are people, and Scott's own words (P1/P2).
"""

from __future__ import annotations

import re
import time
from typing import TYPE_CHECKING, cast

from bento.sources import SOURCES
from bento.sources._contract import new_person_id

from ._helpers import (
    Response,
    _json,
    _json_object_body,
    _str_param,
)

if TYPE_CHECKING:
    from ._protocol import AppProtocol

    _Base = AppProtocol
else:
    _Base = object

_MAX_NAME_LEN = 100
_MAX_FIELD_LEN = 300
_MAX_PEOPLE = 25
#: Searches remembered at once, oldest dropped first: the editor only reads the one it just asked for.
_MAX_SEARCHES = 50
#: How long a search may go unanswered before asking again starts it over: past the extension's own limit.
_STALE_S = 150.0
_PERSON_ID = re.compile(r"[\w-]{1,100}", re.ASCII)


class PeopleMixin(_Base):
    """Ask a service who has a name: submit, hand out to the extension, take its answer, show it."""

    def _search_request(self, body: bytes, origin: str | None) -> tuple[str, str, dict[str, object]] | Response:
        """Parse and validate a people-search POST body ``{account, name}`` -- the shared opening of
        _people_submit and _people_report. Returns ``(account, stripped name, parsed)`` or a 400 Response."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        account, name = parsed.get("account"), parsed.get("name")
        if not (isinstance(account, str) and isinstance(name, str) and name.strip()):
            return _json(400, {"error": "account and name are required"}, origin)
        if len(name) > _MAX_NAME_LEN:
            return _json(400, {"error": "name is too long"}, origin)
        return account, name.strip(), parsed

    def _people_submit(self, origin: str | None, body: bytes) -> Response:
        """POST /api/people: ``{account, name}`` -> have the extension look this name up at the service."""
        req = self._search_request(body, origin)
        if isinstance(req, Response):
            return req
        account, name, _parsed = req
        known = self._store.get_account(account)
        source = SOURCES.get(known.kind) if known is not None else None
        if source is None or not source.picker_people_search:
            return _json(400, {"error": "this account can't look people up"}, origin)
        key = (account, name)
        now = time.monotonic()
        with self._people_searches_lock:
            held = self._people_searches.get(key)
            if held is None or held["state"] == "done" or now - cast("float", held["at"]) > _STALE_S:
                self._people_searches.pop(key, None)  # re-added last, so the oldest is always first
                self._people_searches[key] = {
                    "state": "queued",
                    "source": source.id,
                    "people": [],
                    "error": "",
                    "at": now,
                }
                while len(self._people_searches) > _MAX_SEARCHES:
                    self._people_searches.pop(next(iter(self._people_searches)))
        self._sync.poke()
        return _json(200, {"queued": True}, origin)

    def _people_pending(self) -> Response:
        """GET /api/people/pending: the searches waiting for the extension, each handed out once."""
        waiting = []
        with self._people_searches_lock:
            for (account, name), search in self._people_searches.items():
                if search["state"] == "queued":
                    search["state"] = "running"
                    waiting.append({"account": account, "name": name})
        return _json(200, {"searches": waiting})

    def _people_report(self, origin: str | None, body: bytes) -> Response:
        """POST /api/people/report: ``{account, name, people: [{id, name, headline, connected}], error}``."""
        req = self._search_request(body, origin)
        if isinstance(req, Response):
            return req
        account, name, parsed = req
        key = (account, name)
        # Look up the search's source under the lock, then drop it: converting every reported person with
        # _person() is bounded work that must not hold the lock against the other handlers (gatehouse).
        with self._people_searches_lock:
            search = self._people_searches.get(key)
            source = str(search["source"]) if search is not None else None
        if source is None:
            return _json(200, {"ok": True}, origin)  # no live search: a late report resurrects nothing
        # Bound the list before processing, then sanitise outside the lock.
        raw = parsed.get("people")
        capped = raw[:_MAX_PEOPLE] if isinstance(raw, list) else []
        people = [person for item in capped if (person := self._person(item, source)) is not None]
        error = str(parsed.get("error") or "")[:_MAX_FIELD_LEN]
        # Re-take the lock only to store, and only if the search is still there.
        with self._people_searches_lock:
            search = self._people_searches.get(key)
            if search is not None:
                search["people"] = people
                search["error"] = error
                search["state"] = "done"
        return _json(200, {"ok": True}, origin)

    @staticmethod
    def _person(raw: object, source: str) -> dict[str, object] | None:
        """One person as the editor shows them, with the thread id a new message to them carries; None for
        anything without a usable id and name."""
        if not isinstance(raw, dict):
            return None
        pid, name = raw.get("id"), raw.get("name")
        if not (isinstance(pid, str) and _PERSON_ID.fullmatch(pid) and isinstance(name, str) and name.strip()):
            return None
        return {
            "name": name.strip()[:_MAX_FIELD_LEN],
            "headline": str(raw.get("headline") or "").strip()[:_MAX_FIELD_LEN],
            "connected": raw.get("connected") is True,
            "thread_id": f"{source}:new:{pid}",
        }

    def _people_view(self, query: dict[str, list[str]]) -> Response:
        """GET /api/people?account=&name=: how that search stands: ``{done, people, error}``."""
        key = (_str_param(query, "account", ""), _str_param(query, "name", "").strip())
        with self._people_searches_lock:
            search = self._people_searches.get(key)
            if search is None:
                return _json(404, {"error": "no such search"})
            # Snapshot under the lock so the response isn't built from a list a concurrent report is replacing.
            view = {
                "done": search["state"] == "done",
                "people": list(cast("list[object]", search["people"])),
                "error": search["error"],
            }
        return _json(200, view)

    def new_people_verified(self, account: str, source_id: str, ids: list[str]) -> bool:
        """True when every id in ``ids`` was returned by one of ``account``'s own people searches for
        ``source_id``. The single send path calls this so a new-person send goes only to someone the
        service's search actually showed, never to a forged or guessed profile id (gatehouse).

        Snapshots the matching ids under the lock -- request handlers add, mutate and evict _people_searches
        from their own threads, so iterating it unlocked raced ("dictionary changed size during iteration")
        and failed the send -- then checks membership outside it."""
        found: set[str] = set()
        with self._people_searches_lock:
            for (acct, _name), search in self._people_searches.items():
                if acct == account and str(search["source"]) == source_id:
                    for person in list(cast("list[dict[str, object]]", search["people"])):
                        pid = new_person_id(str(person.get("thread_id", "")), source_id)
                        if pid is not None:
                            found.add(pid)
        return bool(ids) and all(pid in found for pid in ids)
