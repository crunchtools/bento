# SPDX-License-Identifier: AGPL-3.0-or-later
"""Compose the canonical ``.eml`` for an ingested message.

The spec makes **`.eml` (RFC 5322) the base unit**: every message's raw source is
stored as its ``.eml``. When the browser extension can fetch the true wire source (Gmail's
"show original"), that is stored verbatim and ``parse_eml`` reads the bodies and headers
back out of it for display. When it can only scrape a handful of fields, the *server*
composes a well-formed ``.eml`` from those fields (``compose_eml``). Either way there is
one storage shape for everything, whatever the collector could see.

Nothing here interprets a body as an instruction: a body is untrusted content that is
only ever stored and displayed, never executed.
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass
from datetime import UTC, datetime, tzinfo
from email import message_from_string, policy
from email.message import EmailMessage
from email.utils import format_datetime, formataddr, parseaddr, parsedate_to_datetime
from html import unescape
from html.parser import HTMLParser

from bento.sources import DEFAULT_SOURCE as _DEFAULT_SOURCE
from bento.sources import KNOWN_SOURCES as _KNOWN_SOURCES

log = logging.getLogger("bento.eml")

#: The sources a message can come from; the inbox marks each item by its source. The registry
#: (``bento.sources``) owns these now; bound here as module globals so eml stays the import hub
#: its existing callers use (``from bento.eml import KNOWN_SOURCES``).
KNOWN_SOURCES = _KNOWN_SOURCES
DEFAULT_SOURCE = _DEFAULT_SOURCE

#: The only image MIME types Bento accepts and serves for message photos. Passive raster formats only:
#: SVG (image/svg+xml) can carry active script and would be stored same-origin XSS when the media
#: endpoint serves it, so it is deliberately excluded here, at ingest and at serve.
SAFE_IMAGE_MIME_TYPES = ("image/png", "image/jpeg", "image/gif", "image/webp")

#: The sources whose messages name their files, each handed over by the extension (a Gmail message holds its own).
FILE_SOURCES = ("slack", "linkedin", "messenger", "messages")

#: The attachments a Messenger bubble can name that are not plain pictures.
MEDIA_KINDS = ("video", "audio", "file", "link", "call")
MEDIA_MAX_PER_MESSAGE = 10
MEDIA_MAX_URL = 2000


@dataclass(frozen=True)
class IngestMessage:
    """One message as the collector saw it. Every field but the body is a short
    header projection; the bodies are stored for display and future summarising.

    ``source`` says which connector it came from; ``source_message_id`` and
    ``source_thread_id`` are that connector's own ids when the page exposes them (the
    Gmail message/thread id, a Slack channel/thread id), used for grouping and dedup.
    """

    from_name: str = ""
    from_address: str = ""
    to: str = ""
    subject: str = ""
    date: str = ""
    snippet: str = ""
    body_text: str = ""
    body_html: str = ""
    eml: str = ""
    source: str = DEFAULT_SOURCE
    source_message_id: str | None = None
    source_thread_id: str | None = None
    #: The source's own canonical timestamp as a Unix epoch (seconds), when the page
    #: exposes one (Slack carries it). It is the first choice for ordering; a Gmail
    #: message instead carries its time in the ``.eml`` Date header.
    ts: float | None = None
    #: Whether the source shows this message as unread (Gmail renders unread rows bold). Drives
    #: the bold/weight treatment of a thread in the list. Best-effort from the scrape.
    #: None when the scrape didn't say: then a stored message keeps its mark (a2985).
    unread: bool | None = False
    #: Whether ``from_name`` was resolved authoritatively from the source API (the Slack web-API
    #: backfill resolves it from users.info), as opposed to read off the rendered page. An authoritative
    #: name always wins on ingest; a scraped one only fills an empty name, so the API backfill and the
    #: DOM scrape can never flip a sender between a real name and a handle. Not set for Gmail.
    from_name_sourced: bool = False
    #: Whether this message is in the account's inbox. Not a wire field: the server sets it
    #: from the scrape's view and the message's labels before storing. None means "unknown,
    #: leave the stored membership unchanged"; a new unknown row defaults to in the inbox.
    in_inbox: bool | None = None
    #: Emoji reactions as a JSON string ``[{"emoji","count"}]`` (or an un-normalised raw string
    #: the collector handed us). ``store`` canonicalises and demojizes it on write. ``""`` = none.
    reactions: str = ""
    #: Conversation descriptor chip: '#channel' / 'DM' / 'Group DM' for Slack, '' for Gmail.
    chip: str = ""
    #: Canonical source permalink for this message (Slack's own message URL from search.messages),
    #: used by "Open in Slack"; '' for Gmail and for Slack messages that carried none.
    permalink: str = ""
    #: Sender's small profile-photo URL (Slack's ``profile.image_72`` from users.info), resolved by
    #: the scraper alongside the display name. Bento caches and serves the bytes; '' falls back to a
    #: coloured initial. Gmail rows carry this only via a users.lookupByEmail match.
    avatar_url: str = ""
    #: Photos/media the collector read from the rendered conversation (Messages step 3). Each is
    #: ``{"id": <stable, colon-free media id>, "mime": "image/...", "data": <base64 bytes>}`` -- the
    #: bytes the page already decrypted and drew, captured in the content script so the UI never hits
    #: an origin and no credential is used. ``store`` writes the bytes to the media table and keeps
    #: ``{id, mime}`` refs on the row; ``data`` is NEVER logged. ``()`` when none.
    photos: tuple[dict[str, str], ...] = ()
    #: The profile photo Messenger draws beside this row, in the same shape and with the same rule: the sender's
    #: on a message, the chat's own on its list row. At most one; ``()`` when none was drawn.
    avatar: tuple[dict[str, str], ...] = ()
    #: Messenger message-request class: '' (ordinary), 'request' (the "You may know" folder) or 'spam'
    #: (the Spam tab). A non-'' value keeps the thread out of the main inbox and the unread counts; it
    #: shows only under the Messenger Requests filter. Any other value is coerced to '' on ingest.
    request: str = ""
    #: Whether this is an end-to-end-encrypted Messenger conversation (its links are ``/e2ee/t/<id>``).
    #: Messenger only takes a spam REPORT on an e2ee chat, so the UI greys "Report spam" off a non-e2ee
    #: thread and the server refuses the action on one. False for every other source. Best-effort scrape.
    e2ee: bool = False
    #: The text of the message this one replies to (Messenger "You replied to …" / a quoted bubble), so the
    #: reader can show a small quote above the reply. "" when not a reply. Best-effort scrape.
    reply_to: str = ""
    #: What a Messenger bubble carries besides text: ``({"kind", "url", "title"}, ...)`` with kind one of
    #: ``MEDIA_KINDS``; only a shared link has a url. ``()`` when none.
    media: tuple[dict[str, str], ...] = ()
    #: The files a source in FILE_SOURCES says are on a message: ``({"id", "name", "mime", "size", "link"}, ...)``,
    #: ``link`` being where Slack shows the file ("" elsewhere). Their contents come later, by id (see store.media).
    #: ``()`` when none.
    files: tuple[dict[str, str | int], ...] = ()
    #: The ``source_message_id`` this same bubble carried while Messenger was still sending it; the store
    #: drops a row kept under it. Not stored; a transient ingest hint. "" when there was none.
    supersedes: str = ""
    #: Whether Google Messages carried this bubble as plain SMS/MMS, which it offers no Reply on.
    sms: bool = False
    #: Whether this row came from a full bubble harvest that actually inspected the reaction area (Messenger
    #: open-thread read). When True, an empty ``reactions`` is authoritative -- Scott took the reaction off --
    #: and clears a stale stored value; when False (a list-summary row, or any thinner scrape) an empty value
    #: preserves the stored reactions instead of blanking them (batch 11). Not stored; a transient ingest hint.
    reactions_read: bool = False

    @classmethod
    def from_json(cls, raw: object, default_source: str = DEFAULT_SOURCE) -> IngestMessage:
        """Build from one decoded JSON object, coercing every field to the right type
        and ignoring unknown keys. ``default_source`` applies when the message omits its
        own ``source``. Raises ``TypeError`` if ``raw`` is not an object."""
        if not isinstance(raw, dict):
            raise TypeError("each message must be a JSON object")

        def text(key: str) -> str:
            value = raw.get(key, "")
            return value if isinstance(value, str) else ""

        def opt(key: str) -> str | None:
            value = raw.get(key)
            return value if isinstance(value, str) and value else None

        def number(key: str) -> float | None:
            value = raw.get(key)
            # A JSON boolean is an ``int`` in Python but is never a timestamp; reject it.
            if isinstance(value, bool):
                return None
            return float(value) if isinstance(value, (int, float)) else None

        def reactions_field() -> str:
            # Accept the extension's list of {emoji,count} or an already-encoded string; keep it
            # as a JSON string here (store canonicalises + demojizes). Malformed -> "".
            value = raw.get("reactions")
            if value is None or value == "":
                return ""
            if isinstance(value, str):
                return value
            try:
                return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
            except (TypeError, ValueError):
                return ""

        source = text("source") or default_source
        return cls(
            from_name=text("from_name"),
            from_address=text("from_address"),
            to=text("to"),
            subject=text("subject"),
            date=text("date"),
            snippet=text("snippet"),
            body_text=text("body_text"),
            body_html=text("body_html"),
            eml=text("eml"),
            source=source if source in KNOWN_SOURCES else DEFAULT_SOURCE,
            source_message_id=opt("source_message_id"),
            source_thread_id=opt("source_thread_id"),
            ts=number("ts"),
            unread=bool(raw["unread"]) if raw.get("unread") is not None else None,
            from_name_sourced=bool(raw.get("from_name_sourced")),
            reactions=reactions_field(),
            chip=text("chip"),
            permalink=text("permalink"),
            avatar_url=text("avatar_url"),
            photos=_photos_from_json(raw.get("photos")),
            avatar=_photos_from_json([{"id": "face", **face}] if isinstance(face := raw.get("avatar"), dict) else None),
            request=text("request") if text("request") in ("request", "spam") else "",
            e2ee=bool(raw.get("e2ee")),
            reply_to=text("reply_to"),
            media=media_from_json(raw.get("media")),
            files=files_from_json(raw.get("files")) if source in FILE_SOURCES else (),
            supersedes=text("supersedes"),
            sms=bool(raw.get("sms")),
            reactions_read=bool(raw.get("reactions_read")),
        )

    def display_body(self) -> str:
        """The best plain-text body for display: the text body, else the snippet."""
        return self.body_text.strip() or self.snippet.strip()


def _photos_from_json(value: object) -> tuple[dict[str, str], ...]:
    """The ingest batch's ``photos`` field (a list of ``{id, mime, data(base64)}`` for rendered
    images) coerced to a clean tuple. Drops any entry without a colon-free id, an ``image/*`` mime, or
    data -- never trusting the shape and never raising. The bytes are not decoded here (``store``
    validates and writes them); nothing in this list is ever logged."""
    if not isinstance(value, list):
        return ()
    out: list[dict[str, str]] = []
    for item in value:
        if not isinstance(item, dict):
            continue
        mid = item.get("id")
        mime = item.get("mime")
        b64 = item.get("data")
        if not (isinstance(mid, str) and mid and ":" not in mid):
            continue
        if not (isinstance(mime, str) and mime in SAFE_IMAGE_MIME_TYPES):
            continue
        if not (isinstance(b64, str) and b64):
            continue
        out.append({"id": mid, "mime": mime, "data": b64})
    return tuple(out)


def media_from_json(value: object) -> tuple[dict[str, str], ...]:
    """A ``media`` list from an ingest batch or the stored column, coerced to clean ``{kind, url, title}``
    entries. Drops an unknown kind, blanks any url that is not http(s), and never raises."""
    out: list[dict[str, str]] = []
    for item in value[:MEDIA_MAX_PER_MESSAGE] if isinstance(value, list) else []:
        if not isinstance(item, dict) or item.get("kind") not in MEDIA_KINDS:
            continue
        url, title = item.get("url"), item.get("title")
        safe = isinstance(url, str) and len(url) <= MEDIA_MAX_URL and url.lower().startswith(("http://", "https://"))
        words = title[:300] if isinstance(title, str) else ""
        out.append({"kind": item["kind"], "url": str(url) if safe else "", "title": words})
    return tuple(out)


_FILE_ID_RE = re.compile(r"F[A-Z0-9]{2,30}|M[A-Za-z0-9_=-]{2,300}")


def files_from_json(value: object) -> tuple[dict[str, str | int], ...]:
    """A chat message's ``files`` from an ingest batch or the stored column, coerced to clean
    ``{id, name, mime, size, link}`` entries. Drops one without a file id (Slack's own, or elsewhere the message's id
    and the file's place on it), blanks a link that isn't Slack's own, and never raises."""
    out: list[dict[str, str | int]] = []
    for item in value[:MEDIA_MAX_PER_MESSAGE] if isinstance(value, list) else []:
        if not isinstance(item, dict) or not _FILE_ID_RE.fullmatch(str(item.get("id"))):
            continue
        name, mime, size, link = (item.get(key) for key in ("name", "mime", "size", "link"))
        out.append(
            {
                "id": str(item["id"]),
                "name": (name.strip()[:300] if isinstance(name, str) else "") or "file",
                "mime": mime[:100] if isinstance(mime, str) else "",
                "size": size if type(size) is int and size > 0 else 0,
                "link": link if isinstance(link, str) and re.match(r"https://[a-z0-9.-]+\.slack\.com/", link) else "",
            }
        )
    return tuple(out)


def _parse_date(raw: str) -> datetime:
    """Parse the scraped date to a tz-aware datetime, falling back to now (UTC).

    Gmail's DOM dates are human strings ("3:14 PM", "Dec 24"), rarely RFC 5322, so a
    parse failure is expected and is not an error -- we stamp it with the ingest time.
    """
    if raw.strip():
        try:
            parsed = parsedate_to_datetime(raw)
        except (TypeError, ValueError):
            parsed = None
        if parsed is not None:
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=UTC)
            return parsed
    return datetime.now(UTC)


def parse_date_utc(raw: str) -> datetime | None:
    """Parse a date string to a tz-aware **UTC** datetime, or ``None`` when it cannot be
    parsed. Unlike ``_parse_date`` -- which stamps an unparseable date with the ingest time
    so the composed ``.eml`` always has a Date -- this returns ``None`` so an ordering caller
    can fall back to another key (the ingest time) rather than inventing one. A naive parse
    is assumed UTC; an offset-aware one is normalised to UTC."""
    if not raw.strip():
        return None
    try:
        parsed = parsedate_to_datetime(raw)
    except (TypeError, ValueError):
        return None
    if parsed is None:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


# Gmail renders the row date as a human string in the user's locale and LOCAL time, e.g.
# "Fri, Dec 25, YYYY, 1:28 PM" (narrow no-break space before AM/PM). parsedate_to_datetime drops
# the PM, so afternoon mail sorts as morning; these strptime patterns parse it. The string has no
# offset, so it is read in the mailbox's zone (``tz``) and converted to UTC -- reading it as UTC
# (the old behaviour) misdated every row by the user's offset. ``_ts_utc`` prefers the real Date
# header once backfilled, so this path is only the pre-backfill fallback.
_DISPLAY_DATE_FORMATS = (
    "%a, %b %d, %Y, %I:%M %p",  # Fri, Dec 25, YYYY, 1:28 PM
    "%b %d, %Y, %I:%M %p",  # Dec 25, YYYY, 1:28 PM
    "%a, %b %d, %Y",  # Fri, Dec 25, YYYY
    "%b %d, %Y",  # Dec 25, YYYY
)


def parse_display_date_utc(raw: str, tz: tzinfo = UTC) -> datetime | None:
    """Parse Gmail's human display date to a tz-aware UTC datetime, or ``None`` when it
    carries no usable date (a bare time like "6:05 PM" has no day, so ordering falls back to
    the ingest time rather than guessing one). The parsed time is naive; it is read in ``tz``
    (the mailbox's configured zone, defaulting to UTC) and converted to UTC. Honours 12-hour
    AM/PM, unlike the RFC parser. Never raises."""
    cleaned = (raw or "").replace(" ", " ").replace(" ", " ").strip()  # noqa: RUF001 -- narrow/no-break spaces are the exact chars Gmail emits; matched deliberately
    if not cleaned:
        return None
    for fmt in _DISPLAY_DATE_FORMATS:
        try:
            naive = datetime.strptime(cleaned, fmt)  # noqa: DTZ007 -- made aware via replace(tzinfo=tz) below
        except ValueError:
            continue
        return naive.replace(tzinfo=tz).astimezone(UTC)
    return None


#: The text of a stored message that came without any, such as a lone picture.
NO_BODY = "(no body captured)"


def compose_eml(message: IngestMessage) -> str:
    """Compose a well-formed RFC 5322 ``.eml`` string from an ingested message.

    The body is set as plain text (the scraped text or snippet); an HTML part is added
    as an alternative when present. Headers carry what the collector saw.
    """
    eml = EmailMessage()
    eml["From"] = (
        formataddr((message.from_name, message.from_address))
        if message.from_address
        else (message.from_name or "unknown@invalid")
    )
    if message.to:
        eml["To"] = message.to
    eml["Subject"] = message.subject
    eml["Date"] = format_datetime(_parse_date(message.date))
    eml["X-Bento-Source"] = message.source
    if message.source_message_id:
        eml["X-Bento-Source-Message-Id"] = message.source_message_id
    if message.source_thread_id:
        eml["X-Bento-Source-Thread-Id"] = message.source_thread_id

    eml.set_content(message.display_body() or NO_BODY)
    if message.body_html.strip():
        eml.add_alternative(message.body_html, subtype="html")
    return eml.as_string()


@dataclass(frozen=True)
class ParsedEml:
    """What ``parse_eml`` reads back out of a full ``.eml`` source for display and the
    header projection. Every field is a plain string; a missing part or header is ``""``.
    """

    from_name: str
    from_address: str
    to: str
    subject: str
    date: str
    body_text: str
    body_html: str
    #: Emoji reactions read from the message's ``text/vnd.google.email-reaction+json`` part, as a
    #: JSON string ``[{"emoji","count"}]`` (raw shortcodes; store demojizes). ``""`` when none.
    reactions: str = ""
    #: The RFC 5322 ``Message-ID`` header (e.g. ``<abc@host>``), the message's own global identity.
    #: Used to verify a fetched source belongs to the row it is being stored on. ``""`` when absent.
    message_id: str = ""
    #: The other messages this one answers, as RFC Message-IDs from ``References`` + ``In-Reply-To``
    #: (deduped, this message's own id excluded). The latest reply in a thread references all the
    #: earlier ones, so the store compares this against the rows it holds to find missing messages.
    references: tuple[str, ...] = ()


def _part_text(message: EmailMessage, subtype: str) -> str:
    """The decoded text of the best ``text/<subtype>`` body part, or ``""`` if none."""
    body = message.get_body(preferencelist=(subtype,))
    if body is None:
        return ""
    content = body.get_content()
    return content if isinstance(content, str) else ""


class _TextExtractor(HTMLParser):
    """Collects visible text from HTML, dropping the content of script/style/head and
    inserting breaks at block boundaries, so an HTML-only email yields a readable
    ``body_text`` for search, summaries and the plaintext fallback."""

    _SKIP = frozenset({"script", "style", "head", "title", "noscript"})
    _BREAK = frozenset(
        {
            "p",
            "br",
            "div",
            "tr",
            "li",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
            "table",
            "ul",
            "ol",
            "blockquote",
            "section",
            "article",
            "header",
            "footer",
        }
    )

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._parts: list[str] = []
        self._skip_depth = 0

    def handle_starttag(self, tag: str, attrs: object) -> None:  # noqa: ARG002
        if tag in self._SKIP:
            self._skip_depth += 1
        elif tag in self._BREAK:
            self._parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in self._SKIP and self._skip_depth:
            self._skip_depth -= 1
        elif tag in self._BREAK:
            self._parts.append("\n")

    def handle_data(self, chunk: str) -> None:
        if not self._skip_depth and chunk.strip():
            self._parts.append(chunk)

    def text(self) -> str:
        return "".join(self._parts)


def html_to_text(html: str) -> str:
    """Best-effort plaintext from an HTML body: strip tags, drop script/style, collapse
    runs of whitespace, and keep line breaks at block boundaries. Never raises -- a
    malformed fragment falls back to a crude tag strip, because an HTML-only message must
    still get a usable ``body_text``."""
    if not html.strip():
        return ""
    try:
        parser = _TextExtractor()
        parser.feed(html)
        parser.close()
        text = parser.text()
    except (ValueError, AssertionError) as exc:
        log.warning("html_to_text parser failed, using crude strip: %s", exc)
        text = unescape(re.sub(r"(?is)<(script|style).*?</\1>", "", html))
        text = re.sub(r"(?s)<[^>]+>", " ", text)
    # Collapse spaces/tabs within a line, trim each line, and squeeze blank-line runs.
    lines = [re.sub(r"[ \t\xa0]+", " ", ln).strip() for ln in text.splitlines()]
    out: list[str] = []
    blank = False
    for ln in lines:
        if ln:
            out.append(ln)
            blank = False
        elif not blank:
            out.append("")
            blank = True
    return "\n".join(out).strip()


#: Gmail carries emoji reactions in a dedicated MIME part rather than the body.
_REACTION_CONTENT_TYPE = "text/vnd.google.email-reaction+json"


def _reaction_senders(senders: object) -> list[str]:
    """The reactor names from a Gmail reaction entry's ``senders``/``users`` list, for the reader's hover.
    Gmail's shape is uncontractual, so this is loose: a member may be a bare string (name or email) or an
    object carrying ``name``/``displayName``/``email``/``address``. Returns a candidate name per member;
    the store (``normalize_reactions``) is what trims and de-dupes. Pure; never raises."""
    if not isinstance(senders, list):
        return []

    def name_of(s: object) -> str:
        if isinstance(s, str):
            return s
        if isinstance(s, dict):
            for key in ("name", "displayName", "email", "address"):
                value = s.get(key)
                if isinstance(value, str) and value:
                    return value
        return ""

    return [n for n in map(name_of, senders) if n]


def _part_reactions(message: EmailMessage) -> str:  # noqa: C901, PLR0912 -- loose parser over Gmail's uncontracted email-reaction JSON shapes
    """Read emoji reactions from the message's ``text/vnd.google.email-reaction+json`` part, if
    present, into a JSON string ``[{"emoji","count"}]`` (raw emoji/shortcodes -- ``store``
    demojizes them). Returns ``""`` when there is no such part or it will not parse; never
    raises, so a malformed reaction part can't break body parsing or ingest.

    Gmail's exact schema is not contractual, so this is deliberately loose: it accepts either a
    top-level list or an object with a ``reactions`` list, and pulls an emoji from whichever of
    ``emoji``/``unicode``/``reaction``/``name`` is present and a count from ``count`` or the
    length of a ``senders``/``users`` list."""
    try:
        raw = ""
        for part in message.walk():
            if (part.get_content_type() or "").lower() == _REACTION_CONTENT_TYPE:
                content = part.get_content()
                raw = content if isinstance(content, str) else ""
                break
        if not raw.strip():
            return ""
        parsed = json.loads(raw)
        entries = parsed.get("reactions", []) if isinstance(parsed, dict) else parsed
        if not isinstance(entries, list):
            return ""
        out: list[dict[str, object]] = []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            emoji = ""
            for key in ("emoji", "unicode", "reaction"):
                value = entry.get(key)
                if isinstance(value, str) and value:
                    emoji = value
                    break
            if not emoji:
                # ``name`` is a bare shortcode ("tada"); wrap it so store demojizes it.
                name = entry.get("name")
                if isinstance(name, str) and name:
                    emoji = f":{name}:"
            if not emoji:
                continue
            senders = entry.get("senders") or entry.get("users")
            reactors = _reaction_senders(senders)
            count = entry.get("count")
            if count is None:
                count = len(senders) if isinstance(senders, list) else 1
            try:
                count = int(count)
            except (ValueError, TypeError):
                count = 1
            row: dict[str, object] = {"emoji": emoji, "count": max(count, 1)}
            if reactors:
                row["reactors"] = reactors  # who reacted, for the reader's hover (a2875); store cleans it
            out.append(row)
        if not out:
            return ""
        return json.dumps(out, ensure_ascii=False, separators=(",", ":"))
    except (ValueError, TypeError, LookupError, UnicodeError, AttributeError) as exc:
        log.warning("could not parse email-reaction part: %s", exc)
        return ""


def _attachment_category(content_type: str, filename: str) -> str:
    """Bucket one attachment into 'image' / 'PDF' / 'file' for the Summary-view note."""
    ctype = (content_type or "").lower()
    name = (filename or "").lower()
    if ctype.startswith("image/"):
        return "image"
    if ctype == "application/pdf" or name.endswith(".pdf"):
        return "PDF"
    return "file"


def attachment_note(raw: str) -> str:
    """A one-line human note of a message's attachments for the Summary view, e.g.
    "2 images, 1 PDF", or "" when it carries none. Counts real attachments and inline images
    (a non-text leaf part with a Content-Disposition of attachment/inline, or any part carrying
    a filename, plus any ``image/*`` part); skips the text bodies and the reaction part. Never
    raises -- an unparseable source yields "", so the Summary view simply shows no note."""
    if not raw.strip():
        return ""
    counts = {"image": 0, "PDF": 0, "file": 0}
    try:
        message = message_from_string(raw, policy=policy.default)
        for part in message.walk():
            if part.is_multipart():
                continue
            ctype = (part.get_content_type() or "").lower()
            if ctype == _REACTION_CONTENT_TYPE:
                continue
            filename = part.get_filename() or ""
            disp = (part.get_content_disposition() or "").lower()
            is_attachment = disp in ("attachment", "inline") or bool(filename)
            is_image = ctype.startswith("image/")
            # The message bodies themselves are never attachments.
            if ctype in ("text/plain", "text/html") and not is_attachment:
                continue
            if not (is_attachment or is_image):
                continue
            counts[_attachment_category(ctype, filename)] += 1
    except (ValueError, TypeError, LookupError, UnicodeError) as exc:
        log.warning("could not read attachments from .eml: %s", exc)
        return ""
    parts = [
        f"{n} {label}{'' if n == 1 else 's'}"
        for label, n in (("image", counts["image"]), ("PDF", counts["PDF"]), ("file", counts["file"]))
        if n
    ]
    return ", ".join(parts)


@dataclass(frozen=True)
class Attachment:
    """One file attached to a message: its name, declared type and position in the source."""

    index: int
    name: str
    content_type: str
    #: False when the message was too big for one request and the extension left this file's contents out.
    kept: bool = True


def _attachment_parts(raw: str) -> list[tuple[Attachment, EmailMessage]]:
    """The parts of a ``.eml`` a mail reader lists as files, each with what is shown of it. An image the
    body itself places (an inline part with a Content-ID, like a signature logo) is part of the text, so
    it is left out. In a message with no text nothing places it, so it is a file like any other: a phone
    sends photos that way."""
    if not raw.strip():
        return []
    found: list[tuple[Attachment, EmailMessage]] = []
    try:
        parts = list(message_from_string(raw, _class=EmailMessage, policy=policy.default).walk())
        has_text = any(
            p.get_content_type() in ("text/plain", "text/html")
            and not p.get_filename()
            and str(p.get_payload()).strip()
            for p in parts
        )
        for part in parts:
            if part.is_multipart() or part.get_content_type() == _REACTION_CONTENT_TYPE:
                continue
            named_file = bool(part.get_filename()) and not (has_text and part.get("Content-ID"))
            if part.get_content_disposition() == "attachment" or named_file:
                kept = bool(str(part.get_payload()).strip())
                name = part.get_filename() or f"attachment {len(found) + 1}"
                found.append((Attachment(len(found), name, part.get_content_type(), kept=kept), part))
    except (ValueError, TypeError, LookupError, UnicodeError) as exc:
        log.warning("could not read attachments from .eml: %s", exc)
        return []
    return found


def list_attachments(raw: str) -> list[Attachment]:
    """Every file attached to a message, in source order, for the reader's list of names."""
    return [shown for shown, _ in _attachment_parts(raw)]


def attachment_bytes(raw: str, index: int) -> tuple[Attachment, bytes] | None:
    """The ``index``-th attached file and its decoded bytes, or None when there is no such file."""
    parts = _attachment_parts(raw)
    if not 0 <= index < len(parts):
        return None
    shown, part = parts[index]
    file_bytes = part.get_payload(decode=True)
    return (shown, file_bytes) if isinstance(file_bytes, bytes) else None


def parse_eml(raw: str) -> ParsedEml | None:
    """Read the bodies and header projection back out of a full ``.eml`` source.

    Prefers the ``text/plain`` part for ``body_text`` and the ``text/html`` part for
    ``body_html``; falls back to ``""`` for whichever is absent. Returns ``None`` when the
    source is empty or cannot be parsed, so the caller composes from scraped fields
    instead. Never raises: a malformed source is a ``None``, not an error -- ingest must
    not fall over on one bad message.
    """
    if not raw.strip():
        return None
    try:
        message = message_from_string(raw, policy=policy.default)
        from_name, from_address = parseaddr(str(message.get("From", "")))
        own_mid = str(message.get("Message-ID", "") or "").strip()
        refs_raw = str(message.get("References", "") or "") + " " + str(message.get("In-Reply-To", "") or "")
        references = tuple(mid for mid in dict.fromkeys(re.findall(r"<[^>]+>", refs_raw)) if mid != own_mid)
        body_text = _part_text(message, "plain")
        body_html = _part_text(message, "html")
        # HTML-only mail (no text/plain part) still needs a body_text so it is searchable,
        # summarisable, countable and drops out of the backfill worklist.
        if not body_text.strip() and body_html.strip():
            body_text = html_to_text(body_html)
        return ParsedEml(
            from_name=from_name,
            from_address=from_address,
            to=str(message.get("To", "") or ""),
            subject=str(message.get("Subject", "") or ""),
            date=str(message.get("Date", "") or ""),
            body_text=body_text,
            body_html=body_html,
            reactions=_part_reactions(message),
            message_id=own_mid,
            references=references,
        )
    except (ValueError, TypeError, LookupError, UnicodeError) as exc:
        # Parsing untrusted scraped source can fail many ways; surface it (not silent)
        # and fall back to composing from the fields, because ingest must not crash.
        log.warning("could not parse scraped .eml, composing from fields instead: %s", exc)
        return None
