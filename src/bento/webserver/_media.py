# SPDX-License-Identifier: AGPL-3.0-or-later
"""Avatar and media proxying, and email-avatar backfill."""

from __future__ import annotations

import base64
import binascii
from typing import TYPE_CHECKING
from urllib.parse import quote, urlsplit

from bento.eml import FILE_SOURCES, SAFE_IMAGE_MIME_TYPES, attachment_bytes

from ._constants import (
    _AVATAR_HOST_SUFFIX,
)
from ._helpers import (
    Response,
    _avatar_fresh,
    _fetch_avatar_bytes,
    _json,
    _json_object_body,
    _str_param,
)

if TYPE_CHECKING:
    from ._protocol import AppProtocol

    _Base = AppProtocol
else:
    _Base = object


class MediaMixin(_Base):
    """Avatar and media proxying, and email-avatar backfill."""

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

    def _attachment(self, query: dict[str, list[str]]) -> Response:
        """Open one file attached to a stored message: ``?id=<message id>&n=<position>``. The bytes come
        out of the email source, or the chat files, Bento already holds; nothing is fetched. A
        PDF or a passive raster image opens in the browser. Every other type is somebody else's file on Bento's own
        origin, so it is only ever offered as a download, never rendered."""
        position = _str_param(query, "n", "")
        message_id = _str_param(query, "id", "")
        index = int(position) if position.isdecimal() else -1
        if message_id.partition(":")[0] in FILE_SOURCES:
            file = self._store.stored_file(message_id, index)
        else:
            attached = attachment_bytes(self._store.message_eml(message_id), index)
            file = (attached[0].name, attached[0].content_type, attached[1]) if attached else None
        if file is None:
            return _json(404, {"error": "unknown attachment"})
        name, content_type, file_bytes = file
        if file_bytes.startswith(b"%PDF-"):
            content_type = "application/pdf"  # senders often label a PDF octet-stream
        opens = content_type == "application/pdf" or content_type in SAFE_IMAGE_MIME_TYPES
        return Response(
            200,
            file_bytes,
            content_type if opens else "application/octet-stream",
            {
                "Content-Disposition": f"{'inline' if opens else 'attachment'};"
                f" filename*=UTF-8''{quote(name, safe='')}",
                "Cache-Control": "private, max-age=3600",
                "X-Content-Type-Options": "nosniff",
            },
        )

    def _store_file(self, origin: str | None, body: bytes) -> Response:
        """The extension posts the contents of one file an ingest answer asked for, from any source in
        FILE_SOURCES (Slack, LinkedIn, Messenger, Google Messages): ``{source, message, id, data}`` -- the
        message's id at its source ("slack" when not said, for the original /api/slack-files callers), the
        file's id and its bytes in base64."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        message, file_id, encoded = (parsed.get(key) for key in ("message", "id", "data"))
        if not (isinstance(message, str) and isinstance(file_id, str) and isinstance(encoded, str)):
            return _json(400, {"error": "message, id and data are required"}, origin)
        source = parsed.get("source", "slack")
        if source not in FILE_SOURCES:
            return _json(400, {"error": "source must be one of " + ", ".join(FILE_SOURCES)}, origin)
        try:
            contents = base64.b64decode(encoded, validate=True)
        except (binascii.Error, ValueError):
            return _json(400, {"error": "data must be base64"}, origin)
        return _json(200, {"stored": self._store.store_file(f"{source}:{message}", file_id, contents)}, origin)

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
