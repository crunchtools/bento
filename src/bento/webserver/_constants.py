# SPDX-License-Identifier: AGPL-3.0-or-later
"""Shared constants and the module logger for the web server."""

from __future__ import annotations

import logging
from datetime import timedelta

log = logging.getLogger("bento.server")

# How long to hold a stale (outdated) extension long-poll before answering 426. An orphaned content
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
        "/api/gmail-folders",
        "/api/diag",
        "/api/actions/pending",
        "/api/actions/pending-accounts",
        "/api/actions/report",
        "/api/sends/pending",
        "/api/sends/pending-accounts",
        "/api/sends/report",
        "/api/gmail-drafts/pending",
        "/api/gmail-drafts/pending-accounts",
        "/api/gmail-drafts/report",
        "/api/gmail-labels/to-learn",
        "/api/gmail-labels/ids",
        "/api/bodies/pending",
        "/api/bodies/pending-accounts",
        "/api/bodies/report",
        "/api/bodies/wanted",
        "/api/enumerate/pending",
        "/api/enumerate/pending-accounts",
        "/api/enumerate/report",
        "/api/avatars/email-pending",
        "/api/avatars/email-report",
        "/api/slack-files",
    }
)

# Paths an outdated extension is refused from (426) ONLY on POST, because the SAME path serves a
# web-UI GET that carries no version and must not be gated. ``/api/sources/health`` is both: the
# extension POSTs a health report (gated, like the other extension POSTs) and the web UI GETs the
# health view (ungated).
_GATED_EXT_POST_PATHS: frozenset[str] = frozenset({"/api/sources/health"})

#: How many bodyless messages the backfill hands out per poll. With the extension's 5-minute
#: cadence this is ~12/min, catching up ~3k rows in ~4.5h; the extension backs off on a 429 or an
#: empty run so the rate self-limits under pushback.
_BODY_BATCH = 60

# How long an opened conversation's missing text counts as on its way (a2978). Past it the page has stopped waiting,
# and opening the conversation again asks again.
_BODY_WANTED_SECONDS = 30.0

#: Async summariser cadence. One tick summarises up to _SUMMARY_BATCH messages (concurrency 1 -- the
#: cap), newest first, then sleeps _SUMMARY_TICK_SECONDS. A message whose provider can't summarise it
#: (e.g. personal with no key) goes into an in-memory cooldown so the worker steps past it instead of
#: hammering the same few; the cooldown clears on restart.
_SUMMARY_BATCH = 4

_SUMMARY_TICK_SECONDS = 20

#: How often the message history drops what is past its keep time, and how soon it tries again after a busy database.
_HISTORY_PRUNE_SECONDS = 24 * 60 * 60
_HISTORY_RETRY_SECONDS = 60 * 60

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

# Hard cap on an ingest/MCP request body, so a caller can't exhaust memory (K1 bounds
# every request in size). It holds the largest attachment Bento keeps, 25 MiB (_MEDIA_MAX_BYTES), however it is sent:
# 33.3 MiB in base64, and 35.1 MiB inside a mail's source, whose line ends JSON writes out (a3046). container/httpd.conf
# and the extension's scripts carry it too.
MAX_BODY_BYTES = 40 * 1024 * 1024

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

# Responses at or above this size, with a compressible content type, are gzipped when the
# client sends Accept-Encoding: gzip. Below it the header overhead and CPU are not worth it
# (roughly one TCP segment).
GZIP_MIN_BYTES = 1400

# Content types worth gzipping. Text and JSON compress well; already-compressed bytes
# (woff2 fonts, png/jpeg, zip) are left alone -- re-compressing them only burns CPU.
_COMPRESSIBLE_TYPES = frozenset(
    {
        "text/html",
        "text/css",
        "text/plain",
        "text/javascript",
        "text/xml",
        "application/json",
        "application/javascript",
        "application/manifest+json",
        "application/xml",
        "image/svg+xml",
    }
)

# The long-poll runs in the content scripts of the open Gmail, Slack, Messages and Messenger tabs, so
# its requests carry the page's origin, not the extension's: without a grant for those origins Chrome
# hides every answer from the script, and the server's poke (sync, sweep, reload) never reaches the
# extension. Only these two paths are opened to them: they return flags, never mail.
_PAGE_CHANNEL_ORIGINS = (
    "https://mail.google.com",
    "https://app.slack.com",
    "https://messages.google.com",
    "https://www.messenger.com",
)

_PAGE_CHANNEL_PATHS = ("/api/sync/wait", "/api/sync/handled")

# Gmail's system-folder views mapped to the reserved Bento label each backs, mirroring the
# extension's SYSTEM_FOLDER_LABELS. Used to recognise (and reject) a folded view label.
_SYSTEM_FOLDER_VIEW_LABELS = {
    "starred": "Starred",
    "sent": "Sent",
    "drafts": "Drafts",
    "spam": "Spam",
    "trash": "Trash",
}
