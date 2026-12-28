# SPDX-License-Identifier: AGPL-3.0-or-later
"""The one HTTP face over the core: web UI, ingest, read API, MCP, extension download.

Everything the browser and an agent touch rides one port over the standard library --
no web framework, so the distroless runtime image carries nothing extra. The request
handling is a pure ``handle(...) -> Response`` so it tests without opening a socket; the
``BaseHTTPRequestHandler`` is a thin shim that reads the request, bounds its size, and
writes the ``Response`` back.

Routes:
  GET  /                          the PatternFly inbox
  GET  /static/<file>            UI assets (incl. vendored PatternFly CSS)
  GET  /healthz                  deterministic health (constitution O6)
  GET  /api/threads              the inbox list, newest first (optional ?folder= or ?label=)
  GET  /api/threads/<id>         one thread's messages and summary
  GET  /api/sync                 the IndexedDB cache's delta: ?since=<cursor> -> changed threads,
                                 their details, and tombstones (coexists with POST /api/sync)
  GET  /api/folders              Inbox, Drafts, Archive (sources are a tag on the row now)
  GET  /api/labels               the Bento label tree, each with a message count
  POST /api/labels               create a label
  PATCH  /api/labels/<id>        rename, recolour, or move a label
  DELETE /api/labels/<id>        delete a label and its descendants
  GET    /api/accounts           approved accounts, plus the detected ones pending approval
  PATCH  /api/accounts/<id>      edit an account, or approve/dismiss a pending one
  DELETE /api/accounts/<id>      delete an account and everything Bento holds for it
  POST /api/messages/<id>/labels apply a manual label change to one message
  GET  /api/settings             the stored settings object
  POST /api/settings             merge a partial settings object and persist it
  POST /api/ingest               the browser extension pushes scraped messages here
  POST /api/diag                 the extension posts a privacy-safe diagnostics report (logged)
  GET  /extension/               how-to-install page
  GET  /extension/bento-chrome.zip   the unpacked Chrome extension, zipped on the fly
  POST /mcp                      the MCP (Streamable-HTTP JSON-RPC) endpoint
"""

from __future__ import annotations

import io
import json
import logging
import os
import re
import signal
import ssl
import threading
import time
import urllib.error
import urllib.request
import zipfile
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, timedelta
from email.parser import HeaderParser
from email.utils import getaddresses
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import FrameType
from typing import TypedDict, cast
from urllib.parse import parse_qs, quote, unquote, urlsplit

from .eml import DEFAULT_SOURCE, SAFE_IMAGE_MIME_TYPES, IngestMessage, parse_eml
from .mcpserver import McpServer
from .newsletter import (
    SAVE_MODES,
    NewsletterDigester,
    NewsletterMessage,
    account_side,
    article_links,
    is_newsletter,
    memory_server_for,
    open_memory_client,
    resolve_article_url,
    validate_memory_server,
)
from .store import (
    CATEGORY_LABEL_PATHS,
    CATEGORY_PATH_TOKENS,
    FOLDER_LABEL_PATHS,
    RESERVED_LABEL_PATHS,
    Account,
    LabelRow,
    SourceLabel,
    Store,
    ThreadDetail,
    ThreadRow,
    derive_message_id,
)
from .summarize import draft_reply, inbox_brief, summarize_message, summarize_newsletter
from .sync import SyncCoordinator

log = logging.getLogger("bento.server")

# How long to hold a stale (outdated) extension request before answering 426. An orphaned content
# script from an outdated tab can't self-upgrade, so it re-polls the instant it's refused -- ~100
# requests in three minutes. Making the refusal take a minute turns that spin into one slow request.
STALE_HOLD_SECONDS = 60.0

# HTTP 426 Upgrade Required: returned to an extension running an outdated content script.
_HTTP_UPGRADE_REQUIRED = 426

# A current-version check-in counts as "connected" for this long after it lands. The extension's
# long-poll re-arms about every 50s, so two cycles of slack keeps the status steady between polls.
EXT_CONNECTED_WINDOW_SECONDS = 150.0

# The extension endpoints that an outdated build is refused from (426). The extension tags every
# call with ?v=<version>. /api/version is deliberately NOT here, so an outdated copy can still
# learn the current version; web-UI endpoints are not here either (the web UI sends no version).
_GATED_EXT_PATHS: frozenset[str] = frozenset(
    {
        "/api/sync/wait",
        "/api/sync/handled",
        "/api/ingest",
        "/api/reconcile",
        "/api/inbox-truth",
        "/api/category-truth",
        "/api/label-truth",
        "/api/drafts-truth",
        "/api/diag",
        "/api/actions/pending",
        "/api/actions/pending-accounts",
        "/api/actions/report",
        "/api/sends/pending",
        "/api/sends/pending-accounts",
        "/api/sends/report",
        "/api/gmail-labels/to-learn",
        "/api/gmail-labels/ids",
        "/api/bodies/pending",
        "/api/bodies/pending-accounts",
        "/api/bodies/report",
        "/api/enumerate/pending",
        "/api/enumerate/pending-accounts",
        "/api/enumerate/report",
        "/api/avatars/email-pending",
        "/api/avatars/email-report",
    }
)

#: How many bodyless messages the backfill hands out per poll. With the extension's 5-minute
#: cadence this is ~12/min, catching up ~3k rows in ~4.5h; the extension backs off on a 429 or an
#: empty run so the rate self-limits under pushback.
_BODY_BATCH = 60

#: Async summariser cadence. One tick summarises up to _SUMMARY_BATCH messages (concurrency 1 -- the
#: cap), newest first, then sleeps _SUMMARY_TICK_SECONDS. A message whose provider can't summarise it
#: (e.g. personal with no key) goes into an in-memory cooldown so the worker steps past it instead of
#: hammering the same few; the cooldown clears on restart.
_SUMMARY_BATCH = 4
_SUMMARY_TICK_SECONDS = 20
_SUMMARY_COOLDOWN_SECONDS = 3600
# Newsletters digested per background tick, and per Summary-tab open (each is a model call plus a
# few memory-server calls).
_NEWSLETTER_BATCH = 2
#: How many of an open thread's missing per-message summaries the on-open endpoint generates
#: synchronously before returning. Keeps the click responsive on a long thread (newest messages
#: first, which are the ones expanded); the background daemon backfills the remainder.
_SUMMARIZE_ON_OPEN_CAP = 6

#: Thread paging: the thread view loads the newest N messages and pages the rest in with "Load older".
#: N is the ``thread_page_size`` setting, clamped to these bounds so a bad value can neither load a
#: whole 2,000-message thread (the max) nor page one message at a time (the min).
_THREAD_PAGE_DEFAULT = 50
_THREAD_PAGE_MIN = 10
_THREAD_PAGE_MAX = 500

#: Avatar cache. Bento fetches a known Slack-CDN avatar once and serves the bytes; a cached entry
#: (hit or negative) is reused for 7 days. The SSRF boundary: the server only fetches https URLs whose
#: host is Slack's avatar CDN AND which a trusted scrape actually stored (store.avatar_url_is_known).
_AVATAR_TTL = timedelta(days=7)
_AVATAR_HOST_SUFFIX = ".slack-edge.com"
_AVATAR_MAX_BYTES = 512 * 1024
_AVATAR_FETCH_TIMEOUT = 8


def _version_tuple(s: str) -> tuple[int, ...]:
    """A dotted version string to a comparable int tuple; non-numeric parts become 0."""
    out: list[int] = []
    for part in (s or "").split("."):
        try:
            out.append(int(part))
        except ValueError:
            out.append(0)
    return tuple(out)


def _version_lt(a: str, b: str) -> bool:
    """True when version a is strictly older than b (semver-ish, numeric compare, zero-padded)."""
    ta, tb = _version_tuple(a), _version_tuple(b)
    width = max(len(ta), len(tb))
    ta += (0,) * (width - len(ta))
    tb += (0,) * (width - len(tb))
    return ta < tb


# Hard cap on an ingest/MCP request body, so a caller can't exhaust memory (K1 bounds
# every request in size). 25 MiB comfortably holds a page of scraped mail.
MAX_BODY_BYTES = 25 * 1024 * 1024

# The two HTTP statuses gourmand would otherwise read as bare magic numbers.
STATUS_ACCEPTED = 202
STATUS_PAYLOAD_TOO_LARGE = 413

# Per-request socket timeout in seconds (constitution K1: bound every request in time).
REQUEST_TIMEOUT_SECONDS = 30

# The HTTPS port used when a TLS cert is configured, overridable with BENTO_TLS_PORT.
# Plain HTTP still serves on the main port for the loopback extension.
DEFAULT_TLS_PORT = 8443

# A tiny SVG favicon (a red bento box) served at /favicon.ico, so no page 404s for it.
_FAVICON = (
    b"<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'>"
    b"<rect width='16' height='16' rx='3' fill='#c9190b'/></svg>"
)

_CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".map": "application/json",
    ".woff2": "font/woff2",
    ".ico": "image/x-icon",
}


@dataclass
class Response:
    """What a route produces; the handler writes it verbatim."""

    status: int
    body: bytes
    content_type: str = "application/json"
    extra_headers: dict[str, str] = field(default_factory=dict)


def _json(status: int, payload: object, origin: str | None = None) -> Response:
    return Response(status, json.dumps(payload).encode("utf-8"), "application/json", _cors_headers(origin))


def _messages_removal_floor(raw: object) -> str | None:
    """The Messages inbox-truth removal floor as a UTC ISO-8601 string, from the epoch-seconds value the
    extension sends (the oldest drawn conversation's time, already rounded up). None for anything missing
    or unusable, so the caller degrades to an add-only pass rather than sweep a list it cannot trust.
    Matches the `datetime.fromtimestamp(ts, UTC).isoformat()` shape store.py stamps into ts_utc, so the
    string compares correctly against it."""
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    if raw <= 0:
        return None
    try:
        return datetime.fromtimestamp(float(raw), UTC).isoformat()
    except (OverflowError, OSError, ValueError):
        return None


def _resolve_messages_floor(
    parsed: dict[str, object], source: str, removals: bool, window_floor: str | None
) -> tuple[bool, str | None]:
    """Resolve (removals, floor) for an inbox-truth sweep. For the Messages source a removal pass must
    sweep only NEWER than the extension's drawn-list floor (the oldest drawn conversation, rounded up),
    so use the newer of that and the account's window floor; when no usable floor was sent, degrade to an
    add-only pass rather than risk emptying a virtualised list. A no-op for every other source."""
    if not (removals and source == "messages"):
        return removals, window_floor
    messages_floor = _messages_removal_floor(parsed.get("floor"))
    if messages_floor is None:
        return False, window_floor
    if window_floor is None or messages_floor > window_floor:
        return True, messages_floor
    return True, window_floor


def _avatar_fresh(fetched_at: str) -> bool:
    """Whether a cached avatar's timestamp is within the TTL. A bad/absent timestamp is stale."""
    try:
        return datetime.now(UTC) - datetime.fromisoformat(fetched_at) < _AVATAR_TTL
    except (ValueError, TypeError):
        return False


def _fetch_avatar_bytes(url: str) -> tuple[bytes, str] | None:
    """Fetch an avatar's bytes from Slack's CDN. Returns ``(data, content_type)`` for a 2xx image, or
    None on any failure. Redirects are refused (so a CDN URL can't bounce the server to an internal
    host), the read is size-capped, and only an ``image/*`` response is accepted. Never raises."""

    class _NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *_args: object, **_kwargs: object) -> None:
            return None

    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(url, timeout=_AVATAR_FETCH_TIMEOUT) as resp:
            content_type = resp.headers.get("Content-Type", "").split(";")[0].strip().lower()
            if not content_type.startswith("image/"):
                return None
            image_bytes = resp.read(_AVATAR_MAX_BYTES + 1)
            if not image_bytes or len(image_bytes) > _AVATAR_MAX_BYTES:
                return None
            return image_bytes, content_type
    except (urllib.error.URLError, OSError, ValueError):
        return None


def _cors_headers(origin: str | None) -> dict[str, str]:
    """Allow the Chrome extension's own origin to call the local endpoints, and nothing
    else. A plain web page gets no CORS grant, so it cannot drive the local ingest."""
    if origin and origin.startswith("chrome-extension://"):
        return {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Vary": "Origin",
        }
    return {}


# The long-poll runs in the content scripts of the open Gmail, Slack and Messages tabs, so its
# requests carry the page's origin, not the extension's: without a grant for those origins Chrome
# hides every answer from the script, and the server's poke (sync, sweep, reload) never reaches the
# extension. Only these two paths are opened to them: they return flags, never mail.
_PAGE_CHANNEL_ORIGINS = (
    "https://mail.google.com",
    "https://app.slack.com",
    "https://messages.google.com",
)
_PAGE_CHANNEL_PATHS = ("/api/sync/wait", "/api/sync/handled")


class BentoApp:
    #: Opens an MCP client for a memory server config; tests swap in a fake.
    _memory_connect = staticmethod(open_memory_client)
    #: Follows a newsletter link to its real article; tests swap in a fake.
    _resolve_url = staticmethod(resolve_article_url)
    """The router. Holds the store, the MCP server, and the on-disk asset directories."""

    def __init__(self, store: Store, *, web_dir: Path, extension_dir: Path, version: str) -> None:
        self._store = store
        self._web_dir = web_dir.resolve()
        self._extension_dir = extension_dir
        self._mcp_server = McpServer(store, version=version)
        self._sync = SyncCoordinator()
        # What the browser extension last told us about itself, so Settings can flag a
        # stale extension and show when it last checked in. Set on each long-poll.
        self._ext_version = ""
        self._ext_checkin: str | None = None
        # One-shot: a Settings "Reload extension" click sets this; the next long-poll returns
        # reload:true and consumes it, so the extension reloads itself.
        self._ext_reload_requested = False
        # One-shot: actions queued before a restart lost their poke with it, so the first long-poll
        # after startup returns sync:true at once and the extension drains them.
        self._drain_on_connect = bool(store.accounts_with_pending_actions())
        # One-shot sweep command: POST /api/sweep sets it ({"full": bool, "account": str}); the next
        # long-poll hands it to a content script, which relays it to the worker to run the sweep. Lets
        # the web UI's "Resync now" / Connectors -- and a curl from a dev seat -- trigger a sweep
        # on demand, instead of waiting for the alarm or a toolbar click.
        self._sweep_requested: dict[str, object] | None = None
        # {version: last_seen_iso} for every extension build that has called in, so Settings can
        # show stale copies still polling and the gate can refuse them.
        self._ext_versions_seen: dict[str, str] = {}
        # The last request from a CURRENT (non-stale) extension build. Connection status reads
        # THIS, not the long-poll/426 paths: a current copy polling fine means "connected" even
        # while orphaned old copies are being held and refused at the 426 gate.
        self._ext_current_version = ""
        self._ext_current_checkin: str | None = None
        self._ext_current_checkin_mono = 0.0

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
            version = _str_param(query, "v", "")
            if version:
                self._ext_versions_seen[version] = datetime.now(UTC).isoformat()
                # A current-version request is the heartbeat connection status reads from. Stamp it
                # here (before the gate), so it reflects the live copy regardless of which endpoint
                # it hit and regardless of what any held/refused stale copy is doing.
                served = self._served_ext_version()
                if served and not _version_lt(version, served):
                    self._ext_current_version = version
                    self._ext_current_checkin = datetime.now(UTC).isoformat()
                    self._ext_current_checkin_mono = time.monotonic()
            # Stale-copy refusal: an extension older than the served build is turned away from the
            # extension endpoints with 426, so old logic (destructive sweeps, old reconcile) can't
            # act. The extension treats 426 as "reload yourself". /api/version stays open so an
            # outdated copy can still learn the current version. We HOLD the refusal for a minute
            # first: an orphaned content script can't upgrade itself and would otherwise re-poll the
            # instant it's refused, spinning ~100 requests in three minutes. One slow 426 instead.
            if path in _GATED_EXT_PATHS:
                outdated = self._outdated_response(version, origin)
                if outdated is not None:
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
        """A 426 telling an outdated extension to update, or None when the caller is current (or
        we can't tell). Missing version counts as outdated: current builds always send one."""
        served = self._served_ext_version()
        if not served:
            return None  # server can't read its own manifest -> don't block anyone
        if version and not _version_lt(version, served):
            return None  # current or newer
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

    # ---- GET ----------------------------------------------------------------

    def _get(self, path: str, query: dict[str, list[str]]) -> Response:
        exact: dict[str, Callable[[], Response]] = {
            "/": self._index,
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
            "/api/actions/failures": lambda: self._actions_failures(query),
            "/api/label-mirror/recent": lambda: self._label_mirror_recent(query),
            "/api/sends/pending": lambda: self._sends_pending(query),
            "/api/sends/pending-accounts": self._sends_pending_accounts,
            "/api/sends/failures": lambda: self._sends_failures(query),
            "/api/gmail-labels/to-learn": lambda: self._gmail_labels_to_learn(query),
            "/api/bodies/pending": lambda: self._bodies_pending(query),
            "/api/bodies/pending-accounts": self._bodies_pending_accounts,
            "/api/bodies/stats": self._bodies_stats,
            "/api/enumerate/pending": lambda: self._enumerate_pending(query),
            "/api/enumerate/pending-accounts": self._enumerate_pending_accounts,
            "/api/avatar": lambda: self._avatar(query),
            "/api/media": lambda: self._media(query),
            "/api/avatars/email-pending": self._email_avatars_pending,
            "/api/avatars/email-stats": self._email_avatars_stats,
            "/api/brief": self._brief_get,
            "/api/models": lambda: self._api_models(query),
            "/api/folders": self._api_folders,
            "/api/drafts": lambda: _json(200, {"drafts": self._store.list_drafts()}),
            "/api/accounts": self._api_accounts,
            "/api/labels": self._api_labels,
            "/api/settings": self._api_settings,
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

    def _index(self) -> Response:
        return self._file(self._web_dir / "index.html", "text/html; charset=utf-8")

    def _favicon(self) -> Response:
        return Response(200, _FAVICON, "image/svg+xml")

    def _health(self) -> Response:
        return _json(200, {"status": "ok", "items": self._store.count_messages()})

    def _last_sync(self, snapshot_last_sync: str | None) -> str | None:
        """The last-sync time to report: the coordinator's in-memory clock, or (when it has
        none, e.g. right after a restart) the newest stored ingest time, so the freshness line
        never reads "never" while mail is plainly in the store."""
        return snapshot_last_sync or self._store.latest_ingest_time()

    def _status(self) -> Response:
        snapshot = self._sync.status()
        return _json(
            200,
            {
                "connected": self._ext_connected(),
                "last_sync": self._last_sync(snapshot.last_sync),
                "items": self._store.count_messages(),
            },
        )

    def _sync_wait(self, query: dict[str, list[str]]) -> Response:
        """The extension's long-poll: blocks until a Refresh asks for a sync. The extension
        tags the URL with its version (?v=), so this doubles as its check-in heartbeat."""
        version = _str_param(query, "v", "")
        if version:
            self._ext_version = version
        self._ext_checkin = datetime.now(UTC).isoformat()
        if self._drain_on_connect:
            self._drain_on_connect = False
            requested = True
        else:
            requested = self._sync.wait_for_request()
        # Self-update: tell the extension to reload when the served manifest version differs from
        # the one it reported, or when Scott clicked "Reload extension" (one-shot). The content
        # script relays this to the worker, which calls chrome.runtime.reload().
        served = self._served_ext_version()
        reload_needed = self._ext_reload_requested or (bool(version) and bool(served) and version != served)
        if self._ext_reload_requested:
            self._ext_reload_requested = False
        # Hand off a queued sweep command (one-shot): the content script relays it to the worker.
        sweep = self._sweep_requested
        self._sweep_requested = None
        return _json(200, {"sync": requested, "reload": reload_needed, "sweep": sweep})

    def _served_ext_version(self) -> str:
        """The version of the extension this server bundles (from its manifest), so Settings
        can compare it with the installed one. Unreadable manifest -> empty string."""
        try:
            manifest = json.loads((self._extension_dir / "manifest.json").read_text("utf-8"))
        except (OSError, ValueError):
            return ""
        version = manifest.get("version", "") if isinstance(manifest, dict) else ""
        return version if isinstance(version, str) else ""

    def _api_version(self) -> Response:
        """The extension version the server is serving (from its bundled manifest). The extension
        polls this to self-update: when it differs from the running version, it reloads itself."""
        return _json(200, {"version": self._served_ext_version()})

    def _extension_reload(self, origin: str | None) -> Response:
        """Scott clicked "Reload extension": arm the one-shot so the next long-poll tells the
        extension to reload, and wake any parked poll so it happens now."""
        self._ext_reload_requested = True
        self._sync.poke()
        return _json(200, {"ok": True}, origin)

    def _sweep(self, origin: str | None, body: bytes) -> Response:
        """Queue a sweep for the worker: POST /api/sweep {"account"?: str, "full"?: bool}. The next
        long-poll hands the command to a content script, which relays it to the worker. ``full`` true
        (the default) runs the complete paged pass (inbox-truth + categories + labels, with removals);
        false runs the quick add-only inbox pass. ``account`` is an optional hint. Wakes a parked poll
        so it fires at once. Drives the web UI's "Resync now" and a dev-seat curl for a diagnostic sweep."""
        account = ""
        full = True
        if body:
            parsed = _json_object_body(body, origin)
            if isinstance(parsed, Response):
                return parsed
            raw_account = parsed.get("account")
            account = raw_account if isinstance(raw_account, str) else ""
            full = parsed.get("full") is not False
        self._sweep_requested = {"full": full, "account": account}
        self._sync.poke()
        log.info("sweep queued: full=%s account=%r", full, account)
        return _json(200, {"ok": True, "queued": {"full": full, "account": account}}, origin)

    def _extension_info(self) -> Response:
        """What Settings shows about the browser extension: the version this server serves,
        the version the extension last reported, whether it is connected, and its last
        check-in -- so a stale installed extension is easy to spot."""
        return _json(
            200,
            {
                "served_version": self._served_ext_version(),
                # The installed/connected pair reflects the live CURRENT copy, so a freshly updated
                # extension reads as connected even while orphaned old tabs are still being refused.
                "installed_version": self._ext_current_version or self._ext_version,
                "connected": self._ext_connected(),
                "last_checkin": self._ext_current_checkin or self._ext_checkin,
                # Every build seen within the connected window, so a copy that STOPPED checking in
                # (old build reloaded away by a self-update) drops off quickly instead of lingering.
                "versions_seen": self._ext_versions_recent(),
            },
        )

    def _window_since(self) -> str | None:
        """The global sync-window cutoff as an ISO timestamp, or None for "all mail". Reads
        ``sync_window_days`` from settings; 0 (or a bad value) means no window."""
        days = self._store.get_settings().get("sync_window_days", 0)
        if not isinstance(days, int) or days <= 0:
            return None
        return (datetime.now(UTC) - timedelta(days=days)).isoformat()

    def _window_since_for(self, account: str) -> str | None:
        """The window cutoff for ONE account: its lookback_days override when set, else the global
        default. 0 (override or global) means all mail -> None. Used by the per-account truth floors
        and folder counts so each account honours its own lookback."""
        default_days = self._store.get_settings().get("sync_window_days", 0)
        if not isinstance(default_days, int):
            default_days = 0
        days = self._store.effective_lookback_days(account, default_days)
        if not isinstance(days, int) or days <= 0:
            return None
        return (datetime.now(UTC) - timedelta(days=days)).isoformat()

    def _api_threads(self, query: dict[str, list[str]]) -> Response:
        limit = _int_param(query, "limit", 200)
        since = self._window_since()
        # account scopes a view to one account; absent means every enabled account (All inboxes).
        account = _str_param(query, "account", "")
        accounts = [account] if account else self._store.enabled_account_addresses()
        # Full-text search across ALL stored mail (not just the loaded view): q with operators.
        # Searches every enabled account unless account= scopes it; paged by limit/offset.
        q = _str_param(query, "q", "").strip()
        if q:
            offset = _int_param(query, "offset", 0)
            rows = self._store.search_threads(q, accounts=accounts, limit=limit, offset=offset)
            return _json(
                200,
                {
                    "threads": self._thread_rows_json(rows),
                    "count": len(rows),
                    "search": True,
                },
            )
        if query.get("label"):
            rows = self._store.list_threads(
                limit, label_id=_int_param(query, "label", 0), since=since, accounts=accounts
            )
        else:
            folder = _str_param(query, "folder", "allinboxes")
            if folder in FOLDER_LABEL_PATHS:
                # A system folder (Starred/Sent/...): list via its reserved label, or empty
                # until the sweep has backed it.
                label_id = self._store.label_id_by_path(FOLDER_LABEL_PATHS[folder])
                if label_id is None:
                    return _json(200, {"threads": [], "count": 0})
                rows = self._store.list_threads(limit, label_id=label_id, since=since, accounts=accounts)
            else:
                # "allinboxes" and a per-account "inbox" both show inbox membership; "allmail"
                # shows everything for the scoped account(s). Slack rows are always in the union.
                # "snoozed" lists the threads snoozed and not yet due, whatever their age.
                inbox_only = folder in ("allinboxes", "inbox")
                if folder == "snoozed":
                    rows = self._store.list_snoozed_threads(
                        accounts if accounts is not None else self._store.enabled_account_addresses(), limit
                    )
                elif folder == "archived":
                    rows = self._store.list_threads(limit, since=since, accounts=accounts, view="archived")
                else:
                    rows = self._store.list_threads(limit, inbox_only=inbox_only, since=since, accounts=accounts)
        return _json(
            200,
            {"threads": self._thread_rows_json(rows), "count": len(rows)},
        )

    def _thread_row_json(
        self,
        row: ThreadRow,
        *,
        labels: list[LabelRow] | None = None,
        snoozed_until: str | None = None,
    ) -> dict[str, object]:
        """One inbox-list row as JSON. The row's reserved labels (system folders and inbox
        categories) are kept out of the visible chips; the category ones are surfaced separately
        as ``categories`` tokens to drive the inbox category tabs.

        ``labels`` / ``snoozed_until`` let a list caller pass in data it prefetched for the whole
        page in one query each (see ``_thread_rows_json``), avoiding a per-row N+1 fan-out. When
        omitted they are fetched per-thread, so single-row callers are unchanged."""
        thread_labels = self._store.labels_for_thread(row.thread_id) if labels is None else labels
        snoozed = self._store.snoozed_until(row.thread_id) if snoozed_until is None else snoozed_until
        return {
            "thread_id": row.thread_id,
            "source": row.source,
            "account": row.account,
            "from_name": row.from_name,
            "from_address": row.from_address,
            "subject": row.subject,
            # Row display title = the thread's root (earliest) message text; snippet stays the latest.
            "title": row.title,
            # Conversation chip ('#channel' / 'DM' / 'Group DM' for Slack, '' for Gmail).
            "chip": row.chip,
            "date": row.date,
            "snippet": row.snippet,
            "message_count": row.message_count,
            "last_received": row.last_received,
            "timestamp": row.timestamp,
            # When a pending snooze is due (UTC ISO), "" when the thread isn't snoozed.
            "snoozed_until": snoozed,
            "unread": row.unread,
            "starred": row.starred,
            "participants": list(row.participants),
            "reactions": list(row.reactions),
            # Representative sender's avatar URL ('' = coloured initial). The UI loads it via
            # /api/avatar (Bento-cached bytes), never Slack's CDN directly.
            "avatar_url": row.avatar_url,
            "labels": [_chip_json(label) for label in thread_labels if label.path not in RESERVED_LABEL_PATHS],
            "categories": [
                CATEGORY_PATH_TOKENS[label.path] for label in thread_labels if label.path in CATEGORY_PATH_TOKENS
            ],
        }

    def _thread_rows_json(self, rows: Sequence[ThreadRow]) -> list[dict[str, object]]:
        """A whole list page as JSON, prefetching the labels and snooze state for every row in
        one query each (instead of two per row), then handing each row its own slice. Output is
        row-for-row identical to mapping ``_thread_row_json`` over ``rows``."""
        thread_ids = [row.thread_id for row in rows]
        labels_by_thread = self._store.labels_for_threads(thread_ids)
        snoozed_by_thread = self._store.snoozed_until_many(thread_ids)
        return [
            self._thread_row_json(
                row,
                labels=labels_by_thread.get(row.thread_id, []),
                snoozed_until=snoozed_by_thread.get(row.thread_id, ""),
            )
            for row in rows
        ]

    def _thread_page_size(self) -> int:
        """The thread view's page size: the ``thread_page_size`` setting, clamped to the safe bounds.
        A missing or non-numeric value falls back to the default."""
        try:
            raw = int(self._store.get_settings().get("thread_page_size", _THREAD_PAGE_DEFAULT))
        except (TypeError, ValueError):
            return _THREAD_PAGE_DEFAULT
        return max(_THREAD_PAGE_MIN, min(raw, _THREAD_PAGE_MAX))

    def _api_thread(self, thread_id: str, query: dict[str, list[str]]) -> Response:
        # The thread view loads the newest page and pages older messages in with "Load older": ``before``
        # is the cursor from the previous page, ``limit`` (clamped) overrides the setting's page size.
        before = _str_param(query, "before", "")
        limit = max(_THREAD_PAGE_MIN, min(_int_param(query, "limit", self._thread_page_size()), _THREAD_PAGE_MAX))
        detail = self._store.get_thread(unquote(thread_id), limit=limit, before=before or None)
        if detail is None:
            return _json(404, {"error": "no such thread"})
        return _json(200, self._thread_detail_json(detail))

    def _thread_detail_json(self, detail: ThreadDetail) -> dict[str, object]:
        """One thread's full detail as JSON -- the /api/threads/<id> shape. Shared by that endpoint
        and the GET /api/sync change feed, so the cache stores exactly what an open thread fetches."""
        return {
            "thread_id": detail.thread_id,
            "source": detail.source,
            "subject": detail.subject,
            "title": detail.title,
            "account": detail.account,
            "summary": detail.summary,
            "labels": [_chip_json(label) for label in self._store.labels_for_thread(detail.thread_id)],
            # Slack: everyone who posted, for the header's participants line.
            "participants": list(detail.participants),
            # Thread paging: the total message count and the "Load older" cursor. ``older_cursor`` is ""
            # when this detail already reaches the start of the thread; otherwise the client sends it
            # back as ``before=`` to load the next older page.
            "message_count": detail.message_count,
            "older_cursor": detail.older_cursor,
            "messages": [
                {
                    "message_id": m.message_id,
                    "source": m.source,
                    "from_name": m.from_name,
                    "from_address": m.from_address,
                    "to": m.to,
                    # Gmail: To and Cc as [{name, address}] from the message's own headers, for the
                    # header's "to me, Jo, +3" line and its expanded list.
                    "recipients": _recipients_json(m.eml, m.to) if m.source == "gmail" else {"to": [], "cc": []},
                    "subject": m.subject,
                    "date": m.date,
                    "timestamp": m.timestamp,
                    "body_text": m.body_text,
                    "body_html": m.body_html,
                    "eml": m.eml,
                    "reactions": list(m.reactions),
                    "permalink": m.permalink,
                    "avatar_url": m.avatar_url,
                    # Per-message summary for the Summary tab (summary of THIS message, "" until the
                    # worker fills it), and a one-line note of this message's attachments.
                    "summary": m.summary,
                    "attachments": m.attachments,
                    # Photos (Messages step 3): each stored media ref as a Bento-served url the reader
                    # renders inline. The bytes come from Bento's own /api/media, never a Google CDN.
                    "photos": [
                        {"id": p["id"], "mime": p.get("mime", ""), "url": "/api/media?id=" + quote(p["id"], safe="")}
                        for p in m.photos
                    ],
                    "newsletter": self._newsletter_state(detail.account, m.message_id, m.source, m.from_address, m.eml),
                    "labels": [_chip_json(label) for label in self._store.labels_for_message(m.message_id)],
                }
                for m in detail.messages
            ],
        }

    def _api_sync_delta(self, query: dict[str, list[str]]) -> Response:
        """GET /api/sync?since=<cursor> -- the change feed the browser's IndexedDB cache consumes.

        Returns ``{cursor, reset, threads, details, tombstones}``:
          * ``cursor``   -- the cursor to send back as ``?since=`` next time. It only advances as far
                            as this response delivered, so nothing is skipped; the cache keeps polling
                            until the cursor stops moving.
          * ``reset``    -- true when the caller sent no cursor (a cold cache): the cache replaces its
                            contents, then keeps polling -- the inbox is paged in, oldest first.
          * ``threads``  -- inbox rows (the /api/threads item shape) new or changed since the cursor,
                            for the cache to upsert (at most one page per response).
          * ``details``  -- each of those threads' full detail (the /api/threads/<id> shape), so an
                            offline open is instant without a second round trip.
          * ``tombstones.threads`` -- thread ids that left the inbox since the cursor (archive, trash,
                            spam, snooze, or aged out of the window) for the cache to drop. Empty on a
                            reset (a cold cache has nothing to drop).

        This GET coexists with POST /api/sync (the phone-Refresh trigger): different method, same path.
        Scoped to the enabled accounts and floored to the sync window, exactly like the inbox views."""
        accounts = self._store.enabled_account_addresses()
        window = self._window_since()
        # The cursor is an ISO timestamp carrying a ``+00:00`` offset. A client that drops it into the
        # query string without percent-encoding the ``+`` has it decoded back as a space (form rules),
        # which would read as an EARLIER instant and re-send everything every poll. Our cursor never
        # holds a real space, so restoring ``+`` is safe and also leaves a properly-encoded one intact.
        since = _str_param(query, "since", "").replace(" ", "+")
        reset = not since
        # A reset pages the whole inbox in (upserts only; the empty cache needs no tombstones); an
        # incremental poll returns both the upserts and the tombstones since its cursor. Either way
        # the store returns one page and the cursor that only covers what this response delivered.
        threads, tombstones, cursor = self._store.sync_delta(since, accounts, window, upserts_only=reset)
        # Cache the newest page per thread, not the whole history: an offline open paints that page and
        # "Load older" fetches the rest live, so a 2,000-message DM never lands in the cache whole.
        page_size = self._thread_page_size()
        details = [
            self._thread_detail_json(d)
            for d in (self._store.get_thread(t.thread_id, limit=page_size) for t in threads)
            if d
        ]
        return _json(
            200,
            {
                "cursor": cursor,
                "reset": reset,
                "threads": self._thread_rows_json(threads),
                "details": details,
                "tombstones": {"threads": tombstones},
            },
        )

    # ---- summaries + inbox brief (best-effort model) ------------------------

    def _thread_summarize(self, path: str, origin: str | None) -> Response:
        """Generate (or return the cached) per-message summaries for an OPEN thread -- the Summary
        tab shows a summary of each message, so this fills in whatever is missing right away rather
        than waiting for the background worker. Returns ``{"messages": [{message_id, summary}, ...]}``
        with every message that now has one. Degrades to ``unavailable`` when the account's model is
        not configured/reachable -- never a 5xx, never crosses providers (summarize_message enforces)."""
        thread_id = unquote(path[len("/api/threads/") : -len("/summarize")])
        detail = self._store.get_thread(thread_id)
        if detail is None:
            return _json(404, {"error": "no such thread"}, origin)
        settings = self._store.get_settings()
        account_row = self._store.get_account(detail.account)
        model = account_row.summarizer_model if account_row else ""
        # Every already-cached per-message summary is returned; missing ones are generated
        # newest-first (the daemon backfills beyond the cap) so a long thread stays responsive.
        results: list[dict[str, str]] = [
            {"message_id": m.message_id, "summary": m.summary} for m in detail.messages if m.summary
        ]
        generated = 0
        any_body = False
        unavailable = False
        for m in reversed(detail.messages):
            if m.summary:
                continue
            body = (m.body_text or "").strip()
            if not body:
                continue  # a shell with no body yet: wait for the backfill
            any_body = True
            if generated >= _SUMMARIZE_ON_OPEN_CAP:
                continue  # the rest are left to the background daemon
            generated += 1
            subject = m.subject or detail.subject
            summary = summarize_message(settings, detail.account, subject, body, model)
            if summary:
                self._store.set_message_summary(m.message_id, summary)
                results.append({"message_id": m.message_id, "summary": summary})
            else:
                unavailable = True
        payload: dict[str, object] = {"messages": results, "newsletters": self._digest_open_newsletters(detail)}
        # Flag unavailability only when there was something to summarise and nothing came back,
        # so the client can show "Add an OpenRouter key…" rather than silently blank tabs.
        if unavailable and any_body and not results:
            payload["unavailable"] = True
        return _json(200, payload, origin)

    # ---- Newsletter golden nuggets (see newsletter.py) ------------------------------------
    #
    # A newsletter gets a context-aware digest instead of only a plain summary: reader context from
    # the account's own memory server, a summary and a few nuggets saved back there with an Undo. The
    # background pass takes only newsletters dated after the account turned nuggets on; an older one
    # is digested when Scott opens its Summary tab. Never a sweep over old mail.

    def _newsletter_state(self, account: str, message_id: str, source: str, sender: str, eml: str) -> dict[str, object]:
        """Whether a message is a newsletter (None while its raw source hasn't arrived), Scott's
        per-sender override, and its cached digest, for the thread view."""
        sender = (sender or "").strip().lower()
        if source != "gmail":
            return {"detected": False, "mode": "", "sender": sender, "digest": None}
        mode = self._store.newsletter_sender_mode(account, sender)
        digest = self._store.newsletter_digest(message_id)
        return {
            "detected": is_newsletter(eml, account, mode),
            "mode": mode,
            "sender": sender,
            "digest": digest if digest and digest["status"] == "done" else None,
        }

    def _digest_open_newsletters(self, detail: ThreadDetail) -> list[dict[str, object]]:
        """Digest the open thread's newsletters that have none yet (newest first, a couple per open),
        and return every newsletter message's state so the Summary tab can show the nuggets."""
        settings = self._store.get_settings()
        out: list[dict[str, object]] = []
        made = 0
        for m in reversed(detail.messages):
            state = self._newsletter_state(detail.account, m.message_id, m.source, m.from_address, m.eml)
            if (
                state["detected"]
                and state["digest"] is None
                and (m.body_text or "").strip()
                and made < _NEWSLETTER_BATCH
            ):
                made += 1
                message = NewsletterMessage(
                    m.message_id,
                    detail.account,
                    m.from_address,
                    m.subject or detail.subject,
                    m.date,
                    m.body_text,
                    article_links(m.body_html),
                )
                if self._digest_message(settings, message):
                    state = self._newsletter_state(detail.account, m.message_id, m.source, m.from_address, m.eml)
            if state["detected"]:
                out.append({"message_id": m.message_id, "newsletter": state})
        return out

    def _newsletter_tick(self, settings: dict[str, object], cooldown: dict[str, float], now: float) -> None:
        """Digest a couple of new newsletters in the background. A checked message that isn't one is
        marked so it isn't looked at again; one the model can't do now is parked in ``cooldown``."""
        for row in self._store.newsletter_candidates(_NEWSLETTER_BATCH * 4):
            if row["message_id"] in cooldown:
                continue
            mode = self._store.newsletter_sender_mode(row["account"], row["from_address"])
            if not is_newsletter(row["eml"], row["account"], mode):
                self._store.save_newsletter_digest(row["message_id"], row["account"], {"status": "not_newsletter"})
                continue
            message = NewsletterMessage(
                row["message_id"],
                row["account"],
                row["from_address"],
                row["subject"],
                row["date_raw"],
                row["body_text"],
                article_links(row["body_html"]),
            )
            if not self._digest_message(settings, message):
                cooldown[row["message_id"]] = now + _SUMMARY_COOLDOWN_SECONDS
            return  # one digest per tick: each is a model call and several memory-server calls

    def _digest_message(self, settings: dict[str, object], message: NewsletterMessage) -> bool:
        """Digest one newsletter and cache it. False when the account's model gave nothing (no AI
        right now), so nothing is cached and it can be tried again."""
        account_row = self._store.get_account(message.account)
        digester = NewsletterDigester(settings, summarize_newsletter, summarize_message, self._memory_connect)
        digest = digester.digest(
            message,
            account_row.memory_server if account_row else None,
            account_row.summarizer_model if account_row else "",
        )
        if not digest.summary:
            return False
        self._store.save_newsletter_digest(
            message.message_id,
            message.account,
            {"status": "done", "summary": digest.summary, "note": digest.note, "nuggets": digest.nuggets},
        )
        saved = sum(1 for n in digest.nuggets if n.get("saved_at"))
        log.info("newsletter digest: %d nugget(s), %d saved, on %s", len(digest.nuggets), saved, message.account)
        return True

    def _nugget_undo(self, raw_id: str, origin: str | None) -> Response:
        """Delete one saved nugget from its account's memory server (Undo)."""
        nugget_id = self._as_int(raw_id)
        nugget = self._store.newsletter_nugget(nugget_id) if nugget_id is not None else None
        if nugget_id is None or nugget is None:
            return _json(404, {"error": "no such nugget"}, origin)
        if not nugget["saved_at"] or nugget["undone_at"]:
            return _json(200, {"undone": True}, origin)
        if not nugget["memory_ref"]:
            return _json(409, {"error": "the memory server gave no id for this nugget, so it can't be undone"}, origin)
        account_row = self._store.get_account(nugget["account"])
        digester = NewsletterDigester(
            self._store.get_settings(), summarize_newsletter, summarize_message, self._memory_connect
        )
        error = digester.undo(
            nugget["account"], account_row.memory_server if account_row else None, nugget["memory_ref"]
        )
        if error:
            return _json(502, {"error": error}, origin)
        self._store.mark_nugget_undone(nugget_id)
        return _json(200, {"undone": True}, origin)

    def _nugget_action(self, rest: str, origin: str | None) -> Response:
        """POST /api/nuggets/<id>/save or /undo: Scott's Save and Unsave on one nugget."""
        nugget_id, _, action = rest.partition("/")
        if action == "save":
            return self._nugget_save(nugget_id, origin)
        if action == "undo":
            return self._nugget_undo(nugget_id, origin)
        return _json(404, {"error": "not found"}, origin)

    def _nugget_save(self, raw_id: str, origin: str | None) -> Response:
        """Save one nugget to its account's memory server (Scott's Save, or Save again after Unsave)."""
        nugget_id = self._as_int(raw_id)
        nugget = self._store.newsletter_nugget(nugget_id) if nugget_id is not None else None
        if nugget_id is None or nugget is None:
            return _json(404, {"error": "no such nugget"}, origin)
        if nugget["saved_at"] and not nugget["undone_at"]:
            return _json(200, {"saved_at": nugget["saved_at"], "memory_ref": nugget["memory_ref"]}, origin)
        # Memory gets the real article, not the newsletter's click-tracking redirect.
        article = self._resolve_url(nugget["url"]) if nugget["url"] else ""
        if article and article != nugget["url"]:
            nugget = {**nugget, "url": article, "memory_text": nugget["memory_text"].replace(nugget["url"], article)}
        account_row = self._store.get_account(nugget["account"])
        digester = NewsletterDigester(
            self._store.get_settings(), summarize_newsletter, summarize_message, self._memory_connect
        )
        saved = digester.save(nugget["account"], account_row.memory_server if account_row else None, nugget)
        if not saved.get("saved_at"):
            return _json(502, {"error": saved.get("error") or "the memory server didn't save it"}, origin)
        self._store.mark_nugget_saved(nugget_id, saved)
        return _json(200, {k: saved[k] for k in ("saved_at", "memory_ref", "url")}, origin)

    def _newsletter_sender(self, origin: str | None, body: bytes) -> Response:
        """Scott's per-sender override: {account, sender, mode: 'on' | 'off' | 'auto'}."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        account, sender, mode = parsed.get("account"), parsed.get("sender"), parsed.get("mode")
        if not isinstance(account, str) or not isinstance(sender, str) or not sender.strip():
            return _json(400, {"error": "account and sender are required"}, origin)
        if mode not in ("on", "off", "auto"):
            return _json(400, {"error": "mode must be 'on', 'off' or 'auto'"}, origin)
        self._store.set_newsletter_sender_mode(account, sender, "" if mode == "auto" else str(mode))
        return _json(200, {"mode": mode}, origin)

    # ---- Async summarisation (summarise messages on sync, not on open) -------------------
    #
    # The Summary tab shows a summary PER message, so the background worker summarises individual
    # messages (newest first) as their bodies land; opening a thread serves stored summaries and the
    # on-demand path above fills any that are still missing right then (open threads first, the rest
    # backfilled slowly here). The provider rule is unchanged -- summarize_message routes each account
    # fail-closed, Red Hat and Slack on Vertex, personal on OpenRouter -- and a message its provider
    # can't summarise is parked in a cooldown so the worker steps past it rather than looping.

    def run_summarizer_worker(self) -> None:
        """Daemon loop: summarise the newest messages lacking a summary, then sleep. Never raises out
        of the loop, so a single bad message can't stop the worker."""
        cooldown: dict[str, float] = {}
        while True:
            time.sleep(_SUMMARY_TICK_SECONDS)
            try:
                self._summarizer_tick(cooldown)
            except Exception as exc:
                log.warning("summarizer tick failed: %s", exc)

    def _summarizer_tick(self, cooldown: dict[str, float]) -> None:
        """One pass: summarise up to _SUMMARY_BATCH messages (concurrency 1), logging spend per
        provider. ``cooldown`` maps a message id to the monotonic time its retry unblocks."""
        from .models import provider_for  # noqa: PLC0415 -- lazy, avoids import cycle

        now = time.monotonic()
        for mid in [m for m, exp in cooldown.items() if exp <= now]:
            cooldown.pop(mid, None)
        # Pull more than we'll do so cooled-down messages at the top don't starve older ones.
        candidates = self._store.messages_needing_summary(_SUMMARY_BATCH * 6)
        settings = self._store.get_settings()
        self._newsletter_tick(settings, cooldown, now)
        done = {"vertex": 0, "openrouter": 0}
        chars = {"vertex": 0, "openrouter": 0}
        processed = 0
        for msg in candidates:
            if processed >= _SUMMARY_BATCH:
                break
            message_id = msg["message_id"]
            if message_id in cooldown:
                continue
            body = (msg["body_text"] or "").strip()
            if not body:
                continue
            account = msg["account"]
            account_row = self._store.get_account(account) if account else None
            model = account_row.summarizer_model if account_row else ""
            provider = provider_for(account, settings) if account else "vertex"
            summary = summarize_message(settings, account, msg["subject"], body, model)
            processed += 1
            if summary:
                self._store.set_message_summary(message_id, summary)
                done[provider] = done.get(provider, 0) + 1
                chars[provider] = chars.get(provider, 0) + len(body)
            else:
                # The provider can't summarise this one (no key / unreachable); park and move on.
                cooldown[message_id] = now + _SUMMARY_COOLDOWN_SECONDS
        if done["vertex"] or done["openrouter"]:
            log.info(
                "summarizer tick: vertex=%d (%d chars) openrouter=%d (%d chars); %d parked",
                done["vertex"],
                chars["vertex"],
                done["openrouter"],
                chars["openrouter"],
                len(cooldown),
            )

    def _brief_get(self) -> Response:
        """The cached Inbox briefs, per provider group: ``{"work": {...}, "personal": {...}}``. The two
        are cached separately and never mix (work = non-personal on Vertex, personal = allowlisted on
        OpenRouter). A group never generated reads empty."""
        groups = self._store.get_brief_groups()
        empty = {"content": "", "created_at": ""}
        return _json(
            200,
            {
                "work": groups.get("work", empty),
                "personal": groups.get("personal", empty),
            },
        )

    def _api_models(self, query: dict[str, list[str]]) -> Response:
        """The model picker list for ``?account=``: OpenRouter's Anthropic+Gemini models for an
        allowlisted personal account, this deployment's Vertex models otherwise (and when no account
        is given). Each model's id, name, cost tier and whether it's callable here; ``provider`` and
        ``openrouter_key_present`` say which provider this account uses and whether its key is mounted.
        Cached 24h; ?recheck=1 re-probes. Lazy import; never raises."""
        recheck = _str_param(query, "recheck", "") in ("1", "true", "yes")
        account = _str_param(query, "account", "") or None
        settings = self._store.get_settings()
        try:
            from .models import (  # noqa: PLC0415 -- lazy, best-effort
                get_models,
                last_checked,
                provider_for,
                read_openrouter_key,
            )

            models = get_models(settings, account, recheck=recheck)
            provider = provider_for(account, settings) if account else "vertex"
            return _json(
                200,
                {
                    "models": models,
                    "cached_at": last_checked(settings, account),
                    "provider": provider,
                    "openrouter_key_present": bool(read_openrouter_key()),
                },
            )
        except Exception:
            log.warning("model listing failed", exc_info=True)
            return _json(
                200,
                {
                    "models": [],
                    "cached_at": "",
                    "provider": "vertex",
                    "openrouter_key_present": False,
                },
            )

    def _brief_generate(self, origin: str | None, body: bytes) -> Response:
        """Generate Inbox brief(s) PER PROVIDER GROUP and cache each separately. Work (non-personal
        threads) runs on Vertex; personal (allowlisted threads) runs on OpenRouter -- each group only
        ever summarises its own provider's threads, so no Red Hat content reaches OpenRouter and no
        personal content reaches Vertex (enforced in summarize). An all-inboxes POST generates both
        groups (work first); a single-account POST (``{"account": ...}``) generates only that
        account's group. Each group degrades to empty + ``unavailable`` when its model isn't usable
        (e.g. personal with no OpenRouter key) -- never a fallback to the other provider."""
        from .models import provider_for  # noqa: PLC0415 -- lazy, avoids import cycle

        settings = self._store.get_settings()
        try:
            parsed = json.loads(body) if body else {}
        except json.JSONDecodeError:
            parsed = {}
        account = str(parsed.get("account", "")).strip() if isinstance(parsed, dict) else ""
        since = self._window_since()
        addresses = [account] if account else self._store.enabled_account_addresses()
        sections: list[dict[str, object]] = []
        for address in addresses:
            rows = self._store.list_threads(60, inbox_only=True, since=since, accounts=[address])
            lines = [
                ("[unread] " if row.unread else "")
                + (row.from_name or row.from_address or "?")
                + ": "
                + (row.subject or "(no subject)")
                for row in rows[:40]
            ]
            if lines:
                sections.append({"account": address, "lines": lines})
        if account:
            groups = ["personal" if provider_for(account, settings) == "openrouter" else "work"]
        else:
            groups = ["work", "personal"]  # work first
        out: dict[str, object] = {}
        for grp in groups:
            content = inbox_brief(settings, sections, grp)
            if content:
                out[grp] = self._store.set_brief_group(grp, content)
            else:
                out[grp] = {"content": "", "created_at": "", "unavailable": True}
        return _json(200, out, origin)

    # ---- drafts (outbound; sent only by Scott's button) ---------------------
    # Create/edit/autosave a draft; "Draft with AI" only writes body text; Send is the single
    # token-gated path that queues it for the extension to send in the account's own tab.

    @staticmethod
    def _as_int(raw: str) -> int | None:
        try:
            return int(raw)
        except (TypeError, ValueError):
            return None

    def _draft_prefill(self, kind: str, thread_id: str) -> dict[str, str]:
        """Build To/Cc/Subject/account and the Gmail thread id for a reply/forward off a thread.
        Empty dict for a blank compose or an unknown thread."""
        detail = self._store.get_thread(thread_id)
        if detail is None:
            return {}
        messages = detail.messages or []
        last = messages[-1] if messages else None
        base_subject = detail.subject or (last.subject if last else "")
        account = detail.account
        gmail_tid = ""
        prefix = "gmail:"
        if thread_id.startswith(prefix) and not thread_id.startswith(prefix + "derived:"):
            gmail_tid = thread_id[len(prefix) :]
        fields: dict[str, str] = {
            "account": account,
            "gmail_thread_id": gmail_tid,
            "source": detail.source,
        }
        if kind in ("reply", "reply_all"):
            fields["to"] = last.from_address if last else ""
            fields["subject"] = base_subject if base_subject.lower().startswith("re:") else f"Re: {base_subject}"
            if kind == "reply_all" and last is not None:
                # Everyone on the last message's To, minus our own account.
                others = [a.strip() for a in (last.to or "").split(",") if a.strip()]
                fields["cc"] = ", ".join(a for a in others if account.lower() not in a.lower())
        elif kind == "forward":
            fields["subject"] = base_subject if base_subject.lower().startswith("fwd:") else f"Fwd: {base_subject}"
        return fields

    def _draft_create(self, origin: str | None, body: bytes) -> Response:
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_kind = parsed.get("kind")
        kind = raw_kind if isinstance(raw_kind, str) else "compose"
        raw_thread_id = parsed.get("thread_id")
        thread_id = raw_thread_id if isinstance(raw_thread_id, str) else ""
        pre = self._draft_prefill(kind, thread_id) if thread_id else {}

        def pick(key: str, fallback: str = "") -> str:
            val = parsed.get(key)
            if isinstance(val, str) and val:
                return val
            return pre.get(key, fallback)

        source = pick("source", "gmail")
        account = pick("account") or (self._store.enabled_account_addresses()[:1] or [""])[0]
        draft = self._store.create_draft(
            account=account,
            source=source,
            kind=kind,
            thread_id=thread_id,
            gmail_thread_id=pre.get("gmail_thread_id", ""),
            slack_channel=pick("slack_channel"),
            to_addr=pick("to"),
            cc_addr=pick("cc"),
            subject=pick("subject"),
            body=pick("body"),
        )
        return _json(200, draft, origin)

    def _draft_get(self, raw_id: str) -> Response:
        draft_id = self._as_int(raw_id)
        draft = self._store.get_draft(draft_id) if draft_id is not None else None
        return _json(200, draft) if draft else _json(404, {"error": "no such draft"})

    def _draft_update(self, raw_id: str, origin: str | None, body: bytes) -> Response:
        draft_id = self._as_int(raw_id)
        if draft_id is None:
            return _json(404, {"error": "no such draft"}, origin)
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        fields = {
            "account": parsed.get("account"),
            "to_addr": parsed.get("to"),
            "cc_addr": parsed.get("cc"),
            "subject": parsed.get("subject"),
            "body": parsed.get("body"),
            "slack_channel": parsed.get("slack_channel"),
        }
        fields = {k: v for k, v in fields.items() if isinstance(v, str)}
        draft = self._store.update_draft(draft_id, **fields)
        return _json(200, draft, origin) if draft else _json(404, {"error": "no such draft"}, origin)

    def _draft_delete(self, raw_id: str, origin: str | None) -> Response:
        draft_id = self._as_int(raw_id)
        ok = self._store.delete_draft(draft_id) if draft_id is not None else False
        return _json(200, {"deleted": ok}, origin) if ok else _json(404, {"error": "no such draft"}, origin)

    def _draft_ai(self, raw_id: str, origin: str | None) -> Response:
        """Fill the draft body from its thread, via the model. Writes ONLY into the draft; it can
        never send. Degrades to the unchanged draft + ``unavailable`` when the model's down."""
        draft_id = self._as_int(raw_id)
        if draft_id is None:
            return _json(404, {"error": "no such draft"}, origin)
        draft = self._store.get_draft(draft_id)
        if draft is None:
            return _json(404, {"error": "no such draft"}, origin)
        subject = draft["subject"]
        thread_body = ""
        if draft["thread_id"]:
            detail = self._store.get_thread(draft["thread_id"])
            if detail is not None:
                subject = subject or detail.subject
                thread_body = "\n\n".join(m.body_text or "" for m in detail.messages).strip()
        account_row = self._store.get_account(draft["account"])
        model = account_row.drafter_model if account_row else ""
        text = draft_reply(self._store.get_settings(), draft["account"], draft["kind"], subject, thread_body, model)
        if not text:
            return _json(200, {**draft, "unavailable": True}, origin)
        updated = self._store.update_draft(draft_id, body=text)
        return _json(200, updated or draft, origin)

    def _draft_arm(self, raw_id: str, origin: str | None) -> Response:
        """Issue the one-time send token for Scott's Send click. The only producer of a token the
        send path will accept."""
        draft_id = self._as_int(raw_id)
        token = self._store.arm_draft(draft_id) if draft_id is not None else None
        if token is None:
            return _json(409, {"error": "draft not armable (missing or already sent)"}, origin)
        return _json(200, {"token": token}, origin)

    def _draft_send(self, raw_id: str, origin: str | None, body: bytes) -> Response:
        """THE single send entry point. Requires the armed token; queues the draft for the
        extension and nudges it. No other route can set a draft to 'queued'."""
        draft_id = self._as_int(raw_id)
        if draft_id is None:
            return _json(404, {"error": "no such draft"}, origin)
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_token = parsed.get("token")
        token = raw_token if isinstance(raw_token, str) else ""
        result = self._store.send_draft(draft_id, token)
        if result is None:
            return _json(404, {"error": "no such draft"}, origin)
        if "refused" in result:
            return _json(403, {"error": result["refused"]}, origin)
        self._sync.poke()  # wake the extension to drain the send
        log.info("draft %d queued for send to %s", draft_id, result.get("account"))
        return _json(200, result, origin)

    def _sends_pending(self, query: dict[str, list[str]]) -> Response:
        account = _str_param(query, "account", "")
        if not account:
            return _json(400, {"error": "account is required"})
        return _json(200, {"sends": self._store.pending_sends(account)})

    def _sends_pending_accounts(self) -> Response:
        return _json(200, {"accounts": self._store.accounts_with_pending_sends()})

    def _sends_failures(self, query: dict[str, list[str]]) -> Response:
        """Drafts whose send failed since ``since`` (an ISO cursor), so the UI toasts them with a
        Retry. Without ``since``, returns just the current cursor to seed the poll."""
        cursor = datetime.now(UTC).isoformat()
        if not query.get("since"):
            return _json(200, {"failures": [], "cursor": cursor})
        failures = self._store.failed_sends_since(_str_param(query, "since", ""))
        return _json(200, {"failures": failures, "cursor": cursor})

    def _sends_report(self, origin: str | None, body: bytes) -> Response:
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_results = parsed.get("results")
        if not isinstance(raw_results, list):
            return _json(400, {"error": "results must be a list"}, origin)
        done = 0
        for item in raw_results:
            if not isinstance(item, dict):
                continue
            raw_id = item.get("id")
            if isinstance(raw_id, bool) or not isinstance(raw_id, int):
                continue
            error = item.get("error")
            # Not now (the Gmail tab was in view, or Scott had a compose open): the extension never
            # touched the send, so it goes back in the queue without counting as a failure.
            if item.get("retry") is True and not item.get("ok"):
                waiting_on = error if isinstance(error, str) else ""
                log.info("send %d waits: %s", raw_id, waiting_on or "no reason given")
                summary = self._store.requeue_send(raw_id, waiting_on)
            else:
                summary = self._store.complete_send(
                    raw_id, bool(item.get("ok")), error if isinstance(error, str) else ""
                )
            if summary is not None:
                done += 1
        return _json(200, {"recorded": done}, origin)

    # The per-account folder list, Gmail-style, top to bottom. Inbox and All Mail are backed
    # directly; the system folders (Starred/Sent/Drafts/Spam/Trash) are backed by their reserved
    # label once the sweep has visited them, and read 0 (greyed) until then.
    _ACCOUNT_FOLDERS = (
        ("Inbox", "inbox"),
        ("Starred", "starred"),
        ("Snoozed", "snoozed"),
        ("Sent", "sent"),
        ("Drafts", "drafts"),
        ("All Mail", "allmail"),
        ("Spam", "spam"),
        ("Trash", "trash"),
    )

    # Slack has no Sent/Drafts/Spam/Trash; archive is Bento-local. The nav shows just Inbox, Starred
    # and Archived (the same membership query as Gmail's "All Mail", relabelled so Scott can find
    # where an archived Slack conversation went).
    _SLACK_FOLDERS = (
        ("Inbox", "inbox"),
        ("Starred", "starred"),
        ("Snoozed", "snoozed"),
        ("Archived", "allmail"),
    )

    def _folder_count(self, folder_id: str, address: str, since: str | None, kind: str = "gmail") -> int:
        """The count badge for one per-account folder. Gmail Inbox mirrors Gmail's nav number --
        unread conversations in Primary. Slack has no read state, so its Inbox badge is the count of
        conversations IN the inbox (the number that means something without unread). All Mail /
        Archived queries membership; a system folder queries its reserved label (0 until the sweep
        has backed it). Counts honour the ACCOUNT's own lookback window."""
        since = self._window_since_for(address)
        if folder_id == "inbox":
            if kind in ("slack", "messages"):
                return self._store.count_threads(inbox_only=True, since=since, accounts=[address])
            return self._store.count_primary_unread(address, "gmail", since=since)
        if folder_id == "allmail":
            return self._store.count_threads(since=since, accounts=[address])
        if folder_id == "snoozed":
            return self._store.count_snoozed_threads(address)
        label_path = FOLDER_LABEL_PATHS.get(folder_id)
        label_id = self._store.label_id_by_path(label_path) if label_path else None
        if label_id is None:
            return 0
        return self._store.count_threads(since=since, accounts=[address], label_id=label_id)

    def _api_folders(self) -> Response:
        """The nav, Gmail "All inboxes" style: the All-inboxes view (the union of every enabled
        account's inbox) on top, then one section per enabled account with its Gmail-style
        folders and its own label tree. Counts honour the sync window."""
        since = self._window_since()
        enabled = self._store.enabled_account_addresses()
        settings = self._store.get_settings()
        accounts_out: list[dict[str, object]] = []
        for account in self._store.list_accounts():
            if not account.enabled:
                continue
            addr = account.address
            folder_defs = self._SLACK_FOLDERS if account.kind in ("slack", "messages") else self._ACCOUNT_FOLDERS
            folders = [
                {
                    "id": fid,
                    "label": flabel,
                    "count": self._folder_count(fid, addr, since, account.kind),
                }
                for (flabel, fid) in folder_defs
            ]
            accounts_out.append(
                {
                    **_account_json(account, settings),
                    "folders": folders,
                    # Every label used by at least one of this account's conversations, Gmail or
                    # Slack (a Slack conversation can carry a customer label just like mail).
                    "labels": [_label_json(label) for label in self._store.labels_for_account(addr)],
                }
            )
        return _json(
            200,
            {
                "all_inboxes": {
                    "id": "allinboxes",
                    "label": "All inboxes",
                    "count": self._store.count_threads(inbox_only=True, since=since, accounts=enabled),
                    # Unified LABELS section: every label in use by any account, merged by path.
                    # Opening one lists that label's conversations across all accounts together.
                    "labels": [_label_json(label) for label in self._store.labels_in_use()],
                },
                "accounts": accounts_out,
            },
        )

    def _api_labels(self) -> Response:
        return _json(200, {"labels": [_label_json(label) for label in self._store.list_labels()]})

    def _label_conversations(self, path: str, origin: str | None = None) -> Response:
        """GET /api/labels/<path>/conversations — the cross-source label history: every Gmail and Slack
        conversation carrying this exact label path, across accounts, newest first, each with source,
        account, participants and a snippet. Backs the merged view a unified label opens."""
        label_path = unquote(path[len("/api/labels/") : -len("/conversations")])
        rows = self._store.threads_for_label_path(label_path)
        conversations = self._thread_rows_json(rows)
        for row, conv in zip(rows, conversations, strict=True):
            # Normalise the date to ISO 8601 for both sources: row.date is a Gmail display string or a
            # Slack epoch string, but row.timestamp is COALESCE(ts_utc, received_at) -- ISO for both.
            conv["date"] = row.timestamp or conv.get("date", "")
        return _json(
            200,
            {"label": label_path, "conversations": conversations, "count": len(conversations)},
            origin,
        )

    def _api_settings(self) -> Response:
        return _json(200, self._store.get_settings())

    def _static(self, rel: str) -> Response:
        candidate = (self._web_dir / rel).resolve()
        if self._web_dir not in candidate.parents:
            return _json(403, {"error": "forbidden"})
        content_type = _CONTENT_TYPES.get(candidate.suffix, "application/octet-stream")
        return self._file(candidate, content_type)

    def _file(self, path: Path, content_type: str) -> Response:
        try:
            file_bytes = path.read_bytes()
        except OSError:
            return _json(404, {"error": "not found"})
        return Response(200, file_bytes, content_type)

    def _extension_page(self) -> Response:
        return Response(200, _EXTENSION_PAGE.encode("utf-8"), "text/html; charset=utf-8")

    def _extension_zip(self) -> Response:
        root = self._extension_dir
        if not root.is_dir():
            return _json(404, {"error": "extension not bundled"})
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            for item in sorted(root.rglob("*")):
                if item.is_file():
                    archive.write(item, Path("bento-chrome") / item.relative_to(root))
        return Response(
            200,
            buffer.getvalue(),
            "application/zip",
            {"Content-Disposition": 'attachment; filename="bento-chrome.zip"'},
        )

    # ---- POST ---------------------------------------------------------------

    def _post(self, path: str, origin: str | None, body: bytes) -> Response:  # noqa: PLR0911 -- _post routes each POST path to its handler (one return per route)
        with_body: dict[str, Callable[[str | None, bytes], Response]] = {
            "/api/sweep": self._sweep,
            "/api/ingest": self._ingest,
            "/api/reconcile": self._reconcile,
            "/api/inbox-truth": self._inbox_truth,
            "/api/category-truth": self._category_truth,
            "/api/label-truth": self._label_truth,
            "/api/drafts-truth": self._drafts_truth,
            "/api/actions": self._actions_submit,
            "/api/actions/report": self._actions_report,
            "/api/bodies/report": self._bodies_report,
            "/api/enumerate/report": self._enumerate_report,
            "/api/avatars/email-report": self._email_avatars_report,
            "/api/brief": self._brief_generate,
            "/api/drafts": self._draft_create,
            "/api/sends/report": self._sends_report,
            "/api/gmail-labels/ids": self._gmail_label_ids,
            "/api/diag": self._diag,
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
        if path.startswith("/api/threads/") and path.endswith("/summarize"):
            return self._thread_summarize(path, origin)
        if path.startswith("/api/nuggets/"):
            return self._nugget_action(path[len("/api/nuggets/") :], origin)
        if path.startswith("/api/drafts/"):
            return self._draft_action(path[len("/api/drafts/") :], origin, body)
        return _json(404, {"error": "not found"})

    def _draft_action(self, rest: str, origin: str | None, body: bytes) -> Response:
        """POST /api/drafts/<id>/ai, /arm, /send or /unqueue."""
        draft_id, _, action = rest.partition("/")
        if action == "ai":
            return self._draft_ai(draft_id, origin)
        if action == "arm":
            return self._draft_arm(draft_id, origin)
        if action == "send":
            return self._draft_send(draft_id, origin, body)
        if action == "unqueue":
            draft_id_int = self._as_int(draft_id)
            draft = self._store.unqueue_draft(draft_id_int) if draft_id_int is not None else None
            return _json(200, draft, origin) if draft else _json(404, {"error": "no such draft"}, origin)
        return _json(404, {"error": "not found"}, origin)

    # ---- PATCH / DELETE routing ---------------------------------------------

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

    # ---- accounts -----------------------------------------------------------

    def _api_accounts(self) -> Response:
        """The approved accounts (with unread and stored-message counts), plus ``pending``: the
        accounts detected but not yet approved, which store nothing until Scott approves them."""
        settings = self._store.get_settings()
        unread = self._store.unread_counts_by_account()
        stored = self._store.message_counts_by_account()
        accounts = []
        for a in self._store.list_accounts():
            row = _account_json(a, settings)
            row["unread"] = unread.get(a.address, 0)
            row["message_count"] = stored.get(a.address, 0)
            accounts.append(row)
        pending = [_account_json(a, settings) for a in self._store.list_accounts(status="pending")]
        return _json(200, {"accounts": accounts, "pending": pending})

    def _account_delete(self, raw_id: str, origin: str | None) -> Response:
        """Delete an account and everything Bento holds for it (Gmail and Slack are untouched).
        Returns the rows removed per table."""
        try:
            account_id = int(raw_id)
        except ValueError:
            return _json(404, {"error": "no such account"}, origin)
        removed = self._store.delete_account(account_id)
        if removed is None:
            return _json(404, {"error": "no such account"}, origin)
        return _json(200, {"deleted": account_id, "removed": removed}, origin)

    def _account_update(self, raw_id: str, origin: str | None, body: bytes) -> Response:  # noqa: PLR0911 -- _account_update returns a distinct outcome per validation step
        try:
            account_id = int(raw_id)
        except ValueError:
            return _json(404, {"error": "no such account"}, origin)
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        fields, error = _account_update_fields(parsed)
        if error is not None:
            return _json(400, {"error": error}, origin)
        settings = self._store.get_settings()
        # A model override must match the account's provider (derived fail-closed from its address):
        # OpenRouter ids are vendor-prefixed ('anthropic/...'), Vertex ids are bare ('claude-...').
        # This is what stops a Red Hat account ever being pointed at an OpenRouter model.
        current = self._store.update_account(account_id)  # no-op update: fetch the row to read provider
        if current is None:
            return _json(404, {"error": "no such account"}, origin)
        provider = _account_provider(current.address, settings)
        for field_name in ("summarizer_model", "drafter_model"):
            value = fields.get(field_name)
            if not isinstance(value, str) or not value:
                continue  # '' clears to the provider default; always allowed
            is_or_id = "/" in value
            if provider == "openrouter" and not is_or_id:
                return _json(
                    400,
                    {"error": f"{field_name} must be an OpenRouter model id for this account"},
                    origin,
                )
            if provider == "vertex" and is_or_id:
                return _json(400, {"error": f"{field_name} must be a Vertex model id for this account"}, origin)
        account = self._store.update_account(account_id, **fields)
        if account is None:
            return _json(404, {"error": "no such account"}, origin)
        return _json(200, _account_json(account, settings), origin)

    # ---- labels -------------------------------------------------------------

    def _snooze(self, origin: str | None, body: bytes) -> Response:
        """Snooze threads until ``until`` (ISO timestamp), or cancel their snooze when ``until`` is
        empty. The thread leaves every inbox view until it is due; a Gmail thread's snooze or
        unsnooze is queued for the extension to mirror in Gmail."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_ids = parsed.get("thread_ids")
        until = parsed.get("until") or ""
        if not isinstance(raw_ids, list) or not isinstance(until, str):
            return _json(400, {"error": "thread_ids and until are required"}, origin)
        thread_ids = [t for t in raw_ids if isinstance(t, str)]
        if until:
            done = sum(1 for tid in thread_ids if self._store.snooze_thread(tid, until))
        else:
            done = sum(1 for tid in thread_ids if self._store.unsnooze_thread(tid))
        log.info("snooze until=%r applied to %d thread(s)", until, done)
        if done:
            self._sync.poke()  # wake the parked extension long-poll to mirror it in Gmail promptly
        return _json(200, {"applied": done}, origin)

    def _label_create(self, origin: str | None, body: bytes) -> Response:
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        name = parsed.get("name")
        if not isinstance(name, str) or not name.strip():
            return _json(400, {"error": "name is required"}, origin)
        raw_parent = parsed.get("parent_id")
        if raw_parent is not None and (isinstance(raw_parent, bool) or not isinstance(raw_parent, int)):
            return _json(400, {"error": "parent_id must be an integer"}, origin)
        raw_color = parsed.get("color", "")
        color = raw_color if isinstance(raw_color, str) else ""
        try:
            label = self._store.create_label(name, raw_parent, color)
        except ValueError:
            return _json(409, {"error": "label already exists"}, origin)
        return _json(200, _label_json(label), origin)

    def _label_update(self, raw_id: str, origin: str | None, body: bytes) -> Response:
        try:
            label_id = int(raw_id)
        except ValueError:
            return _json(404, {"error": "no such label"}, origin)
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        fields, error = _label_update_fields(parsed)
        if error is not None:
            return _json(400, {"error": error}, origin)
        try:
            label = self._store.update_label(label_id, **fields)
        except ValueError as exc:
            return _json(400, {"error": str(exc)}, origin)
        if label is None:
            return _json(404, {"error": "no such label"}, origin)
        return _json(200, _label_json(label), origin)

    def _label_delete(self, raw_id: str, origin: str | None) -> Response:
        try:
            label_id = int(raw_id)
        except ValueError:
            return _json(404, {"error": "no such label"}, origin)
        if not self._store.delete_label(label_id):
            return _json(404, {"error": "no such label"}, origin)
        return _json(200, {"deleted": label_id}, origin)

    def _message_labels(self, path: str, origin: str | None, body: bytes) -> Response:
        message_id = unquote(path[len("/api/messages/") : -len("/labels")])
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        ids = self._store.set_message_labels(message_id, _int_list(parsed.get("add")), _int_list(parsed.get("remove")))
        if ids is None:
            return _json(404, {"error": "no such message"}, origin)
        # Filing under a customer label may have queued a Gmail delabel (item 6); wake the extension
        # to drain it. Cheap no-op when nothing was queued.
        self._sync.poke()
        return _json(200, {"label_ids": ids}, origin)

    def _ingest(self, origin: str | None, body: bytes) -> Response:
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        payload = parsed
        raw_account = payload.get("account", "")
        account = raw_account if isinstance(raw_account, str) else ""
        raw_source = payload.get("source", DEFAULT_SOURCE)
        default_source = raw_source if isinstance(raw_source, str) else DEFAULT_SOURCE
        raw_messages = payload.get("messages", [])
        if not isinstance(raw_messages, list):
            return _json(400, {"error": "messages must be a list"}, origin)
        try:
            messages = [IngestMessage.from_json(item, default_source) for item in raw_messages]
        except (TypeError, ValueError) as exc:
            return _json(400, {"error": str(exc)}, origin)
        # The Gmail view this scrape came from (hash minus the '#': "inbox", "label/Events",
        # "search/...", "sent", "all"). It decides inbox membership: a message seen in the
        # inbox view (or carrying the INBOX label) is in the inbox; one seen only in a label
        # or search view is not. An absent view leaves membership unchanged.
        view = _batch_view(payload)
        messages = [
            replace(msg, in_inbox=_inbox_membership(msg.source, view, _raw_source_labels(raw)))
            for raw, msg in zip(raw_messages, messages, strict=False)
        ]
        # Record the account the moment it's seen, so Settings can offer it for approval. A new
        # account lands pending and stores nothing until Scott approves it. Idempotent. A source may
        # carry a friendlier display name (Slack's workspace name) used only when first created.
        raw_account_name = payload.get("account_name")
        account_name = raw_account_name if isinstance(raw_account_name, str) else ""
        if account:
            self._store.upsert_account(default_source, account, account_name)
            # A disabled, pending or dismissed account stores nothing: detect it (so it shows in
            # Settings to be approved or re-enabled) but drop its batch. Existing mail stays.
            if not self._store.is_account_enabled(account):
                return _json(200, {"stored": 0, "threads": 0, "skipped": "account disabled"}, origin)
        # DIAGNOSTIC: log sampled settings-table row HTML to learn where the full label path lives.
        label_diag = payload.get("label_diag")
        if isinstance(label_diag, list) and label_diag:
            log.info(
                "label diag: account=%s row_count=%s rows=%s",
                account,
                payload.get("label_row_count"),
                label_diag,
            )
        self._ingest_label_catalog(
            default_source,
            payload.get("labels"),
            account,
            complete=payload.get("labels_complete") is True,
        )
        # A reason for the inbox-membership audit. Note upsert no longer SETS membership from the
        # view (it only keeps existing rows and zeroes new ones); this reason just annotates a row.
        reason = "inbox-scrape" if (view == "inbox" or view.startswith("category/")) else "label-ingest"
        stored, threads, new_rows = self._store.upsert_messages(account, messages, reason=reason)
        # Drop the folded view label: an older extension appends the current view's label to every
        # row, which a stale render makes wrong. Keep only the per-row chips Gmail actually drew.
        self._ingest_source_labels(account, raw_messages, messages, exclude_label=_folded_view_label(view))
        if payload.get("gmail_label_truth") is True and default_source == "gmail":
            self._ingest_gmail_user_labels(account, raw_messages, messages)
        # A drafts batch (the in:draft sweep) is the account's own mail but NOT sent mail, so it must
        # not be swept into Sent here; the Drafts label is owned by the drafts-truth pass instead.
        if stored and default_source == "gmail" and payload.get("drafts") is not True:
            self._store.label_own_mail_sent(account)
        # Ingest NEVER sets inbox membership from a view and NEVER reconciles: the URL hash leads the
        # rendered list, so any view-based inference is unsafe. Membership (in and out) is owned only
        # by set_inbox_truth(), fed by the confirmed #search/in:inbox page-through (/api/inbox-truth).
        if stored:
            self._sync.note_ingest()
        log.info("ingested %d message(s) across %d thread(s)", stored, len(threads))
        # ``new`` is the count of genuinely NEW messages (inserts, not re-scrape updates). The
        # extension triggers its quick freshness sweep only when new > 0, so a foreground tab
        # re-sending rows whose snippet/relative-date mutated no longer fires a sweep every few
        # seconds (the quick-sweep "burst").
        return _json(200, {"stored": stored, "threads": len(threads), "new": new_rows}, origin)

    def _reconcile(self, origin: str | None, body: bytes) -> Response:  # noqa: ARG002 — (origin, body) is the fixed handler signature
        """Reconcile one account's inbox from a COMPLETE paged scrape: the background sweep
        pages the whole inbox back to the window, then posts every source_message_id it saw.
        Anything in that account's inbox, within the sync window, not in the set has been
        archived in Gmail -> dropped. Uses the window cutoff as the floor."""
        # DISABLED pending the #search/in:inbox truth path. The old reconcile inferred the inbox
        # from a view-based sweep whose rendered list lagged the URL hash, so it wrongly archived
        # (and, via the old upsert, re-added) hundreds of rows. Membership is now owned solely by
        # set_inbox_truth() fed by a confirmed in:inbox search page-through. Until that is wired and
        # verified against Gmail's own count, reconcile does nothing rather than risk the truth DB.
        log.info("reconcile refused: disabled pending the in:inbox search-truth path")
        return _json(200, {"archived": 0, "skipped": "reconcile disabled pending search-truth path"}, origin)

    def _inbox_truth(self, origin: str | None, body: bytes) -> Response:
        """Authoritative inbox membership from a COMPLETE #search/in:inbox page-through. The sweep
        confirms the rendered search really is in:inbox, pages to the window edge, and posts every
        source_message_id it saw -- that set IS the inbox across every category. The server sets
        exactly those rows (within the window) to in_inbox=1 and every other in-window row to 0.
        ``complete`` must be true: a truncated or unconfirmed sweep is rejected, never half-applied,
        so the truth DB is only ever rewritten from a clean full read."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_account = parsed.get("account")
        account = raw_account if isinstance(raw_account, str) else ""
        # source keys the truth to the right id namespace (gmail:/slack:); Slack's backfill posts
        # source="slack", the Gmail sweep omits it and defaults to gmail. Only known sources are honoured.
        raw_source = parsed.get("source")
        source = raw_source if raw_source in ("gmail", "slack", "messages") else "gmail"
        raw_ids = parsed.get("ids")
        ids = [i for i in raw_ids if isinstance(i, str)] if isinstance(raw_ids, list) else []
        complete = parsed.get("complete") is True
        # removals:false marks the QUICK, add-only first-page pass for freshness between full passes.
        # It only adds new inbox rows (never archives), so it needs neither a complete page-through nor
        # the empty-set guard -- an empty quick pass is simply "no new mail".
        removals = parsed.get("removals") is not False
        if not account:
            return _json(400, {"error": "account is required"}, origin)
        if removals:
            if not complete:
                log.info("inbox-truth rejected for %s: sweep not complete", account)
                return _json(200, {"applied": False, "skipped": "sweep incomplete"}, origin)
            if not ids:
                # A confirmed, complete in:inbox sweep that saw nothing means an empty inbox is
                # possible, but an empty id list is indistinguishable from a failed scrape -- refuse
                # rather than risk emptying the inbox. Prime re-pulls truth if it is really empty.
                log.info("inbox-truth rejected for %s: empty id set", account)
                return _json(200, {"applied": False, "skipped": "empty id set"}, origin)
        if not ids:
            return _json(200, {"applied": True, "added": 0, "removed": 0, "quick": True}, origin)
        seen = {f"{source}:{i}" for i in ids}
        # Messages has no server-side in:inbox search: the extension proves membership only for the
        # recency-ordered, fully-drawn TOP of the conversation list and sends a removal floor, so only
        # conversations newer than it are swept and older, possibly virtualised ones are left alone.
        removals, floor = _resolve_messages_floor(parsed, source, removals, self._window_since_for(account))
        added, removed = self._store.set_inbox_truth(account, source, seen, floor=floor, remove=removals)
        if removals and source == "gmail" and floor:
            # A complete inbox still listing what Scott archived or trashed means Gmail dropped it.
            repushed, restored = self._store.repush_unapplied(account, seen, floor)
            if repushed or restored:
                log.info("inbox drift %s: %d re-queued, %d given back to the inbox", account, repushed, restored)
            if repushed:
                self._sync.poke()
        log.info(
            "inbox-truth %s (%s): +%d into inbox, -%d out, from a %d-id %s sweep",
            account,
            source,
            added,
            removed,
            len(ids),
            "full" if removals else "quick",
        )
        return _json(200, {"applied": True, "added": added, "removed": removed}, origin)

    def _category_truth(self, origin: str | None, body: bytes) -> Response:
        """Authoritative membership of ONE inbox category from a COMPLETE #search/category:X in:inbox
        page-through, confirmed by the search box. The seen ids ARE that category's inbox mail: link
        exactly those inbox rows (in window) to the category label and unlink the rest. An EMPTY set
        is legitimate here (an empty category) as long as complete is true, so it is applied; an
        incomplete sweep is rejected rather than half-applied. Primary is never stored -- it is the
        inbox remainder, derived in the nav/UI."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_account = parsed.get("account")
        account = raw_account if isinstance(raw_account, str) else ""
        raw_category = parsed.get("category")
        category = raw_category if isinstance(raw_category, str) else ""
        raw_ids = parsed.get("ids")
        ids = [i for i in raw_ids if isinstance(i, str)] if isinstance(raw_ids, list) else []
        complete = parsed.get("complete") is True
        label_path = CATEGORY_LABEL_PATHS.get(category.lower())
        if not account or not label_path:
            return _json(400, {"error": "account and a known category are required"}, origin)
        if category.lower() == "primary":
            return _json(200, {"applied": False, "skipped": "primary is derived"}, origin)
        if not complete:
            reason = parsed.get("reason")
            log.info(
                "category-truth rejected for %s/%s: sweep not complete (%d ids, reason=%s)",
                account,
                category,
                len(ids),
                reason if isinstance(reason, str) and reason else "?",
            )
            return _json(200, {"applied": False, "skipped": "sweep incomplete"}, origin)
        seen = {f"gmail:{i}" for i in ids}
        added, removed = self._store.set_category_truth(
            account, "gmail", label_path, seen, floor=self._window_since_for(account)
        )
        log.info(
            "category-truth %s/%s: +%d, -%d, from a %d-id sweep",
            account,
            category,
            added,
            removed,
            len(ids),
        )
        return _json(200, {"applied": True, "added": added, "removed": removed}, origin)

    def _label_truth(self, origin: str | None, body: bytes) -> Response:
        """Authoritative membership of ONE user label from a COMPLETE #search/label:"X" page-through,
        the search box confirmed. The seen ids ARE that label's mail: link exactly those rows (in
        window) to the label and unlink the rest. Only gmail-sourced, non-reserved labels are owned
        (set_label_truth guards this), so folder/category and manual Bento labels are never disturbed.
        An EMPTY set is accepted when complete (a label with no mail in the window); an incomplete
        sweep is rejected rather than half-applied."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_account = parsed.get("account")
        account = raw_account if isinstance(raw_account, str) else ""
        raw_path = parsed.get("label")
        label_path = raw_path if isinstance(raw_path, str) else ""
        raw_ids = parsed.get("ids")
        ids = [i for i in raw_ids if isinstance(i, str)] if isinstance(raw_ids, list) else []
        complete = parsed.get("complete") is True
        if not account or not label_path:
            return _json(400, {"error": "account and label are required"}, origin)
        if not complete:
            reason = parsed.get("reason")
            log.info(
                "label-truth rejected for %s/%s: sweep not complete (%d ids, reason=%s)",
                account,
                label_path,
                len(ids),
                reason if isinstance(reason, str) and reason else "?",
            )
            return _json(200, {"applied": False, "skipped": "sweep incomplete"}, origin)
        seen = {f"gmail:{i}" for i in ids}
        added, removed = self._store.set_label_truth(
            account, "gmail", label_path, seen, floor=self._window_since_for(account)
        )
        log.info(
            "label-truth %s/%s: +%d, -%d, from a %d-id sweep",
            account,
            label_path,
            added,
            removed,
            len(ids),
        )
        return _json(200, {"applied": True, "added": added, "removed": removed}, origin)

    def _drafts_truth(self, origin: str | None, body: bytes) -> Response:
        """Authoritative membership of the Drafts folder from a COMPLETE #search/in:draft page-through.
        The seen ids ARE that account's current Gmail drafts: link exactly those rows (in window) to
        the reserved Drafts label and unlink the rest, so a draft sent or discarded in Gmail leaves
        the folder. An EMPTY set is accepted when complete (no drafts left); an incomplete sweep is
        rejected rather than half-applied, so a truncated read can never empty the folder."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_account = parsed.get("account")
        account = raw_account if isinstance(raw_account, str) else ""
        raw_ids = parsed.get("ids")
        ids = [i for i in raw_ids if isinstance(i, str)] if isinstance(raw_ids, list) else []
        complete = parsed.get("complete") is True
        if not account:
            return _json(400, {"error": "account is required"}, origin)
        if not complete:
            reason = parsed.get("reason")
            log.info(
                "drafts-truth rejected for %s: sweep not complete (%d ids, reason=%s)",
                account,
                len(ids),
                reason if isinstance(reason, str) and reason else "?",
            )
            return _json(200, {"applied": False, "skipped": "sweep incomplete"}, origin)
        seen = {f"gmail:{i}" for i in ids}
        added, removed = self._store.set_drafts_truth(account, "gmail", seen, floor=self._window_since_for(account))
        log.info("drafts-truth %s: +%d, -%d, from a %d-id sweep", account, added, removed, len(ids))
        return _json(200, {"applied": True, "added": added, "removed": removed}, origin)

    # ---- actions (archive/delete/read/unread/star) --------------------------
    # The UI issues an action; Bento applies it at once and queues it for the extension to
    # mirror in Gmail in that account's background tab. The extension pulls /api/actions/pending,
    # applies each, and reports via /api/actions/report; a Gmail refusal rolls Bento back.

    _ACTION_NAMES = ("archive", "trash", "read", "unread", "star", "unstar")

    def _actions_submit(self, origin: str | None, body: bytes) -> Response:
        """Apply an action to one or more threads in Bento and queue it for the extension."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        action = parsed.get("action")
        raw_ids = parsed.get("thread_ids")
        if action not in self._ACTION_NAMES or not isinstance(raw_ids, list):
            return _json(400, {"error": "action and thread_ids are required"}, origin)
        thread_ids = [t for t in raw_ids if isinstance(t, str)]
        results = [
            summary
            for tid in thread_ids
            if (summary := self._store.perform_action(action, tid, actor="web")) is not None
        ]
        # If anything was queued for Gmail, nudge the parked extension long-poll so a background
        # tab drains it promptly instead of waiting for the next poll.
        if any(r["state"] == "queued" for r in results):
            self._sync.poke()
        log.info("action %s applied to %d thread(s)", action, len(results))
        return _json(200, {"applied": len(results), "actions": results}, origin)

    def _actions_pending(self, query: dict[str, list[str]]) -> Response:
        """The extension pulls the queued actions for one account (marked 'sent' as handed out)."""
        account = _str_param(query, "account", "")
        if not account:
            return _json(400, {"error": "account is required"})
        return _json(200, {"actions": self._store.pending_actions(account)})

    def _actions_pending_accounts(self) -> Response:
        """The accounts that have queued actions, without marking any sent -- so the extension
        opens a background tab only for accounts that actually need mirroring."""
        return _json(200, {"accounts": self._store.accounts_with_pending_actions()})

    def _actions_report(self, origin: str | None, body: bytes) -> Response:
        """The extension reports the outcome of each mirrored action. A Gmail refusal is retried a
        few times, then rolls Bento back. A ``retry`` result (the account's Gmail tab was not ready,
        so nothing was attempted) is held pending with a backoff instead, and only fails after it
        has waited out its budget -- so a tab that is briefly not ready never bounces the mail back."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_results = parsed.get("results")
        if not isinstance(raw_results, list):
            return _json(400, {"error": "results must be a list"}, origin)
        done = 0
        for item in raw_results:
            if not isinstance(item, dict):
                continue
            raw_id = item.get("id")
            if isinstance(raw_id, bool) or not isinstance(raw_id, int):
                continue
            ok = bool(item.get("ok"))
            # A not-ready Gmail tab reports retry=true: transient, so hold the action rather than
            # spending one of its (terminal) refusal tries.
            retry = bool(item.get("retry"))
            error = item.get("error")
            # Item 6 dry-run: the extension reports what it WOULD have stripped; log it for the UI.
            dry = item.get("dry_run_labels")
            if isinstance(dry, list) and dry:
                self._store.record_label_mirror_dryrun(raw_id, [p for p in dry if isinstance(p, str)])
            # A relabel reports the Gmail label ids it resolved, so the next one need not search.
            label_ids = item.get("label_ids")
            if isinstance(label_ids, dict) and label_ids:
                self._store.record_gmail_label_ids(raw_id, label_ids)
            if retry:
                summary = self._store.hold_action_not_ready(raw_id)
            else:
                summary = self._store.complete_action(raw_id, ok, error if isinstance(error, str) else "")
            if summary is not None:
                done += 1
        return _json(200, {"recorded": done}, origin)

    # ---- Body backfill (the extension fills bodies from Gmail's om endpoint) ------------

    def _bodies_pending(self, query: dict[str, list[str]]) -> Response:
        """One batch of Gmail messages needing a body, newest first, for the given account."""
        account = _str_param(query, "account", "")
        if not account:
            return _json(400, {"error": "account is required"})
        raw_limit = _str_param(query, "limit", "")
        limit = int(raw_limit) if raw_limit.isdigit() else _BODY_BATCH
        bodies = self._store.messages_needing_body(account, limit=limit)
        return _json(200, {"bodies": bodies})

    def _bodies_pending_accounts(self) -> Response:
        """Accounts with any Gmail message still missing a body, so the extension opens a tab only
        when there is work to do. Empty once the backfill has caught up."""
        return _json(200, {"accounts": self._store.accounts_needing_body()})

    def _bodies_stats(self) -> Response:
        """Coverage for the backfill: total Gmail rows and how many carry a real body."""
        return _json(200, self._store.body_backfill_stats())

    def _bodies_report(self, origin: str | None, body: bytes) -> Response:
        """The extension posts the fetched RFC 822 source for each message; we store it in place
        (keyed on the exact message_id) and re-index FTS. A thin/failed fetch is simply skipped."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_bodies = parsed.get("bodies")
        if not isinstance(raw_bodies, list):
            return _json(400, {"error": "bodies must be a list"}, origin)
        stored = 0
        rejected = 0
        for item in raw_bodies:
            if not isinstance(item, dict):
                continue
            message_id = item.get("message_id")
            eml = item.get("eml")
            if not isinstance(message_id, str) or not isinstance(eml, str) or not eml:
                continue
            # Proof trail (per Prime): log the id the extension keyed the om fetch on against the
            # Message-ID the returned source actually carries. When they disagree across rows of a
            # thread, the fetch resolved to the wrong message.
            sent_id = item.get("sent_id")
            parsed_eml = parse_eml(eml)
            got_mid = parsed_eml.message_id if parsed_eml is not None else ""
            accepted = self._store.set_message_body(message_id, eml)
            log.info(
                "bodies/report item: row=%s sent=%s got-Message-ID=%s accepted=%s",
                message_id,
                sent_id if isinstance(sent_id, str) else "?",
                got_mid or "?",
                accepted,
            )
            if accepted:
                stored += 1
            else:
                rejected += 1
        # Rows the extension attempted but could not fetch at all (no 2xx raw source) never reach
        # set_message_body, so count them here too: without this they stay bodyless with an unchanged
        # miss count and are re-handed-out every cycle (the empty-body retry loop). A 429-throttled run
        # reports none of these, so a transient rate-limit never burns a miss.
        raw_misses = parsed.get("misses")
        missed = 0
        if isinstance(raw_misses, list):
            for mid in raw_misses:
                if isinstance(mid, str) and mid:
                    self._store.note_body_miss(mid)
                    missed += 1
        log.info(
            "bodies/report: received=%d stored=%d rejected=%d missed=%d", len(raw_bodies), stored, rejected, missed
        )
        return _json(200, {"stored": stored}, origin)

    def _enumerate_pending(self, query: dict[str, list[str]]) -> Response:
        """Gmail threads whose stored source implies more messages than we hold rows for. The
        extension opens each thread's conversation and reads every message id, so the missing replies
        (middle and sent messages, never seen as a list row) become their own rows."""
        account = _str_param(query, "account", "")
        raw_limit = _str_param(query, "limit", "")
        limit = int(raw_limit) if raw_limit.isdigit() else _BODY_BATCH
        threads = self._store.threads_needing_enumeration(account, limit=limit)
        if threads:
            # Diag: which threads are short and by how much, before the extension opens any tab.
            log.info(
                "enumerate/pending: account=%s flagged=%d %s",
                account or "*",
                len(threads),
                " ".join(f"{t['thread_hex']}(want={t['want']},have={t['have']})" for t in threads),
            )
        return _json(200, {"threads": threads})

    def _enumerate_pending_accounts(self) -> Response:
        """Accounts with any thread short of its implied message count, so the extension opens a tab
        only when there is enumeration work to do."""
        # Server-side shortcut first: add the first message of any short thread missing it (the thread
        # hex is its id), so the common 'original email missing' case is fixed without a DOM read and the
        # backfill fills it. Runs on this cheap polled probe so newly-synced threads are caught without a
        # restart. Idempotent; only the middle/sent replies then need the extension's enumeration.
        added = self._store.ensure_first_message_rows(limit=500)
        if added:
            self._sync.note_ingest()
            log.info("enumerate/accounts: added %d first-message rows via thread-hex shortcut", added)
        return _json(200, {"accounts": self._store.accounts_needing_enumeration()})

    def _enumerate_report(self, origin: str | None, body: bytes) -> Response:
        """The extension posts every message id it read off one thread's conversation; we create a
        bodyless row for each we do not already hold, and the per-message backfill fills it (under the
        Message-ID guard). ``{account, thread_hex, message_hexes:[...]}`` -> ``{added}``."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        account = parsed.get("account")
        thread_hex = parsed.get("thread_hex")
        raw_hexes = parsed.get("message_hexes")
        if not isinstance(thread_hex, str) or not thread_hex or not isinstance(raw_hexes, list):
            return _json(400, {"error": "thread_hex (str) and message_hexes (list) are required"}, origin)
        hexes = [h for h in raw_hexes if isinstance(h, str) and h.strip()]
        added = self._store.add_enumerated_messages(account if isinstance(account, str) else "", thread_hex, hexes)
        self._store.note_enumeration(thread_hex, added)
        if added:
            self._sync.note_ingest()
        # Diag: what the conversation yielded against what the server expected (``want``). ``found`` is
        # the raw count the extension read; ``short`` is true when it still came back under target, so a
        # conversation that could not be fully read is visible instead of silently looking complete.
        want = parsed.get("want")
        found = parsed.get("found")
        want_n = int(want) if isinstance(want, int) else 0
        found_n = int(found) if isinstance(found, int) else len(hexes)
        log.info(
            "enumerate/report: thread=%s want=%d found=%d discovered=%d added=%d short=%s",
            thread_hex,
            want_n,
            found_n,
            len(hexes),
            added,
            bool(want_n and found_n < want_n),
        )
        return _json(200, {"added": added}, origin)

    # ---- Avatars (Bento-served cache of Slack profile photos) ---------------------------

    def _avatar(self, query: dict[str, list[str]]) -> Response:
        """Serve a sender's profile photo as cached bytes. ``?u=<slack-cdn-url>`` (the avatar_url the
        scrape stored). Fetches the URL once, caches the bytes for 7 days, and serves them so the UI
        never hits Slack's CDN. A miss returns 404 and the UI falls back to a coloured initial."""
        url = _str_param(query, "u", "")
        # SSRF boundary: only an https Slack-CDN URL that a trusted scrape actually stored is fetched.
        parts = urlsplit(url)
        host = (parts.hostname or "").lower()
        if (
            parts.scheme != "https"
            or not (host == _AVATAR_HOST_SUFFIX.lstrip(".") or host.endswith(_AVATAR_HOST_SUFFIX))
            or not self._store.avatar_url_is_known(url)
        ):
            return _json(404, {"error": "unknown avatar"})

        cached = self._store.get_cached_avatar(url)
        if cached is not None:
            image_bytes, content_type, fetched_at, missing = cached
            if _avatar_fresh(fetched_at):
                if missing or not image_bytes:
                    return _json(404, {"error": "no avatar"})
                return Response(200, image_bytes, content_type or "image/jpeg", {"Cache-Control": "max-age=86400"})

        fetched = _fetch_avatar_bytes(url)
        if fetched is None:
            self._store.put_cached_avatar(url, url, None, "", missing=True)
            return _json(404, {"error": "avatar unavailable"})
        image_bytes, content_type = fetched
        self._store.put_cached_avatar(url, url, image_bytes, content_type)
        return Response(200, image_bytes, content_type or "image/jpeg", {"Cache-Control": "max-age=86400"})

    def _media(self, query: dict[str, list[str]]) -> Response:
        """Serve a Messages photo as the bytes the content script captured and Bento stored. ``?id=``
        is the media id a stored message references (via its ``photos``). No origin is ever fetched --
        these are local bytes -- so there is no SSRF surface; an unknown id is a 404 and the reader
        simply shows nothing. Only a passive raster type (``SAFE_IMAGE_MIME_TYPES``) is served -- never
        ``image/svg+xml``, which could run script on Bento's origin -- and ``nosniff`` stops the browser
        second-guessing the declared type, so a stored blob can never be rendered as active content."""
        media_id = _str_param(query, "id", "")
        if not media_id:
            return _json(400, {"error": "id is required"})
        found = self._store.get_media(media_id)
        if found is None:
            return _json(404, {"error": "unknown media"})
        image_bytes, content_type = found
        if content_type not in SAFE_IMAGE_MIME_TYPES:
            return _json(404, {"error": "unknown media"})
        return Response(
            200, image_bytes, content_type, {"Cache-Control": "max-age=86400", "X-Content-Type-Options": "nosniff"}
        )

    def _email_avatars_pending(self) -> Response:
        """A batch of Gmail sender emails not yet resolved to a Slack photo, for the lookupByEmail
        drain. Empty once every sender has been looked up (hit or miss) within the TTL."""
        return _json(200, {"emails": self._store.emails_needing_avatar_lookup()})

    def _email_avatars_stats(self) -> Response:
        """Sender-photo coverage: distinct Gmail senders, how many resolved to a photo, how many not."""
        return _json(200, self._store.email_avatar_stats())

    def _email_avatars_report(self, origin: str | None, body: bytes) -> Response:
        """The Slack tab reports each email's lookup result; we cache it (hit or miss) and, on a hit,
        stamp the photo onto that sender's Gmail messages. ``image_url`` empty/absent is a miss."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        results = parsed.get("results")
        if not isinstance(results, list):
            return _json(400, {"error": "results must be a list"}, origin)
        stamped = 0
        recorded = 0
        for item in results:
            if not isinstance(item, dict):
                continue
            email = item.get("email")
            if not isinstance(email, str) or "@" not in email:
                continue
            image_url = item.get("image_url")
            url = image_url if isinstance(image_url, str) else ""
            stamped += self._store.record_email_avatar(email, url)
            recorded += 1
        return _json(200, {"recorded": recorded, "stamped": stamped}, origin)

    def _label_mirror_recent(self, query: dict[str, list[str]]) -> Response:
        """The recent dry-run @-label strip observations for one account, for the Settings panel."""
        account = _str_param(query, "account", "")
        if not account:
            return _json(400, {"error": "account is required"})
        return _json(200, {"recent": self._store.recent_label_mirror(account)})

    def _actions_failures(self, query: dict[str, list[str]]) -> Response:
        """Actions rolled back after a Gmail refusal, newer than ``since`` -- so the UI can toast
        them. Without ``since``, returns the current max id to seed the poll (no failures)."""
        if not query.get("since"):
            return _json(200, {"failures": [], "max_id": self._store.max_action_id()})
        since = _int_param(query, "since", 0)
        failures = self._store.failed_actions_since(since)
        return _json(200, {"failures": failures, "max_id": self._store.max_action_id()})

    def _diag(self, origin: str | None, body: bytes) -> Response:
        """Accept a small privacy-safe diagnostics report from the extension (no message
        content), log a one-line summary of whatever keys it carried, and acknowledge. Nothing
        is stored: the point is to see, in the server log, why a page scraped the way it did."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        summary = " ".join(f"{key}={_diag_shape(parsed[key])}" for key in sorted(parsed))
        log.info("diag report: %s", summary)
        return _json(200, {"ok": True}, origin)

    def _ingest_label_catalog(self, source: str, catalog: object, account: str = "", *, complete: bool = False) -> None:
        """Resolve an optional label catalog carried by an ingest payload. Each entry maps a
        source label to a Bento label; a malformed entry is skipped, never raised.

        When ``complete`` is set the catalog is the account's FULL label list (from the dedicated
        settings/labels scrape): reconcile to it, so renamed/deleted Gmail labels are dropped. A
        partial catalog (the handful of labels a sweep tab happened to render) is additive only --
        it must never delete, so ``complete`` is false for it and it just find-or-creates."""
        if not isinstance(catalog, list):
            return
        specs = [spec for spec in (SourceLabel.from_json(entry, source) for entry in catalog) if spec is not None]
        if complete and account:
            # Diagnostic (full label sync bring-up): log what the extension's complete catalog carries,
            # so a missing branch of the tree (e.g. the Team labels) is visible server-side without
            # needing to see the browser. Sample a few paths and count any that look like Team labels.
            paths = sorted(s.path for s in specs)
            teams = [p for p in paths if "team" in p.lower()]
            log.info(
                "label catalog complete: account=%s count=%d team=%d sample=%s teams=%s",
                account,
                len(paths),
                len(teams),
                paths[:3] + paths[-3:],
                teams[:5],
            )
            self._store.reconcile_label_catalog(source, account, specs)
            return
        for spec in specs:
            self._store.find_or_create_source_label(spec, account)

    def _ingest_source_labels(
        self,
        account: str,
        raw_messages: list[object],
        messages: list[IngestMessage],
        exclude_label: str = "",
    ) -> None:
        """Apply each message's optional ``source_labels`` list after it is upserted, so the
        message carries exactly the Bento labels its source labels resolve to. ``exclude_label`` is
        the view's folded label (if any): it is dropped, because an older extension folds the
        current view's label onto every row it scraped, and a stale render makes that wrong (see
        _folded_view_label). Only the chips Gmail actually drew on each row survive."""
        for raw_item, message in zip(raw_messages, messages, strict=False):
            if not isinstance(raw_item, dict):
                continue
            raw_labels = raw_item.get("source_labels")
            if not isinstance(raw_labels, list):
                continue
            source_label_ids = [
                item for item in raw_labels if isinstance(item, str) and (not exclude_label or item != exclude_label)
            ]
            self._store.sync_message_source_labels(
                derive_message_id(account, message), message.source, source_label_ids
            )

    def _ingest_gmail_user_labels(
        self, account: str, raw_messages: list[object], messages: list[IngestMessage]
    ) -> None:
        """Apply the Gmail user-label ids ('^x_N') a full inbox read carried on each row
        (``gmail_user_label_ids``), so a label Scott adds or removes in Gmail shows in Bento. A row
        without the field is left alone."""
        labels_by_message = {
            derive_message_id(account, message): [i for i in raw["gmail_user_label_ids"] if isinstance(i, str)]
            for raw, message in zip(raw_messages, messages, strict=False)
            if isinstance(raw, dict) and isinstance(raw.get("gmail_user_label_ids"), list)
        }
        changed = self._store.apply_gmail_user_labels(account, labels_by_message)
        if changed:
            log.info("gmail labels: %d label change(s) from Gmail on %s", changed, account)

    def _gmail_labels_to_learn(self, query: dict[str, list[str]]) -> Response:
        """The few labels of one account whose Gmail id the extension should learn by search on this
        full read (at most GMAIL_LABEL_LEARN_MAX), with the ids already known."""
        account = _str_param(query, "account", "")
        if not account:
            return _json(400, {"error": "account is required"})
        return _json(200, self._store.gmail_labels_to_learn(account))

    def _gmail_label_ids(self, origin: str | None, body: bytes) -> Response:
        """The extension reports Gmail label ids it learned for one account: {account, label_ids}."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        account = parsed.get("account")
        label_ids = parsed.get("label_ids")
        if not isinstance(account, str) or not account or not isinstance(label_ids, dict):
            return _json(400, {"error": "account and label_ids are required"}, origin)
        self._store.record_account_gmail_label_ids(account, label_ids)
        return _json(200, {"recorded": len(label_ids)}, origin)

    def _settings_update(self, origin: str | None, body: bytes) -> Response:
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        partial = parsed
        error = _validate_settings_partial(partial)
        if error is not None:
            return _json(400, {"error": error}, origin)
        return _json(200, self._store.update_settings(partial), origin)

    def _sync_request(self, origin: str | None) -> Response:
        """A phone Refresh: wake the extension and wait briefly for it to finish a scrape."""
        result = self._sync.request_sync()
        return _json(
            200,
            {
                "connected": result.connected,
                "synced": result.synced,
                "responded": result.responded,
                "last_sync": self._last_sync(result.last_sync),
            },
            origin,
        )

    def _sync_handled(self, origin: str | None) -> Response:
        """The extension acks a refresh-triggered scrape (even with nothing new), releasing a
        waiting Refresh so it reads up-to-date rather than "didn't respond"."""
        self._sync.note_sync_handled()
        return _json(200, {"ok": True}, origin)

    def _mcp_endpoint(self, origin: str | None, body: bytes) -> Response:
        try:
            request = json.loads(body or b"{}")
        except json.JSONDecodeError:
            return _json(400, {"error": "invalid JSON"}, origin)
        response = self._mcp_server.handle(request)
        if response is None:  # a notification: acknowledge with no body
            return Response(STATUS_ACCEPTED, b"", "application/json", _cors_headers(origin))
        return _json(200, response, origin)


def _int_param(query: dict[str, list[str]], name: str, default: int) -> int:
    values = query.get(name)
    if not values:
        return default
    try:
        return int(values[0])
    except ValueError:
        return default


def _str_param(query: dict[str, list[str]], name: str, default: str) -> str:
    values = query.get(name)
    return values[0] if values else default


def _diag_shape(value: object) -> str:
    """A privacy-safe descriptor of one diag value for the server log. Scalars (bool/int/float/
    None) ARE the diagnostic signal, so they go in verbatim via repr; a string is reduced to its
    length (``str[42]``) and a list/dict to its length (``list[3]`` / ``dict[2]``), so a verbatim
    subject, address or body snippet never reaches the log. The docstring's "no message content"
    promise rides on this: only shapes and scalars are logged, never client-supplied text."""
    if isinstance(value, bool) or value is None or isinstance(value, (int, float)):
        return repr(value)
    if isinstance(value, str):
        return f"str[{len(value)}]"
    if isinstance(value, list):
        return f"list[{len(value)}]"
    if isinstance(value, dict):
        return f"dict[{len(value)}]"
    return type(value).__name__


def _json_object_body(body: bytes, origin: str | None) -> dict[str, object] | Response:
    """Parse a request body as a JSON object, or return the 400 Response to send back.
    Shared by the POST routes that take a JSON object (ingest, settings)."""
    try:
        payload = json.loads(body or b"{}")
    except json.JSONDecodeError:
        return _json(400, {"error": "invalid JSON"}, origin)
    if not isinstance(payload, dict):
        return _json(400, {"error": "body must be a JSON object"}, origin)
    return payload


def _validate_settings_partial(partial: dict[str, object]) -> str | None:  # noqa: C901, PLR0912, PLR0911 -- _validate_settings_partial checks each settings key independently
    """Check a partial settings object's shape, returning an error message or None.

    Only the provided keys are checked; a partial may carry any subset. Types must match
    the settings contract: boolean source toggles, string model fields, an integer
    ``sync_interval_seconds`` (a bool is not accepted for it)."""
    sources = partial.get("sources")
    if sources is not None:
        if not isinstance(sources, dict):
            return "sources must be an object"
        for key in ("gmail", "slack", "messages"):
            if key in sources and not isinstance(sources[key], bool):
                return f"sources.{key} must be a boolean"
    model = partial.get("model")
    if model is not None:
        if not isinstance(model, dict):
            return "model must be an object"
        for key in ("backend", "project", "region", "model"):
            if key in model and not isinstance(model[key], str):
                return f"model.{key} must be a string"
        roles = model.get("roles")
        if roles is not None:
            if not isinstance(roles, dict):
                return "model.roles must be an object"
            for role_name, role_cfg in roles.items():
                if not isinstance(role_cfg, dict):
                    return f"model.roles.{role_name} must be an object"
                for rk, rv in role_cfg.items():
                    if not isinstance(rv, str):
                        return f"model.roles.{role_name}.{rk} must be a string"
    interval = partial.get("sync_interval_seconds")
    if interval is not None and (isinstance(interval, bool) or not isinstance(interval, int)):
        return "sync_interval_seconds must be an integer"
    window = partial.get("sync_window_days")
    if window is not None and (isinstance(window, bool) or not isinstance(window, int)):
        return "sync_window_days must be an integer"
    if isinstance(window, int) and not isinstance(window, bool) and window < 0:
        return "sync_window_days must be zero (all mail) or a positive number of days"
    memory_server = partial.get("memory_server")
    if memory_server is not None and validate_memory_server(memory_server):
        return validate_memory_server(memory_server)
    if "newsletter_save" in partial and partial["newsletter_save"] not in SAVE_MODES:
        return "newsletter_save must be 'manual' or 'auto'"
    allowlist = partial.get("openrouter_accounts")
    if allowlist is not None and (not isinstance(allowlist, list) or not all(isinstance(a, str) for a in allowlist)):
        return "openrouter_accounts must be a list of account address strings"
    return None


def _account_provider(address: str, settings: dict[str, object]) -> str:
    """The provider this account's mail is allowed to reach, fail-closed. Thin wrapper over
    models.provider_for so the JSON layer has a single call; returns 'vertex' if the model deps
    can't be imported (the safe default)."""
    try:
        from .models import provider_for  # noqa: PLC0415 -- lazy, avoids import cost on hot paths
    except ImportError:
        return "vertex"
    return provider_for(address, settings)


def _openrouter_key_present() -> bool:
    """Whether the OpenRouter key is mounted. The Settings UI pairs this with ``provider`` to decide
    whether an OpenRouter account can summarise; without it the accounts list carried no key signal and
    a personal account wrongly showed 'add a key' with the Summary tab disabled. Fail-closed to False."""
    try:
        from .models import read_openrouter_key  # noqa: PLC0415 -- lazy, matches _account_provider
    except ImportError:
        return False
    return bool(read_openrouter_key())


def _recipients_json(eml: str, to_line: str) -> dict[str, list[dict[str, str]]]:
    """A message's To and Cc recipients as name/address pairs, read from its headers (the stored
    To line when its source carries none)."""
    headers = HeaderParser().parsestr(eml or "", headersonly=True)
    return {
        field: [
            {"name": name, "address": address} for name, address in getaddresses([str(value or "")]) if name or address
        ]
        for field, value in (("to", headers.get("To") or to_line), ("cc", headers.get("Cc")))
    }


def _account_json(account: Account, settings: dict[str, object]) -> dict[str, object]:
    """One detected account for the Accounts API and the nav."""
    return {
        "id": account.id,
        "kind": account.kind,
        "address": account.address,
        "display_name": account.display_name,
        "color": account.color,
        "enabled": account.enabled,
        # None = inherit the global window; 0 = all mail; N = days. The Settings page shows/edits this.
        "lookback_days": account.lookback_days,
        # Which reading tab opens first for this account's conversations. ``default_tab`` is the raw
        # setting ('' = inherit); ``default_tab_effective`` resolves the per-source default the UI uses.
        "default_tab": account.default_tab,
        "default_tab_effective": account.default_tab
        or ("original" if account.kind in ("slack", "messages") else "summary"),
        # Per-account AI model overrides ('' = provider's role default). ``provider`` is derived from
        # the address fail-closed (personal allowlist -> OpenRouter, else Vertex); the picker loads the
        # matching model list from /api/models?account=, and a PATCH id must match this provider.
        "summarizer_model": account.summarizer_model,
        "drafter_model": account.drafter_model,
        "provider": _account_provider(account.address, settings),
        # Whether the OpenRouter key is mounted; the UI pairs this with ``provider`` to enable summaries
        # and the model dropdowns for a personal (OpenRouter) account.
        "openrouter_key_present": _openrouter_key_present(),
        # Newsletter nuggets: on since newsletter_enabled_at; the account's own memory server (None =
        # the Bento default); its side; and why no memory server can be used ('' = it can).
        "newsletter_nuggets": bool(account.newsletter_enabled_at),
        "newsletter_enabled_at": account.newsletter_enabled_at,
        "memory_server": account.memory_server,
        "memory_side": account_side(account.address, settings),
        "memory_status": memory_server_for(settings, account.address, account.memory_server)[1],
    }


class _AccountUpdateFields(TypedDict, total=False):
    """The validated keyword args for ``Store.update_account``: each key's type matches the
    matching ``update_account`` parameter so the ``**fields`` call type-checks."""

    enabled: bool
    display_name: str
    color: str
    lookback_days: int | None
    default_tab: str
    summarizer_model: str
    drafter_model: str
    status: str
    memory_server: object
    newsletter_enabled_at: str


def _account_update_fields(parsed: dict[str, object]) -> tuple[_AccountUpdateFields, str | None]:  # noqa: C901, PLR0912, PLR0911 -- _account_update_fields validates each account PATCH key independently
    """Validate a PATCH /api/accounts body into keyword args for ``Store.update_account``, or
    return an error. Only the keys present are checked and passed through. An unknown key is a 400
    rather than silently ignored, so a client never reads a dropped field as accepted -- in
    particular ``provider`` is derived fail-closed from the address and cannot be set here."""
    writable = {
        "enabled",
        "display_name",
        "color",
        "lookback_days",
        "default_tab",
        "summarizer_model",
        "drafter_model",
        "status",
        "memory_server",
        "newsletter_nuggets",
    }
    unknown = [k for k in parsed if k not in writable]
    if unknown:
        if "provider" in unknown:
            return {}, "provider is derived from the account and cannot be set"
        return {}, f"unknown field(s): {', '.join(sorted(unknown))}"
    fields: _AccountUpdateFields = {}
    if "enabled" in parsed:
        value = parsed["enabled"]
        if not isinstance(value, bool):
            return {}, "enabled must be a boolean"
        fields["enabled"] = value
    if "display_name" in parsed:
        value = parsed["display_name"]
        if not isinstance(value, str) or not value.strip():
            return {}, "display_name must be a non-empty string"
        fields["display_name"] = value.strip()
    if "color" in parsed:
        value = parsed["color"]
        if not isinstance(value, str):
            return {}, "color must be a string"
        fields["color"] = value
    if "lookback_days" in parsed:
        value = parsed["lookback_days"]
        # null clears the override (inherit the global default); an int >= 0 sets it (0 = all mail).
        if value is None:
            fields["lookback_days"] = None
        elif isinstance(value, bool) or not isinstance(value, int) or value < 0:
            return {}, "lookback_days must be null or a non-negative integer"
        else:
            fields["lookback_days"] = value
    if "default_tab" in parsed:
        value = parsed["default_tab"]
        # '' inherits the per-source default; 'summary'/'original' pin it.
        if value not in ("", "summary", "original"):
            return {}, "default_tab must be '', 'summary', or 'original'"
        fields["default_tab"] = value
    for model_field in ("summarizer_model", "drafter_model"):
        if model_field in parsed:
            value = parsed[model_field]
            # '' uses the provider's role default; a model id pins it. The provider match (id shape
            # vs the account's provider) is enforced in _account_update, which knows the address.
            if not isinstance(value, str):
                return {}, f"{model_field} must be a string"
            fields[model_field] = value.strip()
    if "status" in parsed:
        value = parsed["status"]
        # Approving turns the account on (it starts syncing); dismissing keeps it off for good.
        # 'pending' is only ever set by detection, never by a client.
        if value not in ("approved", "dismissed"):
            return {}, "status must be 'approved' or 'dismissed'"
        fields["status"] = value
        fields["enabled"] = value == "approved"
    if "memory_server" in parsed:
        # null goes back to the Bento-wide default; an object is this account's own server.
        value = parsed["memory_server"]
        problem = None if value is None else validate_memory_server(value)
        if problem:
            return {}, problem
        fields["memory_server"] = value
    if "newsletter_nuggets" in parsed:
        value = parsed["newsletter_nuggets"]
        if not isinstance(value, bool):
            return {}, "newsletter_nuggets must be a boolean"
        # Turning it on stamps now: only newsletters dated after it are digested in the background.
        fields["newsletter_enabled_at"] = datetime.now(UTC).isoformat() if value else ""
    return fields, None


def _label_json(label: LabelRow) -> dict[str, object]:
    """A full label for the labels API and create/update replies, including its count."""
    return {
        "id": label.id,
        "name": label.name,
        "path": label.path,
        "parent_id": label.parent_id,
        "color": label.color,
        "count": label.count,
    }


def _chip_json(label: LabelRow) -> dict[str, object]:
    """A label chip for enriching a thread row or a message: no count, no nesting id."""
    return {"id": label.id, "name": label.name, "path": label.path, "color": label.color}


def _label_update_fields(parsed: dict[str, object]) -> tuple[dict[str, object], str | None]:
    """Validate a PATCH /api/labels body into keyword arguments for ``Store.update_label``,
    or return an error message. Only the keys present are checked and passed through, so an
    omitted field is left unchanged; an explicit ``parent_id: null`` makes the label a root."""
    fields: dict[str, object] = {}
    if "name" in parsed:
        name = parsed["name"]
        if not isinstance(name, str) or not name.strip():
            return {}, "name must be a non-empty string"
        fields["name"] = name
    if "color" in parsed:
        color = parsed["color"]
        if not isinstance(color, str):
            return {}, "color must be a string"
        fields["color"] = color
    if "parent_id" in parsed:
        parent_id = parsed["parent_id"]
        if parent_id is not None and (isinstance(parent_id, bool) or not isinstance(parent_id, int)):
            return {}, "parent_id must be an integer or null"
        fields["parent_id"] = parent_id
    return fields, None


def _batch_view(payload: dict[str, object]) -> str:
    """The Gmail view an ingest batch was scraped from, normalised: the URL hash without its
    leading '#' and without a paging suffix (e.g. "#inbox/p2" -> "inbox", "#label/Events/p3" ->
    "label/Events", "sent"). Empty when the batch does not say."""
    view = payload.get("view")
    if not isinstance(view, str):
        return ""
    base = view.lstrip("#").strip()
    return re.sub(r"/p\d+$", "", base)


def _raw_source_labels(raw: object) -> list[str]:
    """The source_labels list on one raw ingest message (the Gmail labels on that row)."""
    if not isinstance(raw, dict):
        return []
    value = raw.get("source_labels")
    return [item for item in value if isinstance(item, str)] if isinstance(value, list) else []


# Gmail's system-folder views mapped to the reserved Bento label each backs, mirroring the
# extension's SYSTEM_FOLDER_LABELS. Used to recognise (and reject) a folded view label.
_SYSTEM_FOLDER_VIEW_LABELS = {
    "starred": "Starred",
    "sent": "Sent",
    "drafts": "Drafts",
    "spam": "Spam",
    "trash": "Trash",
}


def _folded_view_label(view: str) -> str:
    """The label an older extension folds onto EVERY row it scraped in a given view -- the label's
    own path for a #label/X view, the reserved path for a system folder, "Category/X" for a category.
    We reject exactly this label at ingest: folding "the current view's label" is unsafe because
    Gmail moves the URL hash before the list re-renders, so a stale render stamps the view's label
    onto rows that aren't in it (5 inbox rows wrongly carried "Professional"). Per-row chips Gmail
    actually draws are kept; real label membership comes from the confirmed #search/label:X path.
    "" when the view has no folded label (inbox, search, all, unknown)."""
    if view.startswith("label/"):
        seg = re.sub(r"/p\d+$", "", view[len("label/") :])
        try:
            return unquote(seg)
        except (ValueError, TypeError):
            return seg
    if view in _SYSTEM_FOLDER_VIEW_LABELS:
        return _SYSTEM_FOLDER_VIEW_LABELS[view]
    if view.startswith("category/"):
        token = view[len("category/") :].split("/", maxsplit=1)[0]
        return "Category/" + token.capitalize() if token else ""
    return ""


def _inbox_membership(source: str, view: str, source_labels: list[str]) -> bool | None:
    """Whether a scraped message is in its account's inbox, mirroring Gmail. Slack messages
    are always in the inbox for now. A Gmail message is in the inbox if it carries the INBOX
    label or was seen in the inbox view; if it was seen in a specific non-inbox view (a label,
    search, sent, all...) it is not. An unknown view (the extension did not say) returns None,
    leaving the stored membership unchanged."""
    if source != "gmail":
        return True
    if "INBOX" in source_labels:
        return True
    if view == "inbox":
        return True
    # Gmail's inbox categories (#category/promotions ...) are tabs over the inbox, not separate
    # folders: a message seen in a category view is in the inbox.
    if view.startswith("category/"):
        return True
    if view == "":
        return None
    return False


def _int_list(value: object) -> list[int]:
    """The integers in a JSON list, ignoring anything else (and booleans, which are ints
    in Python but never a label id). A non-list is an empty list."""
    if not isinstance(value, list):
        return []
    return [item for item in value if isinstance(item, int) and not isinstance(item, bool)]


class _BentoHTTPServer(ThreadingHTTPServer):
    """A threaded HTTP server that carries the BentoApp its handlers read from."""

    def __init__(self, server_address: tuple[str, int], app: BentoApp) -> None:
        self.app = app
        super().__init__(server_address, _RequestHandler)


class _RequestHandler(BaseHTTPRequestHandler):
    """Reads one request, bounds its body, and writes the app's Response back."""

    protocol_version = "HTTP/1.1"
    server_version = "Bento"
    # A per-request socket timeout, so a slow or stalled client cannot tie up a worker
    # thread indefinitely (constitution K1: bound every request in time as well as size).
    timeout = REQUEST_TIMEOUT_SECONDS

    def do_GET(self) -> None:
        self._serve("GET")

    def do_POST(self) -> None:
        self._serve("POST")

    def do_PATCH(self) -> None:
        self._serve("PATCH")

    def do_DELETE(self) -> None:
        self._serve("DELETE")

    def do_OPTIONS(self) -> None:
        self._serve("OPTIONS")

    def _serve(self, method: str) -> None:
        app = cast("_BentoHTTPServer", self.server).app
        body = b""
        if method in ("POST", "PATCH"):
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY_BYTES:
                self._write(_json(STATUS_PAYLOAD_TOO_LARGE, {"error": "request too large"}))
                return
            body = self.rfile.read(length) if length > 0 else b""
        self._write(app.handle(method, self.path, self.headers.get("Origin"), body))

    def _write(self, response: Response) -> None:
        self.send_response(response.status)
        self.send_header("Content-Type", response.content_type)
        self.send_header("Content-Length", str(len(response.body)))
        for key, value in response.extra_headers.items():
            self.send_header(key, value)
        self.end_headers()
        if response.body:
            self.wfile.write(response.body)

    def log_message(self, fmt: str, *args: object) -> None:
        log.info("%s - %s", self.address_string(), fmt % args)


def _tls_context() -> ssl.SSLContext | None:
    """A server-side TLS context when BENTO_TLS_CERT and BENTO_TLS_KEY both name readable
    files, else None (plain HTTP). Install needs a secure context, so a cert that is set but
    cannot be loaded fails loudly rather than silently downgrading to HTTP."""
    cert = os.environ.get("BENTO_TLS_CERT")
    key = os.environ.get("BENTO_TLS_KEY")
    if not cert or not key:
        return None
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    # Refuse the long-broken TLS 1.0/1.1: a phone installing the app only needs 1.2+.
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    try:
        context.load_cert_chain(certfile=cert, keyfile=key)
    except OSError:
        # ssl.SSLError and the file errors both subclass OSError; surface and re-raise so
        # the caller (cli) exits non-zero instead of binding plain HTTP.
        log.exception("BENTO_TLS_CERT/KEY are set but the certificate could not be loaded")
        raise
    return context


def serve(app: BentoApp, host: str, port: int) -> None:
    """Run the server until stopped (blocking). ``host`` defaults to loopback for a direct
    run; an empty ``host`` binds every interface, which the container opts into
    (``BENTO_HOST=0.0.0.0``). Plain HTTP always serves on ``port`` so the browser extension
    can POST to loopback (where a public cert does not apply). When BENTO_TLS_CERT and
    BENTO_TLS_KEY are set, the same app and store ALSO serve HTTPS on ``BENTO_TLS_PORT``
    (default 8443) from a second socket -- that is the secure context a phone needs to
    install the app."""
    httpd = _BentoHTTPServer((host, port), app)
    servers = [httpd]

    context = _tls_context()
    tls_httpd = None
    if context is not None:
        tls_port = int(os.environ.get("BENTO_TLS_PORT", str(DEFAULT_TLS_PORT)))
        tls_httpd = _BentoHTTPServer((host, tls_port), app)
        tls_httpd.socket = context.wrap_socket(tls_httpd.socket, server_side=True)
        servers.append(tls_httpd)

    def _stop(_signum: int, _frame: FrameType | None) -> None:
        # shutdown() must run off each server's serve_forever() thread, or it deadlocks.
        for server in servers:
            threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _stop)
    log.info("Bento serving HTTP on port %d (host=%s)", port, host or "all interfaces")
    # Async summariser: summarise threads on sync so opening one serves a stored summary.
    threading.Thread(target=app.run_summarizer_worker, daemon=True, name="bento-summarizer").start()
    if tls_httpd is not None:
        log.info("Bento also serving HTTPS on port %d", tls_port)
        threading.Thread(target=tls_httpd.serve_forever, daemon=True).start()
    try:
        httpd.serve_forever()
    finally:
        for server in servers:
            server.server_close()


_EXTENSION_PAGE = """<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bento - browser extension</title>
<link rel="stylesheet" href="/static/patternfly.min.css">
<style>
body { max-width: 48rem; margin: 2rem auto; padding: 0 1rem;
       font-family: sans-serif; line-height: 1.5; }
</style>
</head><body>
<h1>Bento browser extension</h1>
<p>The extension reads the Gmail tab you already have open, using your browser's own
session, and sends only the message fields to this local Bento. No password, cookie or
token ever leaves the browser.</p>
<p><a class="pf-v6-c-button pf-m-primary" href="/extension/bento-chrome.zip">
Download the Chrome extension</a></p>
<h2>Install (Chrome / Chromium, Linux)</h2>
<ol>
  <li>Download and unzip the file above.</li>
  <li>Open <code>chrome://extensions</code> and turn on <strong>Developer mode</strong>.</li>
  <li>Click <strong>Load unpacked</strong> and choose the unzipped
      <code>bento-chrome</code> folder.</li>
  <li>Open Gmail, then click the <strong>Bento</strong> toolbar button to pull mail in.</li>
</ol>
<p><a href="/">Back to the inbox</a></p>
</body></html>
"""
