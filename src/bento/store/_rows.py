# SPDX-License-Identifier: AGPL-3.0-or-later
"""Row dataclasses and the pure helpers that build and convert them."""

from __future__ import annotations

import base64
import binascii
import copy
import hashlib
import json
import sqlite3
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta, tzinfo
from typing import Any

from bento.eml import (
    IngestMessage,
    ParsedEml,
    attachment_note,
    compose_eml,
    parse_date_utc,
    parse_display_date_utc,
    parse_eml,
)
from bento.emoji import reactions_to_list

from ._constants import (
    _EMAIL_RE,
    _MAX_DAY,
    _MAX_MONTH,
    _SEARCH_DATE_RE,
    _SEARCH_TOKEN_RE,
    _SLACK_ARCHIVES_RE,
    ACTION_RETRY_BACKOFF_CAP,
)


def _fts_phrase(value: str) -> str:
    """One value as an FTS5 phrase literal: wrapped in double quotes (internal quotes doubled) so
    its contents are matched verbatim and never parsed as FTS operators."""
    return '"' + value.replace('"', '""') + '"'


def _search_date(value: str) -> str:
    """A before:/after: value (YYYY/MM/DD or YYYY-MM-DD) as an ISO date, or "" if unparseable."""
    m = _SEARCH_DATE_RE.match(value)
    if not m:
        return ""
    y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if not (1 <= mo <= _MAX_MONTH and 1 <= d <= _MAX_DAY):
        return ""
    return f"{y:04d}-{mo:02d}-{d:02d}"


def _slack_cid_from_permalink(permalink: str) -> str:
    """The channel id out of a Slack message permalink (``…/archives/<CID>/p<ts>``), or "" if absent.
    Used to re-home group-DM rows an older extension split under their own ts (see the #27 migration)."""
    m = _SLACK_ARCHIVES_RE.search(permalink or "")
    return m.group(1) if m else ""


def parse_search_query(q: str) -> dict[str, Any]:  # noqa: C901, PLR0912, PLR0915 -- search-query parser: one branch per supported operator
    """Parse a Gmail-style query into an FTS match string plus structured filters. Operators:
    from:/to:/subject: (text, FTS column-scoped), label: (path substring), is:unread|read|starred,
    in:inbox|anywhere, has:attachment, before:/after: (YYYY/MM/DD), account:redhat|personal|slack|messages,
    and "quoted phrases". An unknown operator is treated as plain text (Gmail's behaviour)."""
    fts_parts: list[str] = []
    out: dict[str, Any] = {
        "is_unread": None,
        "is_starred": None,
        "inbox": None,
        "has_attachment": False,
        "before": "",
        "after": "",
        "account_scope": "",
        "labels": [],
    }
    for m in _SEARCH_TOKEN_RE.finditer(q or ""):
        quoted = m.group(2) is not None
        op = (m.group(1) if quoted else m.group(3)) or ""
        val = m.group(2) if quoted else m.group(4)
        if val is None or val == "":
            continue
        op = op.lower()
        if op in ("from", "to", "subject"):
            cols = {"from": "from_name from_address", "to": "to_line", "subject": "subject"}[op]
            fts_parts.append("{" + cols + "}:" + _fts_phrase(val))
            continue
        if op == "is":
            match val.lower():
                case "unread":
                    out["is_unread"] = True
                case "read":
                    out["is_unread"] = False
                case "starred":
                    out["is_starred"] = True
                case "unstarred" | "nostar":
                    out["is_starred"] = False
                case _:
                    fts_parts.append(_fts_phrase(val))
            continue
        if op == "in":
            v = val.lower()
            if v == "inbox":
                out["inbox"] = True
            elif v in ("anywhere", "all", "allmail"):
                out["inbox"] = None
            else:
                fts_parts.append(_fts_phrase(val))
            continue
        if op == "has":
            if val.lower() in ("attachment", "attachments", "file"):
                out["has_attachment"] = True
            else:
                fts_parts.append(_fts_phrase(val))
            continue
        if op in ("before", "after"):
            iso = _search_date(val)
            if iso:
                out[op] = iso
            else:
                fts_parts.append(_fts_phrase(val))
            continue
        if op == "account":
            v = val.lower()
            if v in ("redhat", "personal", "slack", "messages"):
                out["account_scope"] = v
            else:
                fts_parts.append(_fts_phrase(val))
            continue
        if op == "label":
            out["labels"].append(val.lower())
            continue
        # Bare term, quoted phrase, or unknown operator -> plain FTS text (unknown op dropped).
        fts_parts.append(_fts_phrase(val))
    out["fts_match"] = " ".join(fts_parts)
    out["empty"] = not fts_parts and not any(
        (
            out["is_unread"] is not None,
            out["is_starred"] is not None,
            out["inbox"] is not None,
            out["has_attachment"],
            out["before"],
            out["after"],
            out["account_scope"],
            out["labels"],
        )
    )
    return out


@dataclass(frozen=True)
class ThreadRow:
    """One row in the inbox list: the thread's latest message, plus a count."""

    thread_id: str
    source: str
    account: str
    from_name: str
    from_address: str
    subject: str
    date: str
    snippet: str
    message_count: int
    last_received: str
    #: The thread's latest message's canonical UTC timestamp (ISO-8601), falling back to its
    #: ingest time when none is known. The ordering key and the API's ``timestamp`` field.
    timestamp: str
    #: The row's display title: the EARLIEST (root) message's subject/first line -- a Slack per-day
    #: DM bucket shows that day's opening message, a thread shows its starter. (For Gmail the
    #: earliest and latest message share a subject, so this matches ``subject``.)
    title: str = ""
    #: Conversation descriptor chip: '#channel' / 'DM' / 'Group DM' for Slack, '' for Gmail.
    chip: str = ""
    #: Whether any message in the thread is unread (drives the bold list treatment).
    unread: bool = False
    #: Whether any message in the thread carries the reserved Starred label (drives the ★).
    starred: bool = False
    #: The thread's participants, oldest message first, deduped: a first name, or "me" for one
    #: of Scott's own accounts. Gmail's From column shows these with the message count.
    participants: tuple[str, ...] = ()
    #: The latest message's emoji reactions as ``({"emoji","count"}, ...)``; ``()`` when none.
    reactions: tuple[dict[str, object], ...] = ()
    #: The representative (latest) message sender's avatar URL; '' falls back to a coloured initial.
    avatar_url: str = ""


@dataclass(frozen=True)
class StoredMessage:
    """One stored message, for the thread detail view and the MCP ``get_thread`` tool."""

    message_id: str
    source: str
    from_name: str
    from_address: str
    to: str
    subject: str
    date: str
    body_text: str
    body_html: str
    eml: str
    #: This message's canonical UTC timestamp (ISO-8601), falling back to its ingest time
    #: when none is known. The ordering key and the API's ``timestamp`` field.
    timestamp: str
    #: This message's emoji reactions as ``({"emoji","count"}, ...)``; ``()`` when none.
    reactions: tuple[dict[str, object], ...] = ()
    #: Canonical source permalink (Slack message URL), for "Open in Slack"; ``""`` otherwise.
    permalink: str = ""
    #: Sender's avatar URL (Slack profile.image_72); '' falls back to a coloured initial.
    avatar_url: str = ""
    #: This message's own model summary for the Summary reading tab (a summary of THIS message,
    #: not the thread); "" when none has been generated yet. The async worker fills it in.
    summary: str = ""
    #: A one-line note of this message's attachments ("2 images, 1 PDF"), derived from the ``.eml``
    #: at read time; "" when none. Shown in the Summary tab where the body becomes a summary.
    attachments: str = ""
    #: Photos on this message as ``({"id","mime"}, ...)`` refs into the media table (Messages step 3);
    #: ``()`` when none. The API turns each into a ``/api/media?id=`` url the reader renders.
    photos: tuple[dict[str, str], ...] = ()


@dataclass(frozen=True)
class ThreadDetail:
    """A whole thread: its messages oldest-first, plus the summary when one exists."""

    thread_id: str
    source: str
    subject: str
    #: The display title, matching the list row: Gmail and Slack CHANNELS use the thread's root
    #: (earliest) message; Slack DM / Group DM use the other party's latest line. ``subject`` stays
    #: the latest message's subject (used elsewhere, e.g. the reply editor).
    title: str
    account: str
    summary: str | None
    messages: list[StoredMessage]
    #: Slack only: everyone who posted in the thread, in order of first post, Scott as "me".
    participants: tuple[str, ...] = ()
    #: Total messages in the thread, whether or not this detail carries them all (paging loads the
    #: newest ``limit`` and leaves the rest behind the cursor). Equals ``len(messages)`` when unpaged.
    message_count: int = 0
    #: "Load older" cursor: pass it back as ``before=`` to fetch the page just older than the oldest
    #: message carried here. "" when this detail already reaches the start of the thread.
    older_cursor: str = ""


@dataclass(frozen=True)
class LabelRow:
    """One Bento label for the API: its identity, nesting, colour and full path, plus the
    count of distinct messages carrying it directly (0 when the caller did not ask for it,
    e.g. the label chips on a thread row, which never show a count)."""

    id: int
    name: str
    parent_id: int | None
    color: str
    path: str
    count: int


@dataclass(frozen=True)
class Account:
    """One detected account for the Accounts API and the nav: a Gmail address or a Slack
    workspace, its display name, colour and whether it is enabled (shown and synced)."""

    id: int
    kind: str
    address: str
    display_name: str
    color: str
    enabled: bool
    #: Per-account lookback override in days: None inherits the global default, 0 = all mail, N days.
    lookback_days: int | None = None
    #: Which reading tab opens first for this account's conversations: 'summary' or 'original'.
    #: '' inherits the per-source default (gmail->summary, slack->original); see effective_default_tab.
    default_tab: str = ""
    #: Per-account AI model overrides; '' uses the provider's role default. The provider is derived
    #: from the address (models.provider_for), not stored; a model id must match that provider.
    summarizer_model: str = ""
    drafter_model: str = ""
    #: 'approved' (a real account), 'pending' (detected, awaiting Scott's approval; stores nothing)
    #: or 'dismissed' (Scott said no; never prompted for again).
    status: str = "approved"
    #: This account's own memory server config (newsletter nuggets), or None for the Bento default.
    memory_server: dict[str, Any] | None = None
    #: When newsletter nuggets were turned on for this account (ISO-8601), '' when off.
    newsletter_enabled_at: str = ""


@dataclass(frozen=True)
class SourceLabel:
    """A label as a source system (gmail today) names it, to map onto a Bento label.
    ``path`` carries the nesting the source showed; ``name`` is the leaf."""

    source: str
    source_label_id: str
    name: str
    path: str
    color: str = ""

    @classmethod
    def from_json(cls, raw: object, source: str) -> SourceLabel | None:
        """Build from one decoded ingest catalog entry, or None when it is malformed
        (ingest skips it rather than failing). A usable entry needs a non-empty
        source_label_id and path; name and color are optional."""
        if not isinstance(raw, dict):
            return None

        def text(key: str) -> str:
            value = raw.get(key, "")
            return value if isinstance(value, str) else ""

        source_label_id = text("source_label_id")
        path = text("path")
        if not source_label_id or not path.strip():
            return None
        return cls(
            source=source,
            source_label_id=source_label_id,
            name=text("name"),
            path=path,
            color=text("color"),
        )


def _first_name(from_name: str, from_address: str) -> str:
    """A sender's first name for the From column: the first token of the display name, else the
    first dotted segment of the address local part. "" when neither is available."""
    name = (from_name or "").strip()
    if name:
        return name.split()[0]
    local = (from_address or "").split("@")[0]
    return local.split(".")[0] if local else ""


def _is_chat(row: Any) -> bool:
    """Whether a message row is a Slack or Messages (chat) line, not Gmail."""
    return str(row["source"]) in ("slack", "messages")


def _name_column(rows: list[Any]) -> tuple[str, ...]:
    """The inbox list's name column for one thread's messages (oldest first), deduped.

    Gmail reads the senders, "me" for one of Scott's own addresses. Chat (Slack / Messages)
    names WHO the conversation is with -- see ``_chat_name_column`` -- so a thread whose one
    stored line is Scott's own still lists the contact, never a bare "me" (a2771)."""
    senders: list[str] = []
    seen: set[str] = set()
    for row in rows:
        # Scott's own line: his account address (Gmail), or the "self" marker (chat).
        is_me = (bool(row["from_address"]) and row["from_address"] == row["account"]) or (
            _is_chat(row) and str(row["from_address"]) == "self"
        )
        who = "me" if is_me else _first_name(str(row["from_name"] or ""), str(row["from_address"] or ""))
        if who and who not in seen:
            seen.add(who)
            senders.append(who)
    if not any(_is_chat(row) for row in rows):
        return tuple(senders)  # Gmail: the senders, oldest-first.
    return _chat_name_column(rows, senders)


def _chat_name_column(rows: list[Any], senders: list[str]) -> tuple[str, ...]:
    """Chat (Slack / Messages), like Gmail: the other party -- the DM contact or group members
    from each line's recipients, or the channel chip when only Scott posted -- then "me" when
    Scott took part. ``senders`` is the deduped oldest-first sender list from ``_name_column``."""
    chat_rows = [row for row in rows if _is_chat(row)]
    # The other parties, oldest-first: every non-"me" name on any line's recipients (to_line),
    # deduped. The lists are tiny, so a membership check beats a side set.
    others: list[str] = []
    for row in chat_rows:
        for raw in str(row["to_line"] or "").split(","):
            recipient = raw.strip()
            if recipient and recipient != "me" and recipient not in others:
                others.append(recipient)
    # A channel only Scott posted in has no recipient to name it, so its chip stands in.
    channel = next((str(row["chip"]) for row in chat_rows if str(row["chip"] or "").startswith("#")), "")
    people = [who for who in senders if who != "me"]
    people.extend(name for name in others if name not in people)
    if not people and channel:
        people.append(channel)
    if "me" in senders:
        people.append("me")
    return tuple(people) if people else tuple(senders)


def _norm_account(account: str) -> str:
    """The bare email address in an account string, lowercased. Early scrapes stored the
    account with surrounding junk (a leading ``(`` from the pre-fix label regex), so the
    same mailbox could appear as ``(scott@x`` and ``scott@x``. Normalising both sides lets
    a real-id row recognise its derived twin despite the format change."""
    match = _EMAIL_RE.search(account or "")
    return match.group(0).lower() if match else (account or "").strip().lower()


def derive_message_id(account: str, message: IngestMessage) -> str:
    """A stable id for a message. Prefer the source's own id; otherwise hash the fields
    the collector saw so re-scraping the same row updates it in place rather than
    doubling. The source prefixes the id so two connectors never collide."""
    if message.source_message_id:
        return f"{message.source}:{message.source_message_id}"
    seed = "\x1f".join(
        (
            message.source,
            account,
            message.from_address,
            message.subject,
            message.date,
            message.snippet,
        )
    )
    return f"{message.source}:derived:" + hashlib.sha256(seed.encode("utf-8")).hexdigest()[:20]


def _keep(new: str, existing: sqlite3.Row | None, column: str) -> str:
    """Prefer the incoming value, but fall back to the stored one when the new value is
    empty, so a thinner re-scrape never wipes richer content we already hold."""
    if new or existing is None:
        return new
    return str(existing[column])


@dataclass(frozen=True)
class _Projected:
    """The stored shape of a message: its canonical ``.eml`` plus the projected fields
    the inbox and FTS index read, resolved from whichever source we actually have."""

    eml: str
    from_name: str
    from_address: str
    to: str
    subject: str
    date: str
    body_text: str
    body_html: str
    #: Reactions as a raw JSON string (shortcodes not yet demojized): from the Gmail reaction
    #: MIME part when we have a source ``.eml``, else whatever the collector scraped.
    reactions: str = ""
    #: Conversation descriptor chip ('#channel' / 'DM' / 'Group DM' / ''), set by the collector.
    chip: str = ""
    #: Canonical source permalink (Slack message URL), for "Open in Slack"; '' otherwise.
    permalink: str = ""
    #: Sender's avatar URL (Slack profile.image_72), set by the collector; '' otherwise.
    avatar_url: str = ""
    #: Messages this one's headers imply the thread holds (its References/In-Reply-To ids plus its
    #: own); 0 when there is no real source to read them from. Drives the enumeration worklist.
    expected_count: int = 0


def _action_retry_backoff(retries: int) -> timedelta:
    """How long a transient hold waits before the action is handed out again: exponential in the
    number of holds so far, capped at ACTION_RETRY_BACKOFF_CAP."""
    seconds = min(2**retries, int(ACTION_RETRY_BACKOFF_CAP.total_seconds()))
    return timedelta(seconds=seconds)


def _expected_count(parsed: ParsedEml) -> int:
    """How many distinct messages ``parsed``'s headers imply its thread holds: the References and
    In-Reply-To ids plus the message's own. The latest reply references all the earlier messages, so
    a thread's max of this across its rows is its true size -- compared to the row count to find
    replies that were never scraped as a list row."""
    ids = set(parsed.references)
    if parsed.message_id:
        ids.add(parsed.message_id)
    return len(ids)


def _project(message: IngestMessage) -> _Projected:
    """Resolve what to store for one message. When the collector handed us the full
    ``.eml`` source, keep it verbatim and read the bodies from it, backfilling the header
    projection only where the scraped field was empty. Otherwise compose an ``.eml`` from
    the scraped fields and keep those fields as-is."""
    parsed = parse_eml(message.eml) if message.eml else None
    if parsed is None:
        return _Projected(
            eml=compose_eml(message),
            from_name=message.from_name,
            from_address=message.from_address,
            to=message.to,
            subject=message.subject,
            date=message.date,
            body_text=message.body_text,
            body_html=message.body_html,
            reactions=message.reactions,
            chip=message.chip,
            permalink=message.permalink,
            avatar_url=message.avatar_url,
        )
    return _Projected(
        eml=message.eml,
        # The source's own headers are authoritative PER MESSAGE. The list scrape's sender/recipients
        # /date are conversation-level (Gmail's "From" column shows the thread's participants, not a
        # given reply's author), so for a real source the eml's From/To/Date win; the scraped value is
        # only a fallback when the header is absent. Subject is thread-level, so the scrape stays first.
        from_name=parsed.from_name or message.from_name,
        from_address=parsed.from_address or message.from_address,
        to=parsed.to or message.to,
        subject=message.subject or parsed.subject,
        date=parsed.date or message.date,
        body_text=parsed.body_text or message.body_text,
        body_html=parsed.body_html or message.body_html,
        # Gmail reactions live in the source part; prefer them, else whatever was scraped.
        reactions=parsed.reactions or message.reactions,
        chip=message.chip,
        permalink=message.permalink,
        expected_count=_expected_count(parsed),
    )


def _encode_thread_cursor(timestamp: str, rowid: int) -> str:
    """Opaque 'older than this' cursor for thread paging: the oldest loaded message's (timestamp,
    rowid) pair, base64url-encoded so it is safe in a query string and never parsed by the client."""
    raw = json.dumps([timestamp, rowid], separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii")


def _decode_thread_cursor(cursor: str) -> tuple[str, int] | None:
    """Decode a cursor from ``_encode_thread_cursor``, or None when it is absent or malformed (a bad
    cursor reads as 'no cursor' -- the newest page -- rather than an error)."""
    if not cursor:
        return None
    try:
        raw = base64.urlsafe_b64decode(cursor.encode("ascii"))
        parsed = json.loads(raw)
    except (ValueError, binascii.Error, TypeError):
        return None
    if not isinstance(parsed, list) or len(parsed) != 2:
        return None
    ts, rowid = parsed
    if not isinstance(ts, str) or not isinstance(rowid, int):
        return None
    return ts, rowid


def _row_to_stored_message(row: sqlite3.Row) -> StoredMessage:
    """Build a StoredMessage for the detail view, recovering the body from the stored ``.eml``
    at read time when it is needed. Some older rows were stored with empty ``body_text`` and
    ``body_html`` but a good ``.eml``; rather than force a re-ingest, parse the source now and
    fill the bodies in the returned object (the stored row is left untouched). Never raises --
    a source that will not parse leaves the bodies as they were."""
    body_text = str(row["body_text"])
    body_html = str(row["body_html"])
    eml = str(row["eml"])
    if not body_text and not body_html and eml:
        parsed = parse_eml(eml)
        if parsed is not None:
            body_text = parsed.body_text
            body_html = parsed.body_html
    # Render the owner's own messages as "me" (matching the list's participant tokens): a message whose
    # From is the mailbox it lives in is one Scott sent. Keeps the real from_address for avatars/search.
    from_address = str(row["from_address"])
    account = str(row["account"]) if "account" in row.keys() else ""  # noqa: SIM118 — sqlite3.Row `in` tests values
    from_name = "me" if from_address and from_address == account else str(row["from_name"])
    return StoredMessage(
        message_id=str(row["message_id"]),
        source=str(row["source"]),
        from_name=from_name,
        from_address=from_address,
        to=str(row["to_line"]),
        subject=str(row["subject"]),
        date=str(row["date_raw"]),
        body_text=body_text,
        body_html=body_html,
        eml=eml,
        timestamp=str(row["timestamp"]),
        reactions=tuple(reactions_to_list(str(row["reactions"]))),
        permalink=str(row["permalink"]),
        avatar_url=str(row["avatar_url"]) if "avatar_url" in row.keys() else "",  # noqa: SIM118 — sqlite3.Row `in` tests values, not keys
        summary=str(row["summary"]) if "summary" in row.keys() and row["summary"] else "",  # noqa: SIM118 — sqlite3.Row `in` tests values, not keys
        attachments=attachment_note(eml),
        photos=_photos_refs(str(row["photos"])) if "photos" in row.keys() else (),  # noqa: SIM118 — sqlite3.Row `in` tests values, not keys
    )


def _photos_refs(raw: str) -> tuple[dict[str, str], ...]:
    """The stored ``photos`` JSON column (a list of ``{id, mime}``) as a tuple, defensively: a bad or
    empty value is no photos, never a raise."""
    try:
        items = json.loads(raw) if raw else []
    except (ValueError, TypeError):
        items = []
    out: list[dict[str, str]] = []
    for item in items if isinstance(items, list) else []:
        if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"]:
            mime = item.get("mime")
            out.append({"id": item["id"], "mime": mime if isinstance(mime, str) else ""})
    return tuple(out)


def _ts_utc(message: IngestMessage, tz: tzinfo = UTC) -> str:
    """The canonical UTC timestamp for one message as an ISO-8601 string, or ``''`` when
    unknown (ordering then falls back to the ingest time). Priority: the source's own numeric
    ``ts`` (Slack), then the Date header from a full ``.eml`` or the scraped date string
    (Gmail, read in ``tz`` -- the mailbox's zone -- since the scraped string carries no offset),
    else ``''``. Never raises -- a bad value yields ``''``, not a crashed ingest."""
    # The date-based result, computed first so the numeric-ts path can simply override it
    # (and so an out-of-range epoch recovers to it rather than being silently dropped).
    raw_date = ""
    if message.eml:
        parsed = parse_eml(message.eml)
        if parsed is not None and parsed.date:
            raw_date = parsed.date
    # A real RFC Date header (from raw source) is authoritative. Gmail's scraped string is a
    # human display date, so parse it with the AM/PM-aware display parser -- NOT parsedate,
    # which drops the PM -- falling back to the RFC parser only if the display parse fails.
    when = parse_date_utc(raw_date) if raw_date else None
    if when is None:
        when = parse_display_date_utc(message.date, tz) or parse_date_utc(message.date)
    from_date = when.isoformat() if when is not None else ""
    if message.ts is None:
        return from_date
    try:
        return datetime.fromtimestamp(message.ts, UTC).isoformat()
    except (OverflowError, OSError, ValueError):
        return from_date  # an out-of-range epoch is unusable; recover to the date-based one


def _thread_hex_of(thread_id: str) -> str:
    """The bare Gmail legacy hex of a stored ``thread_id`` ("gmail:<hex>" -> "<hex>")."""
    return thread_id.split("gmail:", 1)[1] if "gmail:" in thread_id else thread_id


def _deep_merge(base: dict[str, Any], overlay: dict[str, Any]) -> dict[str, Any]:
    """Return ``base`` with ``overlay`` merged in, recursing into nested dicts so a
    partial ``{"sources": {"gmail": false}}`` leaves the sibling keys untouched."""
    merged = copy.deepcopy(base)
    for key, value in overlay.items():
        existing = merged.get(key)
        if isinstance(existing, dict) and isinstance(value, dict):
            merged[key] = _deep_merge(existing, value)
        else:
            merged[key] = value
    return merged
