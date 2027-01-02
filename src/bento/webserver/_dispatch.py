# SPDX-License-Identifier: AGPL-3.0-or-later
"""The router: holds the store, the MCP server, the asset directories, and routes each request."""

from __future__ import annotations

import json
import secrets
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.parse import parse_qs, unquote, urlsplit

from bento.mcpserver import McpServer
from bento.store import (
    Store,
)
from bento.sync import SyncCoordinator

from ._constants import (
    _GATED_EXT_PATHS,
    _GATED_EXT_POST_PATHS,
    _HTTP_UPGRADE_REQUIRED,
    _PAGE_CHANNEL_ORIGINS,
    _PAGE_CHANNEL_PATHS,
    EXT_CONNECTED_WINDOW_SECONDS,
    STALE_HOLD_SECONDS,
    STATUS_ACCEPTED,
    log,
)
from ._helpers import (
    Response,
    _cors_headers,
    _json,
    _str_param,
)

if TYPE_CHECKING:
    from ._protocol import AppProtocol

    _Base = AppProtocol
else:
    _Base = object


class AppBase(_Base):
    """The router: holds the store, the MCP server, the asset directories, and routes each request."""

    def __init__(self, store: Store, *, web_dir: Path, extension_dir: Path, version: str) -> None:
        """Build the app over its backing state.

        ``store`` is the SQLite-backed message store every handler reads and writes (and the MCP
        server shares). ``web_dir`` is the directory of built web-UI assets served at ``/`` and
        ``/static/`` (resolved once, so ``_static`` can refuse paths that escape it). ``extension_dir``
        is the unpacked Chrome extension, zipped on the fly for ``/extension/bento-chrome.zip``.
        ``version`` is the running build's version: it is handed to the MCP server and is the version
        the served manifest is compared against to gate or reload a stale extension."""
        self._store = store
        self._version = version
        self._web_dir = web_dir.resolve()
        self._extension_dir = extension_dir
        self._mcp_server = McpServer(store, version=version)
        self._sync = SyncCoordinator()
        # What the browser extension last told us about itself, so Settings can flag a
        # stale extension and show when it last checked in. Set on each long-poll.
        self._ext_version = ""
        self._ext_checkin = None
        # A per-process id, new on every server start. The long-poll returns it so a content script can
        # tell when the server it is talking to has restarted -- which a DB wipe or a restore-from-backup
        # always entails -- and resync its whole view. Without this the client's in-memory "already sent"
        # de-dup cache would keep suppressing re-posts of rows the server lost, so a wiped source never
        # repopulated until the tab was reloaded by hand.
        self._boot_id = secrets.token_hex(8)
        # One-shot: a Settings "Reload extension" click sets this; the next long-poll returns
        # reload:true and consumes it, so the extension reloads itself.
        self._ext_reload_requested = False
        # One-shot: actions queued before a restart lost their poke with it, so the first long-poll
        # after startup returns sync:true at once and the extension drains them.
        self._drain_on_connect = bool(store.accounts_with_pending_actions())
        # And one still held for Undo goes out when its hold ends, as if there had been no restart.
        self._wake_for(store.dues())
        # One-shot sweep command: POST /api/sweep sets it ({"full": bool, "account": str}); the next
        # long-poll hands it to a content script, which relays it to the worker to run the sweep. Lets
        # the web UI's "Resync now" / Connectors -- and a curl from a dev seat -- trigger a sweep
        # on demand, instead of waiting for the alarm or a toolbar click.
        self._sweep_requested = None
        # In-memory pending phrase searches per account; transient like the sweep (a restart drops them).
        self._search_requested: dict[str, set[str]] = {}
        self._people_searches: dict[tuple[str, str], dict[str, object]] = {}  # (account, name) -> what was found
        # One lock around every read and write of _people_searches: request handlers run in their own
        # threads, so the send path's verify must not iterate it while a submit/report/evict mutates it.
        self._people_searches_lock = threading.Lock()
        # In-memory per-query search progress, so the web UI can show per-source status and a clear end
        # state: query -> {account: {"state": queued|running|done, "found": int}}. Transient like the park
        # above (a restart drops it; the UI falls back to re-polling the stored search). Never logged.
        self._search_status: dict[str, dict[str, dict[str, object]]] = {}
        self._messages_open_requested = ""  # one-shot like the sweep: the conversation to bring forward (a2819)
        # Messages of a just-opened conversation whose text is being fetched: message id -> what to fetch (a2978).
        # In memory only; the background backfill has them too.
        self._bodies_wanted: dict[str, dict[str, object]] = {}
        # One-shot controls for the extension (S9b), keyed by account so the queue stays bounded: at
        # most one pending control per account, each dropped after a TTL if never collected.
        self._pending_controls: dict[str, dict[str, object]] = {}
        # {version: last_seen_iso} for every extension build that has called in, so Settings can
        # show stale copies still polling and the gate can refuse them.
        self._ext_versions_seen = {}
        # The last request from a CURRENT (non-stale) extension build. Connection status reads
        # THIS, not the long-poll/426 paths: a current copy polling fine means "connected" even
        # while orphaned old copies are being held and refused at the 426 gate.
        self._ext_current_version = ""
        self._ext_current_checkin = None
        self._ext_current_checkin_mono = 0.0
        # Per-process id of the shipped web shell, computed once on first /sw.js request (re-derived
        # only if the cheap stat signature below changes). Keys the service worker's cache name so a
        # new deploy (new shell) always invalidates the old cache.
        self._build_id = None
        self._build_sig = None
        # The build-id handshake: the extension reports its build id on each long-poll and the server
        # tells it to reload until the reported id matches the id it serves. _ext_build is the last id
        # the extension reported (diagnostics only); the cache pair mirrors the shell pair above,
        # memoising the SERVED extension build id (re-derived only when the stat signature changes).
        self._ext_build = ""
        self._ext_build_id_cache = None
        self._ext_build_sig = None

    def handle(self, method: str, target: str, origin: str | None, body: bytes) -> Response:
        """Route one request to a response. Never raises; a bad request is a 4xx body."""
        response = self._route(method, target, origin, body)
        if origin in _PAGE_CHANNEL_ORIGINS and unquote(urlsplit(target).path) in _PAGE_CHANNEL_PATHS:
            response.extra_headers.update({"Access-Control-Allow-Origin": origin, "Vary": "Origin"})
        return response

    def _route(self, method: str, target: str, origin: str | None, body: bytes) -> Response:
        parts = urlsplit(target)
        path = unquote(parts.path)
        query = parse_qs(parts.query)
        try:
            if method == "OPTIONS":
                return Response(204, b"", "text/plain", _cors_headers(origin))
            # Record the extension version behind each request (the extension tags every call with
            # ?v=), so Settings can show which builds are live and the gate can refuse stale ones.
            # EXCLUDE /static/ asset requests: those carry ?v=<shell build id> as the SW cache-buster
            # (a2795 SW versioning), requested by the web page/worker and NEVER by the extension, so
            # counting them would show the build id in Settings as a phantom extra extension copy.
            version = _str_param(query, "v", "")
            if version and not path.startswith("/static/"):
                self._ext_versions_seen[version] = datetime.now(UTC).isoformat()
                # A current-version request is the heartbeat connection status reads from. Stamp it
                # here (before the gate), so it reflects the live copy regardless of which endpoint
                # it hit and regardless of what any held/refused stale copy is doing.
                served = self._served_ext_version()
                if served and version == served:
                    self._ext_current_version = version
                    self._ext_current_checkin = datetime.now(UTC).isoformat()
                    self._ext_current_checkin_mono = time.monotonic()
            # Stale-copy refusal: an extension older than the served build is turned away from the
            # extension endpoints with 426, so old logic (destructive sweeps, old reconcile) can't
            # act. The extension treats 426 as "reload yourself". /api/version stays open so an
            # outdated copy can still learn the current version. A refused long-poll is HELD for a
            # minute first: an orphaned content script can't upgrade itself and would otherwise re-poll
            # the instant it's refused. Everything else is refused at once: held, a few posts take all
            # six of Chrome's connections, and the check that would upgrade the extension waits behind them.
            if path in _GATED_EXT_PATHS or (method == "POST" and path in _GATED_EXT_POST_PATHS):
                outdated = self._outdated_response(version, origin)
                if outdated is not None:
                    if path == "/api/sync/wait":
                        time.sleep(STALE_HOLD_SECONDS)
                    return outdated
            routes: dict[str, Callable[[], Response]] = {
                "GET": lambda: self._get(path, query),
                "POST": lambda: self._post(path, origin, body),
                "PATCH": lambda: self._mutate("PATCH", path, origin, body),
                "DELETE": lambda: self._mutate("DELETE", path, origin, body),
            }
            route = routes.get(method)
            if route is None:
                return _json(405, {"error": "method not allowed"})
            return route()
        except Exception:  # a handler bug becomes a 500, never a crashed worker
            log.exception("unhandled error serving %s %s", method, path)
            return _json(500, {"error": "internal error"})

    def _outdated_response(self, version: str, origin: str | None) -> Response | None:
        """A 426 telling an extension whose version is not this build's to update, or None when it
        matches or reports no version. The gate compares the reported ?v= against Bento's own version
        (``_served_ext_version``), which the shipped extension shares, by EQUALITY: any copy that is not
        exactly this build's -- older OR newer -- is refused and self-reloads, so a deploy forces the
        reload even when it LOWERS the number (0.7.3 installed, 0.4.x served) and no mismatched copy
        acts (a2856). A call with no ?v= is not judged: the extension tags every call with its version,
        so a bare call is a probe, never a stale copy."""
        served = self._served_ext_version()
        if not version or not served:
            return None  # no version reported, or we can't tell -> don't block
        if version == served:
            return None  # exactly this build's version -> current
        return Response(
            _HTTP_UPGRADE_REQUIRED,
            json.dumps({"outdated": True, "current": served}).encode("utf-8"),
            "application/json",
            _cors_headers(origin),
        )

    def _ext_connected(self) -> bool:
        """Whether a current-version extension copy has checked in recently. Based on the newest
        current-version request (see _ext_current_checkin_mono), never on the long-poll/426 paths,
        so orphaned old copies being refused can't make a live install read as disconnected."""
        if not self._ext_current_checkin_mono:
            return False
        return (time.monotonic() - self._ext_current_checkin_mono) <= EXT_CONNECTED_WINDOW_SECONDS

    def _ext_versions_recent(self, seconds: float = EXT_CONNECTED_WINDOW_SECONDS) -> dict[str, str]:
        """The extension versions seen in the last ``seconds``, {version: last_seen_iso}. Lets
        Settings surface stale copies still polling. The window matches EXT_CONNECTED_WINDOW_SECONDS
        (the "connected" window), so a copy that STOPS checking in (e.g. an old build reloaded away by
        a self-update) ages out within ~2.5 min instead of lingering for 10, which made the
        "N extension copies active" warning persist long after the old copy was gone."""
        cutoff = (datetime.now(UTC) - timedelta(seconds=seconds)).isoformat()
        return {v: t for v, t in self._ext_versions_seen.items() if t >= cutoff}

    def _get(self, path: str, query: dict[str, list[str]]) -> Response:
        exact: dict[str, Callable[[], Response]] = {
            "/": self._index,
            # index.html must be served through _index from BOTH paths so its ?v=<build id> asset URLs are
            # stamped the same way (the SW precaches /static/index.html and the browser navigates to it): a raw
            # /static/index.html would carry the literal ?v=__BENTO_BUILD__ and its scripts would miss the
            # build-id-keyed precache offline, so a no-network reload painted the shell but no inbox (a2795).
            "/static/index.html": self._index,
            # The service worker must be reachable at the root so its scope is the whole app; the
            # client registers "/sw.js". /static/sw.js resolves to the same handler so neither path
            # serves the raw, un-versioned file.
            "/sw.js": self._service_worker,
            "/static/sw.js": self._service_worker,
            "/favicon.ico": self._favicon,
            "/healthz": self._health,
            "/api/status": self._status,
            "/api/version": self._api_version,
            "/api/sync": lambda: self._api_sync_delta(query),
            "/api/sync/wait": lambda: self._sync_wait(query),
            "/api/extension-info": self._extension_info,
            "/extension": self._extension_page,
            "/extension/": self._extension_page,
            "/extension/bento-chrome.zip": self._extension_zip,
            "/api/threads": lambda: self._api_threads(query),
            "/api/actions/pending": lambda: self._actions_pending(query),
            "/api/actions/pending-accounts": self._actions_pending_accounts,
            "/api/search/pending": lambda: self._search_pending(query),
            "/api/search/pending-accounts": self._search_pending_accounts,
            "/api/search/status": lambda: self._search_status_view(query),
            "/api/people": lambda: self._people_view(query),
            "/api/people/pending": self._people_pending,
            "/api/actions/failures": lambda: self._actions_failures(query),
            "/api/label-mirror/recent": lambda: self._label_mirror_recent(query),
            "/api/messages-mirror/recent": lambda: self._messages_mirror_recent(query),
            "/api/sends/pending": lambda: self._sends_pending(query),
            "/api/sends/pending-accounts": self._sends_pending_accounts,
            "/api/gmail-drafts/pending": lambda: _json(
                200, {"drafts": self._store.pending_gmail_drafts(_str_param(query, "account", ""))}
            ),
            "/api/gmail-drafts/pending-accounts": lambda: _json(
                200, {"accounts": self._store.accounts_with_pending_gmail_drafts()}
            ),
            "/api/sends/failures": lambda: self._sends_failures(query),
            "/api/gmail-labels/to-learn": lambda: self._gmail_labels_to_learn(query),
            "/api/bodies/pending": lambda: self._bodies_pending(query),
            "/api/bodies/pending-accounts": self._bodies_pending_accounts,
            "/api/bodies/want": lambda: self._bodies_waiting(query),
            "/api/bodies/wanted": self._bodies_wanted_pending,
            "/api/bodies/stats": self._bodies_stats,
            "/api/enumerate/pending": lambda: self._enumerate_pending(query),
            "/api/enumerate/pending-accounts": self._enumerate_pending_accounts,
            "/api/avatar": lambda: self._avatar(query),
            "/api/media": lambda: self._media(query),
            "/api/attachment": lambda: self._attachment(query),
            "/api/avatars/email-pending": self._email_avatars_pending,
            "/api/avatars/email-stats": self._email_avatars_stats,
            "/api/brief": self._brief_get,
            "/api/models": lambda: self._api_models(query),
            "/api/folders": self._api_folders,
            "/api/drafts": lambda: _json(200, {"drafts": self._store.list_drafts()}),
            "/api/messenger/recipients": lambda: self._messenger_recipients(query),
            "/api/recipients": lambda: self._recipients(query),
            "/api/accounts": self._api_accounts,
            "/api/labels": self._api_labels,
            "/api/settings": self._api_settings,
            "/api/sources": self._api_sources,
            "/api/sources/health": self._api_sources_health,
        }
        route = exact.get(path)
        if route is not None:
            return route()
        if path.startswith("/api/drafts/"):
            return self._draft_get(path[len("/api/drafts/") :])
        if path.startswith("/api/labels/") and path.endswith("/conversations"):
            return self._label_conversations(path)
        if path.startswith("/api/threads/"):
            return self._api_thread(path[len("/api/threads/") :], query)
        if path.startswith("/static/"):
            return self._static(path[len("/static/") :])
        return _json(404, {"error": "not found"})

    def _post(self, path: str, origin: str | None, body: bytes) -> Response:  # noqa: PLR0911 -- _post routes each POST path to its handler (one return per route)
        with_body: dict[str, Callable[[str | None, bytes], Response]] = {
            "/api/sweep": self._sweep,
            "/api/messages/open": self._messages_open,
            "/api/ingest": self._ingest,
            "/api/reconcile": self._reconcile,
            "/api/inbox-truth": self._inbox_truth,
            "/api/slack-unread": self._slack_unread,
            "/api/category-truth": self._category_truth,
            "/api/label-truth": self._label_truth,
            "/api/drafts-truth": self._drafts_truth,
            "/api/gmail-folders": self._gmail_folders,
            "/api/actions": self._actions_submit,
            "/api/actions/undo": self._actions_undo,
            "/api/search": self._search_submit,
            "/api/search/report": self._search_report,
            "/api/people": self._people_submit,
            "/api/people/report": self._people_report,
            "/api/messenger/react": self._react,
            "/api/actions/report": self._actions_report,
            "/api/bodies/want": self._bodies_want,
            "/api/bodies/report": self._bodies_report,
            "/api/enumerate/report": self._enumerate_report,
            "/api/avatars/email-report": self._email_avatars_report,
            "/api/slack-files": self._store_file,  # compat route name; the handler serves every FILE_SOURCES source
            "/api/brief": self._brief_generate,
            "/api/drafts": self._draft_create,
            "/api/sends/report": self._sends_report,
            "/api/gmail-drafts/report": self._gmail_drafts_report,
            "/api/gmail-labels/ids": self._gmail_label_ids,
            "/api/diag": self._diag,
            "/api/sources/health": self._api_sources_health_report,
            "/api/settings": self._settings_update,
            "/api/labels": self._label_create,
            "/api/snooze": self._snooze,
            "/api/newsletter-senders": self._newsletter_sender,
            "/mcp": self._mcp_endpoint,
        }
        without_body: dict[str, Callable[[str | None], Response]] = {
            "/api/sync": self._sync_request,
            "/api/sync/handled": self._sync_handled,
            "/api/extension/reload": self._extension_reload,
        }
        body_route = with_body.get(path)
        if body_route is not None:
            return body_route(origin, body)
        plain_route = without_body.get(path)
        if plain_route is not None:
            return plain_route(origin)
        if path.startswith("/api/messages/") and path.endswith("/labels"):
            return self._message_labels(path, origin, body)
        if path.startswith("/api/threads/") and path.endswith("/labels"):
            return self._thread_labels(path, origin, body)
        if path.startswith("/api/threads/") and path.endswith("/summarize"):
            return self._thread_summarize(path, origin)
        if path.startswith("/api/nuggets/"):
            return self._nugget_action(path[len("/api/nuggets/") :], origin)
        if path.startswith("/api/drafts/"):
            return self._draft_action(path[len("/api/drafts/") :], origin, body)
        if path.startswith("/api/sources/") and path.endswith("/control"):
            account_id = path[len("/api/sources/") : -len("/control")]
            return self._api_sources_control(account_id, origin, body)
        return _json(404, {"error": "not found"})

    def _draft_action(self, rest: str, origin: str | None, body: bytes) -> Response:
        """POST /api/drafts/<id>/ai, /arm, /send, /unqueue or /close."""
        draft_id, _, action = rest.partition("/")
        if action == "ai":
            return self._draft_ai(draft_id, origin)
        if action == "arm":
            return self._draft_arm(draft_id, origin, body)
        if action == "send":
            return self._draft_send(draft_id, origin, body)
        if action == "unqueue":
            draft_id_int = self._as_int(draft_id)
            draft = self._store.unqueue_draft(draft_id_int) if draft_id_int is not None else None
            return _json(200, draft, origin) if draft else _json(404, {"error": "no such draft"}, origin)
        if action == "close":
            return self._draft_close(draft_id, origin)
        return _json(404, {"error": "not found"}, origin)

    def _mutate(self, method: str, path: str, origin: str | None, body: bytes) -> Response:
        """Route PATCH and DELETE to the right handler by path. /api/labels/<id>,
        /api/accounts/<id> and /api/drafts/<id> take both. An unmatched path is a 404."""
        label_prefix = "/api/labels/"
        account_prefix = "/api/accounts/"
        if path.startswith(label_prefix):
            raw_id = path[len(label_prefix) :]
            if method == "DELETE":
                return self._label_delete(raw_id, origin)
            return self._label_update(raw_id, origin, body)
        if path.startswith(account_prefix):
            raw_id = path[len(account_prefix) :]
            return (
                self._account_delete(raw_id, origin)
                if method == "DELETE"
                else self._account_update(raw_id, origin, body)
            )
        draft_prefix = "/api/drafts/"
        if path.startswith(draft_prefix):
            raw_id = path[len(draft_prefix) :]
            if method == "DELETE":
                return self._draft_delete(raw_id, origin)
            return self._draft_update(raw_id, origin, body)
        return _json(404, {"error": "not found"})

    def _mcp_endpoint(self, origin: str | None, body: bytes) -> Response:
        try:
            request = json.loads(body or b"{}")
        except json.JSONDecodeError:
            return _json(400, {"error": "invalid JSON"}, origin)
        response = self._mcp_server.handle(request)
        if response is None:  # a notification: acknowledge with no body
            return Response(STATUS_ACCEPTED, b"", "application/json", _cors_headers(origin))
        return _json(200, response, origin)
