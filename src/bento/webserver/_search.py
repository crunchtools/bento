# SPDX-License-Identifier: AGPL-3.0-or-later
"""Source-nameless phrase search: the web UI parks an exact-phrase search for an account, the
extension worker picks it up, runs it in the tab, and ingests the results as a normal batch.

The pending-search park (``self._search_requested``) is held IN MEMORY only and is transient:
it is a per-process ``{account: set(queries)}`` map, so a restart drops any not-yet-handed-out
search (the UI simply re-runs it) -- nothing is persisted, and the store schema is untouched.

No message text is logged. The query string is a search phrase Scott typed, so under the
constitution's P1/P2 it never reaches the server log -- these handlers log counts and account
addresses only, never the query itself.
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, cast

from bento.sources import SOURCES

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

#: Bounds on the in-memory pending-search park, so a worker that never polls cannot grow it without
#: limit. The park is transient and a dropped search is simply re-run from the UI, so going over a
#: bound is refused (``queued: False``) rather than evicting a waiting one.
_MAX_QUERY_LEN = 256
_MAX_PENDING_PER_ACCOUNT = 50
_MAX_PENDING_ACCOUNTS = 1000

#: Bound the transient per-query progress map, oldest query evicted first. The web UI polls the status
#: of its current query only, so a handful is plenty; a restart drops it and the UI re-polls.
_MAX_STATUS_QUERIES = 100

#: Why the worker could not search an account, as the web UI words it. Anything else a report says is
#: dropped, so no free text from a page reaches the status view.
_UNASKED_REASONS = frozenset({"busy", "no_tab", "asleep", "no_answer", "failed"})


#: Conversations named to the web UI for one account's search; the worker opens ten and lists a page of twenty.
_MAX_UNCHECKED = 50
_MAX_NAME_LEN = 120
_MAX_URL_LEN = 500


def _unchecked_of(reported: object, url_pattern: str) -> list[dict[str, str | bool]]:
    """The conversations a service lists as matches but Bento could not check, as ``{name, url, unread}``.

    They come from a page, so only a named one whose address is the service's own is kept: the UI links to it."""
    kept: list[dict[str, str | bool]] = []
    for each in reported if isinstance(reported, list) else []:
        name, url = (each.get("name"), each.get("url")) if isinstance(each, dict) else (None, None)
        if (
            isinstance(name, str)
            and name.strip()
            and isinstance(url, str)
            and len(url) <= _MAX_URL_LEN
            and re.match(url_pattern, url)
        ):
            kept.append({"name": name.strip()[:_MAX_NAME_LEN], "url": url, "unread": each.get("unread") is True})
    return kept[:_MAX_UNCHECKED]


class SearchMixin(_Base):
    """Source-nameless phrase search: submit into the in-memory park, hand out to the worker, report."""

    def _search_submit(self, origin: str | None, body: bytes) -> Response:
        """POST /api/search: ``{account, query}`` -> record the exact-phrase search in the in-memory
        park and wake the worker's long-poll. The query is Scott's phrase, so it is never logged (P1/P2)."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        account, query = parsed.get("account"), parsed.get("query")
        bad = (
            "account is required"
            if not (isinstance(account, str) and account.strip())
            else "query is required"
            if not (isinstance(query, str) and query.strip())
            else "query is too long"
            if len(query) > _MAX_QUERY_LEN
            else ""
        )
        if bad:
            return _json(400, {"error": bad}, origin)
        account, query = cast("str", account), cast("str", query)  # validated non-empty strings above
        return self._park_search(origin, account, query)

    def _park_search(self, origin: str | None, account: str, query: str) -> Response:
        """Record a validated phrase search in the park and wake the worker, bounded and coalesced.

        Coalesce a duplicate submit of a phrase this account is ALREADY searching (queued or running):
        keep the one in-flight run rather than starting a parallel one. Without this, a resubmit resets the
        status to queued and the earlier run's late ``done`` report then marks the new submission done, so
        the UI stops polling before the newer run reports (gatehouse r5112000231). A fresh run for the same
        phrase+account only starts once the previous one has settled (state ``done`` or ``unasked``, or never
        tracked) -- ``unasked`` in particular must resubmit, since the tab never actually ran it (a2923).
        """
        if (self._search_status.get(query, {}).get(account) or {}).get("state") in ("queued", "running"):
            return _json(200, {"queued": True}, origin)
        # Keep the park bounded, so a worker that never polls can't grow memory: a new phrase past an
        # account's cap -- or a brand-new account past the account cap -- is refused, not a waiting one.
        bucket = self._search_requested.get(account, set())
        if query not in bucket and (
            len(bucket) >= _MAX_PENDING_PER_ACCOUNT
            or (account not in self._search_requested and len(self._search_requested) >= _MAX_PENDING_ACCOUNTS)
        ):
            return _json(200, {"queued": False}, origin)
        self._search_requested.setdefault(account, set()).add(query)
        self._note_search(query, account, "queued")
        self._sync.poke()
        return _json(200, {"queued": True}, origin)

    def _note_search(self, query: str, account: str, state: str, found: int = 0) -> None:
        """Record where this account's search of ``query`` stands, for the status view. ``queued`` on
        submit, ``running`` when handed to the worker, ``done`` on the worker's report, ``unasked`` when the
        worker could not run it (a2923). Bounded: the oldest query is evicted once the map is full (it is
        transient progress, not a store)."""
        bucket = self._search_status.setdefault(query, {})
        was_present = account in bucket
        bucket[account] = {"state": state, "found": found}
        if not was_present:
            while len(self._search_status) > _MAX_STATUS_QUERIES:
                self._search_status.pop(next(iter(self._search_status)))

    def _mark_search(self, query: str, account: str, state: str, found: int | None = None) -> None:
        """Advance an account already tracked for ``query`` to ``state`` (and record ``found``), or do
        nothing when it is untracked -- a report whose submit the server never saw (e.g. before a
        restart) must not conjure a status row."""
        bucket = self._search_status.get(query)
        if not bucket or account not in bucket:
            return
        bucket[account]["state"] = state
        if found is not None:
            bucket[account]["found"] = found

    def _search_pending_accounts(self) -> Response:
        """GET /api/search/pending-accounts: the accounts with a pending phrase search, so the
        extension opens a tab only when there is a search to run."""
        accounts = [account for account, queries in self._search_requested.items() if queries]
        return _json(200, {"accounts": sorted(accounts)})

    def _search_pending(self, query: dict[str, list[str]]) -> Response:
        """GET /api/search/pending?account=NAME: the account's pending phrase searches, MARKED HANDED
        OUT by removing them from the park so they are never run twice."""
        account = _str_param(query, "account", "")
        if not account:
            return _json(400, {"error": "account is required"})
        queries = self._search_requested.pop(account, set())
        for q in queries:
            self._mark_search(q, account, "running")
        return _json(200, {"searches": [{"query": q} for q in sorted(queries)]})

    def _search_report(self, origin: str | None, body: bytes) -> Response:
        """POST /api/search/report: ``{account, query, found, done}``, optionally ``asked``. The results
        are ingested separately via /api/ingest, so nothing is persisted or logged here; a ``done`` report
        only advances the in-memory status so the web UI can show this source finished and how many it found.

        ``asked: False`` (strictly the boolean) means the account was never searched, so it settles to
        ``unasked`` with nothing found, and the UI says so rather than an honest-looking "found nothing"
        (a2923). ``reason``, one of ``_UNASKED_REASONS``, rides along to the status so the UI can say why
        (a2927). A non-boolean ``asked``, or its absence (an older extension never sends it), is ignored and
        the report settles to ``done`` exactly as before.

        ``unchecked`` names the conversations the service lists as matches but the worker could not check, so
        "nothing found" is not claimed of them (a2968). Scott reads them in the status; they are never logged."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        account = parsed.get("account")
        query = parsed.get("query")
        found = parsed.get("found")
        if parsed.get("done") and isinstance(account, str) and isinstance(query, str):
            if parsed.get("asked") is False:
                self._mark_search(query, account, "unasked", 0)
                reason = parsed.get("reason")
                tracked = self._search_status.get(query, {}).get(account)
                if tracked and isinstance(reason, str) and reason in _UNASKED_REASONS:
                    tracked["reason"] = reason
            else:
                count = found if isinstance(found, int) and not isinstance(found, bool) else 0
                known, tracked = self._store.get_account(account), self._search_status.get(query, {}).get(account)
                descriptor = SOURCES.get(known.kind) if known else None
                unchecked = _unchecked_of(parsed.get("unchecked"), descriptor.url_pattern) if descriptor else []
                if tracked and unchecked:
                    tracked["unchecked"] = unchecked
                # Last: a page polling meanwhile stops at "done", and would say there are no older matches.
                self._mark_search(query, account, "done", count)
        return _json(200, {"ok": True}, origin)

    def _search_status_view(self, query: dict[str, list[str]]) -> Response:
        """GET /api/search/status?q=PHRASE: how each account's platform search of this exact phrase stands,
        so the web UI shows a per-source "searching…" state and a clear end. ``done`` is true once every
        account submitted for the phrase has settled -- reported ``done`` or ``unasked`` (the worker could not
        search it, a2923; ``reason`` says why when it told us) -- and trivially when none was, so the UI stops
        waiting either way."""
        q = _str_param(query, "q", "")
        bucket = self._search_status.get(q, {})
        accounts = [{"account": account, **status} for account, status in sorted(bucket.items())]
        done = all(status["state"] in ("done", "unasked") for status in bucket.values())
        return _json(200, {"accounts": accounts, "done": done})
