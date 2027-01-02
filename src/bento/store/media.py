# SPDX-License-Identifier: AGPL-3.0-or-later
"""MediaMixin: stored photos and the avatar cache."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from bento.eml import SAFE_IMAGE_MIME_TYPES, IngestMessage

from ._rows import _file_items

if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object


def file_media_id(file_id: str) -> str:
    """Where the contents of a message's file are kept in the media table. A LinkedIn or Messenger file's id starts as
    its message's does, with "M" ("M2-" on LinkedIn, which no Messenger chat's does), and no Slack one."""
    return ("linkedin-" if file_id.startswith("M") else "slack-") + file_id


class MediaMixin(_Base):
    """Stored photos and the avatar cache, with its backfill and purges."""

    # --- Message media (Messages photos) ---------------------------------------------
    #
    # The content script reads the image the Messages web client already decrypted and drew, and posts
    # the bytes with the ingest batch. We store them here and serve them from /api/media, so the UI
    # never reaches a Google CDN and no credential is used. Content-addressed by the collector's own
    # stable media id. The bytes are Scott's private data: stored and served, never logged.

    #: The largest picture or file kept, so one runaway attachment can't bloat the store or a response: Gmail's own
    #: limit for attachments (a3046). The extension's scripts carry the same number.
    _MEDIA_MAX_BYTES = 25 * 1024 * 1024

    def put_media(self, media_id: str, content_type: str, image_bytes: bytes) -> bool:
        """Store one media blob under its id (idempotent: a re-ingest of the same id is a no-op, since
        the bytes are content for that id). Returns True when stored or already present, False when the
        id/mime/bytes are unusable (empty, non-image, or over the size cap). Never logs the bytes."""
        if not media_id or ":" in media_id:
            return False
        if content_type not in SAFE_IMAGE_MIME_TYPES:  # passive raster only; no image/svg+xml (XSS)
            return False
        if not image_bytes or len(image_bytes) > self._MEDIA_MAX_BYTES:
            return False
        with self._tx() as now:
            self._conn.execute(
                "INSERT INTO media (media_id, content_type, data, created_at) VALUES (?,?,?,?)"
                " ON CONFLICT(media_id) DO NOTHING",
                (media_id, content_type, image_bytes, now),
            )
        return True

    def get_media(self, media_id: str) -> tuple[bytes, str] | None:
        """The stored ``(image bytes, content_type)`` for a media id, or None when unknown. The
        /api/media endpoint serves exactly these local bytes -- it never fetches an origin."""
        if not media_id:
            return None
        with self._lock:
            row = self._conn.execute("SELECT data, content_type FROM media WHERE media_id = ?", (media_id,)).fetchone()
        if row is None or row["data"] is None:
            return None
        return (bytes(row["data"]), str(row["content_type"]))

    #: At most this many photos are kept per message, so a malformed scrape can't flood the store.
    _MEDIA_MAX_PER_MESSAGE = 12

    def _store_photos_locked(self, photos: tuple[dict[str, str], ...]) -> str:
        """Write each photo's base64 bytes to the media table and return a JSON list of ``{id, mime}``
        refs for the message row. Skips any entry whose id/mime/bytes are unusable or over the caps.
        Returns ``""`` when nothing usable was given, so the caller can preserve stored refs. The
        caller holds the lock; the bytes are never logged. Decodes defensively -- bad base64 is a
        skipped photo, never a raise."""
        if not photos:
            return ""
        now = datetime.now(UTC).isoformat()
        refs: list[dict[str, str]] = []
        for item in photos[: self._MEDIA_MAX_PER_MESSAGE]:
            media_id = item.get("id", "")
            mime = item.get("mime", "")
            raw = item.get("data", "")
            if not media_id or ":" in media_id or mime not in SAFE_IMAGE_MIME_TYPES or not raw:
                continue
            try:
                image_bytes = base64.b64decode(raw, validate=True)
            except (binascii.Error, ValueError):
                continue
            if not image_bytes or len(image_bytes) > self._MEDIA_MAX_BYTES:
                continue
            self._conn.execute(
                "INSERT INTO media (media_id, content_type, data, created_at) VALUES (?,?,?,?)"
                " ON CONFLICT(media_id) DO NOTHING",
                (media_id, mime, image_bytes, now),
            )
            refs.append({"id": media_id, "mime": mime})
        return json.dumps(refs, separators=(",", ":")) if refs else ""

    #: Messenger pictures stop being added once the whole table holds this much; nothing stored is ever dropped.
    _MEDIA_TOTAL_MAX_BYTES = 2 * 1024 * 1024 * 1024

    def _media_full_locked(self) -> bool:
        """Whether stored pictures have reached the total cap. Reads sizes only, never the bytes."""
        held = self._conn.execute("SELECT COALESCE(SUM(LENGTH(data)), 0) FROM media").fetchone()[0]
        return int(held) >= self._MEDIA_TOTAL_MAX_BYTES

    # --- Files on chat messages ----------------------------------------------------------
    #
    # A read names a message's files; the extension then fetches the contents of those Bento asks for, with Scott's own
    # session, and posts them here. Kept in the media table under file_media_id.

    def files_wanted(self, messages: list[IngestMessage]) -> dict[str, list[str]]:
        """``{"files_wanted": [id]}``, the files on ``messages`` whose contents Bento would keep and doesn't have; {}
        when there are none."""
        sized = [f for m in messages for f in m.files if 0 < int(f["size"]) <= self._MEDIA_MAX_BYTES]
        ids = list(dict.fromkeys(str(f["id"]) for f in sized))
        held = self.files_held(ids)
        missing = [i for i in ids if i not in held]
        if not missing:
            return {}
        with self._lock:
            return {} if self._media_full_locked() else {"files_wanted": missing}

    def files_held(self, file_ids: list[str]) -> set[str]:
        """Which of these files Bento has the contents of."""
        if not file_ids:
            return set()
        with self._lock:
            rows = self._conn.execute(
                "SELECT media_id FROM media WHERE media_id IN (SELECT value FROM json_each(?))",
                (json.dumps([file_media_id(i) for i in file_ids]),),
            ).fetchall()
        held = {str(row["media_id"]) for row in rows}
        return {i for i in file_ids if file_media_id(i) in held}

    def store_file(self, message_id: str, file_id: str, contents: bytes) -> bool:
        """Keep the contents of a file that is on a stored message, and have open clients read its conversation
        again. False when the message has no such file, or it is empty or over the size cap. Never logs the bytes."""
        if not 0 < len(contents) <= self._MEDIA_MAX_BYTES:
            return False
        with self._tx() as now:
            row = self._conn.execute(
                "SELECT thread_id, account, files FROM messages WHERE message_id = ?", (message_id,)
            ).fetchone()
            named = {str(f["id"]): str(f["mime"]) for f in _file_items(str(row["files"]))} if row is not None else {}
            if file_id not in named:
                return False
            mime = named[file_id] if named[file_id] in SAFE_IMAGE_MIME_TYPES else "application/octet-stream"
            self._conn.execute(
                "INSERT INTO media (media_id, content_type, data, created_at) VALUES (?,?,?,?)"
                " ON CONFLICT(media_id) DO NOTHING",
                (file_media_id(file_id), mime, contents, now),
            )
            self._mark_thread_departed_locked(str(row["thread_id"]), str(row["account"]))
        return True

    def stored_file(self, message_id: str, index: int) -> tuple[str, str, bytes] | None:
        """The ``index``-th file on a chat message as ``(name, content type, contents)``, or
        None when there is no such file or Bento hasn't its contents."""
        with self._lock:
            row = self._conn.execute("SELECT files FROM messages WHERE message_id = ?", (message_id,)).fetchone()
        files = _file_items(str(row["files"])) if row is not None else ()
        if not 0 <= index < len(files):
            return None
        held = self.get_media(file_media_id(str(files[index]["id"])))
        return None if held is None else (str(files[index]["name"]), held[1], held[0])

    # --- Messenger profile photos ------------------------------------------------------
    #
    # Facebook's photo addresses are signed and expire, so the page sends the bytes it drew and Bento serves its own
    # copy. Kept per chat rather than on each message: a new photo replaces the old everywhere, and a message that
    # arrived without one still shows it. In avatar_cache under "messenger:<chat>:<sender>", the chat's own under an
    # empty sender, where _THREAD_ROW_SELECT and _SENDER_FACE_SQL look.

    def _store_face_locked(self, thread_id: str, sender: str, face: tuple[dict[str, str], ...]) -> None:
        """Keep the profile photo of ``sender`` in a chat (the chat's own when ""). The caller holds the lock."""
        media_id = "A" + hashlib.sha256(face[0]["data"].encode()).hexdigest()[:32]
        if not self._store_photos_locked(({**face[0], "id": media_id},)):
            return
        self._conn.execute(
            "INSERT INTO avatar_cache (cache_key, image_url, content_type, fetched_at) VALUES (?,?,?,?)"
            " ON CONFLICT(cache_key) DO UPDATE SET image_url=excluded.image_url,"
            " content_type=excluded.content_type, fetched_at=excluded.fetched_at"
            " WHERE image_url <> excluded.image_url",
            (
                f"{thread_id}:{sender}",
                "/api/media?id=" + media_id,
                face[0]["mime"],
                datetime.now(UTC).isoformat(),
            ),
        )

    # --- Avatar cache ----------------------------------------------------------------
    #
    # Bento fetches a known Slack-CDN avatar URL once and serves the bytes, so the UI never touches
    # Slack's CDN directly and photos work offline. The fetch endpoint only ever fetches a URL that
    # appears on a stored message (avatar_url_is_known) -- the SSRF allowlist.

    def avatar_url_is_known(self, url: str) -> bool:
        """True when this avatar URL is one a trusted scrape stored (on a message or already cached).
        The fetch endpoint uses this so the server never fetches an arbitrary attacker-supplied URL."""
        if not url:
            return False
        with self._lock:
            row = self._conn.execute("SELECT 1 FROM messages WHERE avatar_url = ? LIMIT 1", (url,)).fetchone()
            if row is not None:
                return True
            row = self._conn.execute("SELECT 1 FROM avatar_cache WHERE image_url = ? LIMIT 1", (url,)).fetchone()
        return row is not None

    def get_cached_avatar(self, cache_key: str) -> tuple[bytes | None, str, str, bool] | None:
        """``(data, content_type, fetched_at, missing)`` for a cache key, or None if never cached."""
        with self._lock:
            row = self._conn.execute(
                "SELECT data, content_type, fetched_at, missing FROM avatar_cache WHERE cache_key = ?",
                (cache_key,),
            ).fetchone()
        if row is None:
            return None
        return (row["data"], str(row["content_type"]), str(row["fetched_at"]), bool(row["missing"]))

    def put_cached_avatar(
        self,
        cache_key: str,
        image_url: str,
        image_bytes: bytes | None,
        content_type: str,
        *,
        missing: bool = False,
    ) -> None:
        """Store (or refresh) one cached avatar. ``missing=True`` records a negative result (e.g. a
        users.lookupByEmail miss) so we don't re-ask before the TTL; ``fetched_at`` drives the TTL."""
        with self._tx() as now:
            self._conn.execute(
                "INSERT INTO avatar_cache (cache_key, image_url, data, content_type, fetched_at,"
                " missing) VALUES (?,?,?,?,?,?)"
                " ON CONFLICT(cache_key) DO UPDATE SET image_url=excluded.image_url,"
                " data=excluded.data, content_type=excluded.content_type,"
                " fetched_at=excluded.fetched_at, missing=excluded.missing",
                (cache_key, image_url, image_bytes, content_type, now, 1 if missing else 0),
            )

    def emails_needing_avatar_lookup(self, limit: int = 40) -> list[str]:
        """Gmail sender emails not yet resolved to a Slack photo, newest-activity first. A sender
        qualifies when it has a message with no avatar_url AND no ``email:`` cache entry (hit or miss)
        -- so each email is looked up once per 7-day TTL. The worklist for the lookupByEmail drain.

        PRIVACY BOUNDARY: only senders of RED HAT mail. users.lookupByEmail runs against Red Hat's
        Slack, so a personal contact's address must never be sent there -- the scope here is messages in
        a @redhat.com account. A contact who also mailed Scott's work address is in scope (they're a
        work contact); a personal-only sender is not."""
        capped = max(1, min(int(limit), 200))
        with self._lock:
            rows = self._conn.execute(
                "SELECT from_address, MAX(COALESCE(NULLIF(ts_utc, ''), received_at)) AS ts"
                " FROM messages"
                " WHERE source = 'gmail' AND from_address LIKE '%@%'"
                "   AND account LIKE '%@redhat.com'"
                "   AND TRIM(COALESCE(avatar_url, '')) = ''"
                "   AND from_address NOT IN ("
                "     SELECT substr(cache_key, 7) FROM avatar_cache WHERE cache_key LIKE 'email:%')"
                " GROUP BY from_address ORDER BY ts DESC LIMIT ?",
                (capped,),
            ).fetchall()
        return [str(row["from_address"]) for row in rows]

    def purge_personal_email_avatars(self) -> int:
        """Enforce the sender-photo privacy boundary retroactively: remove every ``email:`` lookup
        cached for a sender who never mailed a @redhat.com account (a personal-only contact whose
        address should never have gone to Red Hat Slack), and un-stamp their Gmail messages. Returns
        how many personal-only cached lookups were purged."""
        with self._tx():
            rows = self._conn.execute(
                "SELECT substr(cache_key, 7) AS email FROM avatar_cache WHERE cache_key LIKE 'email:%'"
                " AND substr(cache_key, 7) NOT IN ("
                "   SELECT DISTINCT from_address FROM messages"
                "   WHERE source = 'gmail' AND account LIKE '%@redhat.com')"
            ).fetchall()
            emails = [str(row["email"]) for row in rows]
            for email in emails:
                self._conn.execute("DELETE FROM avatar_cache WHERE cache_key = ?", ("email:" + email,))
                self._conn.execute(
                    "UPDATE messages SET avatar_url = ''"
                    " WHERE source = 'gmail' AND from_address = ? AND TRIM(COALESCE(avatar_url,'')) <> ''",
                    (email,),
                )
        return len(emails)

    def record_email_avatar(self, email: str, image_url: str) -> int:
        """Cache one email->photo result (a miss when ``image_url`` is empty) and, on a hit, stamp the
        photo onto that sender's un-stamped Gmail messages. Returns how many messages were stamped."""
        if not email:
            return 0
        self.put_cached_avatar("email:" + email, image_url, None, "", missing=not image_url)
        if not image_url:
            return 0
        with self._tx():
            cur = self._conn.execute(
                "UPDATE messages SET avatar_url = ?"
                " WHERE source = 'gmail' AND from_address = ? AND TRIM(COALESCE(avatar_url, '')) = ''",
                (image_url, email),
            )
        return cur.rowcount

    def purge_missing_email_avatars(self) -> int:
        """Delete every cached email->photo MISS. A negative must only come from a real Slack
        users_not_found; a miss cached by a transient failure (no token, ratelimited, timeout) would
        wrongly suppress that sender for the 7-day TTL, so we clear them and let the next pass re-ask.
        Returns how many negative entries were purged."""
        with self._tx():
            cur = self._conn.execute("DELETE FROM avatar_cache WHERE cache_key LIKE 'email:%' AND missing = 1")
        return cur.rowcount

    def purge_non_slack_avatars(self) -> dict[str, int]:
        """Clear any stored avatar that isn't a real Slack-CDN (*.slack-edge.com) photo -- e.g. a
        secure.gravatar.com default Slack returns when a user has no uploaded picture (Scott's rule is
        no Gravatar, and the avatar endpoint only serves slack-edge anyway). Clears the stamp from
        messages and drops the matching positive cache entries (negatives are left). Returns counts."""
        like = "https://%.slack-edge.com/%"
        with self._tx():
            msgs = self._conn.execute(
                "UPDATE messages SET avatar_url = '' WHERE TRIM(COALESCE(avatar_url, '')) <> ''"
                " AND avatar_url NOT LIKE ?",
                (like,),
            ).rowcount
            cache = self._conn.execute(
                "DELETE FROM avatar_cache WHERE image_url <> '' AND image_url NOT LIKE ?",
                (like,),
            ).rowcount
        return {"messages": msgs, "cache": cache}

    def email_avatar_stats(self) -> dict[str, int]:
        """Coverage for the sender-photo lookup: distinct Gmail senders, how many resolved to a Slack
        photo, and how many came back with no match (both are cached so we don't re-ask)."""
        with self._lock:
            senders = self._conn.execute(
                "SELECT COUNT(DISTINCT from_address) FROM messages WHERE source = 'gmail' AND from_address LIKE '%@%'"
            ).fetchone()[0]
            resolved = self._conn.execute(
                "SELECT COUNT(*) FROM avatar_cache WHERE cache_key LIKE 'email:%' AND missing = 0"
            ).fetchone()[0]
            missing = self._conn.execute(
                "SELECT COUNT(*) FROM avatar_cache WHERE cache_key LIKE 'email:%' AND missing = 1"
            ).fetchone()[0]
        return {"senders": int(senders), "resolved": int(resolved), "missing": int(missing)}
