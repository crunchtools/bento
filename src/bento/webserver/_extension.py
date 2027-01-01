# SPDX-License-Identifier: AGPL-3.0-or-later
"""Static UI assets, health/status, and the browser-extension endpoints."""

from __future__ import annotations

import hashlib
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


def _build_id_digest(entries: list[tuple[str, bytes]]) -> str:
    """First 12 hex of sha256 over, for each (path, bytes) sorted by path: utf8(path)+\\x00+bytes+\\x00.

    The pure core of the extension build-id contract, kept at module scope so the exact byte scheme
    is testable in isolation and mirrors what the extension computes over its own files. The caller
    supplies the deduplicated (path, bytes) set; this sorts by path and folds them into the digest."""
    digest = hashlib.sha256()
    for path, body in sorted(entries, key=lambda entry: entry[0]):
        digest.update(path.encode("utf-8"))
        digest.update(b"\x00")
        digest.update(body)
        digest.update(b"\x00")
    return digest.hexdigest()[:12]


class ExtensionMixin(_Base):
    """Static UI assets, health/status, and the browser-extension endpoints."""

    def _index(self) -> Response:
        resp = self._file(self._web_dir / "index.html", "text/html; charset=utf-8")
        if resp.status == 200:
            # Stamp the per-build id onto every ``?v=__BENTO_BUILD__`` asset URL (same id as the worker's
            # cache name), so a deploy changes every script/stylesheet URL and a fresh, no-cached index.html
            # can never pull an OLD cached copy -- the page never runs a mix of old and new files (a2795).
            resp.body = resp.body.replace(b"__BENTO_BUILD__", self._shell_build_id().encode("ascii"))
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
                # Count of Messenger bubble suffixes stored under more than one thread (a2795 Sev1). A Nagios
                # check reads this and alarms at > 0; 0 means no cross-thread contamination.
                "msgr_contamination": self._store.count_contaminated_suffixes(),
            },
        )

    def _served_ext_version(self) -> str:
        """The extension version this server serves -- Bento's own running version. The extension
        shares it: extension/chrome/manifest.json is a [tool.sdlc] version-file, moved with every
        release, so the bundled manifest and this always agree. The gate and the self-reload compare
        the installed copy against this, so a deploy -- which bumps the running version -- always
        outdates a stale copy and reloads it, even if the bundled manifest could not be read (a2856)."""
        return self._version

    def _service_worker(self) -> Response:
        """Serve the service worker so it can control the whole app, offline.

        The worker lives at ``/sw.js`` (not under ``/static/``) so its default scope is ``/`` and it
        controls every page; no ``Service-Worker-Allowed`` header is needed. Its cache name carries a
        per-build id (a hash of the shipped shell), injected here for the ``__BENTO_BUILD__``
        placeholder: a new deploy changes the shell, which changes the id, which changes this file's
        bytes, so the browser always sees an updated worker and drops the previous shell cache rather
        than pinning a stale one. Served ``no-cache`` so the browser revalidates the worker itself on
        every load instead of trusting a cached copy."""
        resp = self._file(self._web_dir / "sw.js", "text/javascript; charset=utf-8")
        if resp.status != 200:
            return resp
        body = resp.body.replace(b"__BENTO_BUILD__", self._shell_build_id().encode("ascii"))
        return Response(200, body, "text/javascript; charset=utf-8", {"Cache-Control": "no-cache"})

    def _shell_build_id(self) -> str:
        """A short content hash of the shipped web shell -- every file under ``web_dir`` except the
        worker itself. The worker's cache version is keyed on it, so any change to the shell across a
        deploy forces a fresh cache and no stale shell survives a deploy. The worker is excluded
        because the browser already detects changes to the worker's own bytes; hashing only the assets
        is what closes the gap where the shell changes but the worker does not.

        A container's files are immutable for the life of the process, so the full hash is computed
        once and then reused -- but it is re-derived if a cheap stat signature of the tree (file count,
        total size, newest mtime) ever changes, which never happens in production and keeps the
        update-after-deploy path honestly testable without a per-request read of the whole shell."""
        signature = self._shell_signature()
        if self._build_id is None or self._build_sig != signature:
            digest = hashlib.sha256()
            root = self._web_dir
            for path in sorted(p for p in root.rglob("*") if p.is_file() and p.name != "sw.js"):
                digest.update(path.relative_to(root).as_posix().encode("utf-8"))
                digest.update(b"\x00")
                digest.update(path.read_bytes())
                digest.update(b"\x00")
            self._build_id = digest.hexdigest()[:12]
            self._build_sig = signature
        return self._build_id

    def _shell_signature(self) -> tuple[int, int, int]:
        """A cheap stat-only fingerprint of the shell tree -- (file count, total bytes, newest mtime
        in ns) -- used to decide whether the cached build id is still current. Only stats are read,
        never file bodies, so it is near-free to call on every request."""
        count = 0
        total = 0
        newest = 0
        for path in self._web_dir.rglob("*"):
            if not path.is_file() or path.name == "sw.js":
                continue
            stat = path.stat()
            count += 1
            total += stat.st_size
            newest = max(newest, stat.st_mtime_ns)
        return (count, total, newest)

    def _ext_build_id(self) -> str:
        """The build id of the bundled browser extension -- the SAME 12-hex digest the extension
        computes over its OWN files, so a long-poll can compare the two and keep asking a stale copy
        to reload until it reports this build. The file set is manifest.json, every content-script
        ``js`` entry and the background ``service_worker`` it names, plus the literals ``buildid.js``
        and ``drivers.js`` (worker ``importScripts`` deps not listed in the manifest), deduplicated;
        _build_id_digest pins the exact byte scheme.

        Cached like _shell_build_id -- a container's files are immutable for the life of the process,
        so it is computed once and reused, re-derived only if a cheap stat signature of the extension
        tree changes (never in production). Returns "" if manifest.json cannot be read or parsed or a
        referenced file is missing, so the handshake simply does not fire rather than crashing."""
        signature = self._ext_build_signature()
        if self._ext_build_id_cache is not None and self._ext_build_sig == signature:
            return self._ext_build_id_cache
        self._ext_build_sig = signature
        root = self._extension_dir
        try:
            manifest = json.loads((root / "manifest.json").read_bytes())
        except (OSError, ValueError):
            self._ext_build_id_cache = ""
            return ""
        # manifest.json + every content-script js + the background worker it names + the literals
        # buildid.js and drivers.js (worker importScripts deps the manifest never lists), deduplicated.
        paths = {"manifest.json", "buildid.js", "drivers.js"}
        background = manifest.get("background") if isinstance(manifest, dict) else None
        if isinstance(background, dict) and isinstance(background.get("service_worker"), str):
            paths.add(background["service_worker"])
        content_scripts = manifest.get("content_scripts") if isinstance(manifest, dict) else None
        if isinstance(content_scripts, list):
            for script in content_scripts:
                js = script.get("js") if isinstance(script, dict) else None
                if isinstance(js, list):
                    paths.update(entry for entry in js if isinstance(entry, str))
        try:
            entries = [(path, (root / path).read_bytes()) for path in paths]
        except OSError:
            self._ext_build_id_cache = ""
            return ""
        self._ext_build_id_cache = _build_id_digest(entries)
        return self._ext_build_id_cache

    def _ext_build_signature(self) -> tuple[int, int, int]:
        """A cheap stat-only fingerprint of the extension tree -- (file count, total bytes, newest
        mtime in ns) -- used to decide whether the cached build id is still current. Only stats are
        read, never file bodies, so it is near-free to call on every check-in."""
        count = 0
        total = 0
        newest = 0
        for path in self._extension_dir.rglob("*"):
            if not path.is_file():
                continue
            stat = path.stat()
            count += 1
            total += stat.st_size
            newest = max(newest, stat.st_mtime_ns)
        return (count, total, newest)

    def _api_version(self) -> Response:
        """The extension version the server is serving -- Bento's own running version, which the
        shipped extension shares. The extension polls this to self-update: when it differs from the
        version it is running, it reloads itself."""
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

    def _messages_open(self, origin: str | None, body: bytes) -> Response:
        """Bring the Google Messages tab Scott already has forward, on one conversation: POST
        /api/messages/open {"thread_id"}. A link can't do this: it would open a second tab, and that can
        break the phone pairing (#46). One-shot, handed out by the next long-poll, and never kept for later:
        with no extension listening it answers opening:false, so no tab jumps forward long after the click."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        thread_id = str(parsed.get("thread_id") or "")
        if not thread_id.startswith("messages:"):
            return _json(400, {"error": "thread_id must name a Google Messages conversation"}, origin)
        if not self._sync.status().connected:
            return _json(200, {"opening": False}, origin)
        self._messages_open_requested = thread_id.removeprefix("messages:")
        self._sync.poke()
        return _json(200, {"opening": True}, origin)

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
