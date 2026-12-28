# SPDX-License-Identifier: AGPL-3.0-or-later
"""Static UI assets, health/status, and the browser-extension endpoints."""

from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path
from typing import TYPE_CHECKING

from ._constants import (
    _CONTENT_TYPES,
    _FAVICON,
    log,
)
from ._helpers import (
    Response,
    _json,
    _json_object_body,
    _static_cache_control,
)

if TYPE_CHECKING:
    from ._protocol import AppProtocol

    _Base = AppProtocol
else:
    _Base = object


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


class ExtensionMixin(_Base):
    """Static UI assets, health/status, and the browser-extension endpoints."""

    def _index(self) -> Response:
        resp = self._file(self._web_dir / "index.html", "text/html; charset=utf-8")
        if resp.status == 200:
            resp.extra_headers["Cache-Control"] = "no-cache"
        return resp

    def _favicon(self) -> Response:
        return Response(200, _FAVICON, "image/svg+xml")

    def _health(self) -> Response:
        return _json(200, {"status": "ok", "items": self._store.count_messages()})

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

    def _static(self, rel: str) -> Response:
        candidate = (self._web_dir / rel).resolve()
        if self._web_dir not in candidate.parents:
            return _json(403, {"error": "forbidden"})
        content_type = _CONTENT_TYPES.get(candidate.suffix, "application/octet-stream")
        resp = self._file(candidate, content_type)
        if resp.status == 200:
            resp.extra_headers["Cache-Control"] = _static_cache_control(rel)
        return resp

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
