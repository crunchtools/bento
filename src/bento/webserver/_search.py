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

from typing import TYPE_CHECKING, cast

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


class SearchMixin(_Base):
    """Source-nameless phrase search: submit into the in-memory park, hand out to the worker, report."""

    def _search_submit(self, origin: str | None, body: bytes) -> Response:
        """POST /api/search: ``{account, query}`` -> record the exact-phrase search in the in-memory
        park and wake the worker's long-poll. The query is Scott's phrase, so it is never logged (P1/P2)."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        account = parsed.get("account")
        query = parsed.get("query")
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
        # Keep the park bounded, so a worker that never polls can't grow memory: a new phrase past an
        # account's cap -- or a brand-new account past the account cap -- is refused, not a waiting one.
        bucket = self._search_requested.get(account, set())
        over = len(bucket) >= _MAX_PENDING_PER_ACCOUNT or (
            account not in self._search_requested and len(self._search_requested) >= _MAX_PENDING_ACCOUNTS
        )
        if query not in bucket and over:
            return _json(200, {"queued": False}, origin)
        self._search_requested.setdefault(account, set()).add(query)
        self._sync.poke()
        return _json(200, {"queued": True}, origin)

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
        return _json(200, {"searches": [{"query": q} for q in sorted(queries)]})

    def _search_report(self, origin: str | None, body: bytes) -> Response:
        """POST /api/search/report: ``{account, query, found, done}`` -- an acknowledgement only. The
        results are ingested separately via /api/ingest, so there is nothing to persist or log here."""
        parsed = _json_object_body(body, origin)
        return parsed if isinstance(parsed, Response) else _json(200, {"ok": True}, origin)
