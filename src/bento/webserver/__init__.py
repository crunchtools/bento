# SPDX-License-Identifier: AGPL-3.0-or-later
"""The one HTTP face over the core: web UI, ingest, read API, MCP, extension download.

Everything the browser and an agent touch rides one port over the standard library --
no web framework, so the distroless runtime image carries nothing extra. The request
handling is a pure ``handle(...) -> Response`` so it tests without opening a socket; the
``BaseHTTPRequestHandler`` is a thin shim that reads the request, bounds its size, and
writes the ``Response`` back.

The server is one ``BentoApp`` class composed from per-area route mixins (sync/ingest,
actions, threads/messages, settings/accounts, extension, media) over the ``AppBase``
router; shared constants, free helpers, and the stdlib HTTP shim live in sibling modules.
This package is a pure reorganisation of what was one ``webserver.py`` module.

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
  POST /api/threads/<id>/labels  apply a label change to a whole thread in one request
  POST /api/threads/labels       apply a label change to SEVERAL threads in one request (the Undo batch)
  GET  /api/settings             the stored settings object. The native-mirror keys share one
                                 {enabled, dry_run} contract: ``messages_mirror`` and
                                 ``messenger_mirror`` (both default enabled=false, dry_run=true) and
                                 ``gmail_label_mirror`` -- Off (enabled=false) keeps the action
                                 Bento-local; Dry run (enabled=true, dry_run=true) probes the control
                                 it would drive without acting; On (enabled=true, dry_run=false)
                                 mirrors to the source for real
  POST /api/settings             merge a partial settings object and persist it
  GET  /api/sources              the source descriptors: id, label, URL pattern, capability tiers,
                                 recovery policy, and the native-mirror fields ``mirror_setting``
                                 (the settings key this source's mirror rides, null when it has none)
                                 and ``mirror_actions`` (the actions it mirrors to its own controls,
                                 [] when none) -- declaration only, no account data
  GET  /api/recipients           ?source=&account=&q= -> {"recipients": [{name, thread_id}, ...]}:
                                 known conversations for a new-message picker on a chat source. An
                                 unknown source, or one with no picker, returns an empty list. One that
                                 takes a typed phone number adds "numbers": those Bento has texted
  POST /api/people               {account, name}: look a name up in the service's own people search,
                                 for a source that declares picker_people_search
  GET  /api/people               ?account=&name= -> {done, people: [{name, headline, connected,
                                 thread_id}, ...], error}: what that search found
  POST /api/ingest               the browser extension pushes scraped messages here
  POST /api/diag                 the extension posts a privacy-safe diagnostics report (logged)
  GET  /api/messages-mirror/recent  ?account=<addr> (required; 400 if missing) ->
                                 {"recent": [{thread_id, at, subject, probe}, ...]} newest first:
                                 the recent Messages archive/read mirror dry-run probes for that
                                 account. Each ``probe`` is content-free -- {found, allowed, verb
                                 (archive|read|unread|""), role, label_hash} -- never conversation text
  GET  /extension/               how-to-install page
  GET  /extension/bento-chrome.zip   the unpacked Chrome extension, zipped on the fly
  POST /mcp                      the MCP (Streamable-HTTP JSON-RPC) endpoint
"""

from __future__ import annotations

from bento.eml import IngestMessage

# Re-exported so the existing test seam -- monkeypatch bento.webserver.summarize_message --
# still reaches the handlers, which resolve it off this package namespace at call time.
from bento.summarize import summarize_message, summarize_newsletter

from ._actions import ActionsMixin
from ._constants import (
    _THREAD_PAGE_DEFAULT,
    _THREAD_PAGE_MAX,
    _THREAD_PAGE_MIN,
    DEFAULT_TLS_PORT,
    EXT_CONNECTED_WINDOW_SECONDS,
    MAX_BODY_BYTES,
    REQUEST_TIMEOUT_SECONDS,
    STALE_HOLD_SECONDS,
    STATUS_ACCEPTED,
    STATUS_PAYLOAD_TOO_LARGE,
    log,
)
from ._dispatch import AppBase
from ._extension import ExtensionMixin
from ._helpers import Response
from ._media import MediaMixin
from ._people import PeopleMixin
from ._search import SearchMixin
from ._server import _BentoHTTPServer, _RequestHandler, _tls_context, serve
from ._settings import SettingsMixin
from ._sources import SourcesMixin
from ._sync import SyncMixin
from ._threads import ThreadsMixin


class BentoApp(
    SyncMixin,
    ActionsMixin,
    SearchMixin,
    PeopleMixin,
    ThreadsMixin,
    SettingsMixin,
    SourcesMixin,
    ExtensionMixin,
    MediaMixin,
    AppBase,
):
    """The HTTP app: the ``AppBase`` router with every per-area route mixin composed in.

    One instance per process; its ``handle(...)`` is pure and thread-safe through the store's
    own lock, so the threaded server never races itself."""


__all__ = [
    "DEFAULT_TLS_PORT",
    "EXT_CONNECTED_WINDOW_SECONDS",
    "MAX_BODY_BYTES",
    "REQUEST_TIMEOUT_SECONDS",
    "STALE_HOLD_SECONDS",
    "STATUS_ACCEPTED",
    "STATUS_PAYLOAD_TOO_LARGE",
    "_THREAD_PAGE_DEFAULT",
    "_THREAD_PAGE_MAX",
    "_THREAD_PAGE_MIN",
    "AppBase",
    "BentoApp",
    "IngestMessage",
    "Response",
    "_BentoHTTPServer",
    "_RequestHandler",
    "_tls_context",
    "log",
    "serve",
    "summarize_message",
    "summarize_newsletter",
]
