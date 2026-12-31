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

from typing import TYPE_CHECKING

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


class SearchMixin(_Base):
    """Source-nameless phrase search: submit into the in-memory park, hand out to the worker, report."""

    def _search_account_query(self, origin: str | None, body: bytes) -> Response | tuple[str, str]:
        """Parse a search POST body to its ``(account, query)`` strings, or a 400/parse Response. Shared
        by submit and report so both carry the same non-empty check; the query is never logged (P1/P2)."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        account = parsed.get("account")
        query = parsed.get("query")
        if not isinstance(account, str) or not account.strip():
            return _json(400, {"error": "account is required"}, origin)
        if not isinstance(query, str) or not query.strip():
            return _json(400, {"error": "query is required"}, origin)
        return account, query

    def _search_submit(self, origin: str | None, body: bytes) -> Response:
        """POST /api/search: ``{account, query}`` -> record the exact-phrase search in the in-memory
        park and wake the worker's long-poll."""
        got = self._search_account_query(origin, body)
        if isinstance(got, Response):
            return got
        account, query = got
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
        """POST /api/search/report: ``{account, query, found, done}`` -- an acknowledgement only; the
        actual results are ingested separately via /api/ingest, so there is nothing to persist here.
        Carries the same ``{account, query}`` check as submit; the query is never logged (P1/P2)."""
        got = self._search_account_query(origin, body)
        if isinstance(got, Response):
            return got
        return _json(200, {"ok": True}, origin)
