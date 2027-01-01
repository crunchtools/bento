# SPDX-License-Identifier: AGPL-3.0-or-later
"""Row dataclasses and the small pure helpers that build, convert, and compute over
store rows -- ids, timestamps, projections, retry timing, and settings merge."""

from __future__ import annotations

import base64
import binascii
import copy
import hashlib
import json
import re
import sqlite3
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta, tzinfo
from typing import Any

from bento.eml import (
    IngestMessage,
    ParsedEml,
    attachment_note,
    compose_eml,
    files_from_json,
    media_from_json,
    parse_date_utc,
    parse_display_date_utc,
    parse_eml,
)
from bento.emoji import reactions_to_list

from ._constants import _EMAIL_RE, ACTION_RETRY_BACKOFF_CAP

#: The non-Gmail (chat) sources: a conversation of short messages rather than mail. They share the
#: recipient-line rules below -- a Slack channel is named by its #chip, a received message reads "me".
_CHAT_SOURCES = ("slack", "messages", "messenger", "linkedin")


def slack_conv_from_permalink(permalink: str) -> str:
    """The Slack channel id out of a message permalink (``…/archives/<CHANNEL>/p<ts>``), or '' if the
    URL has no ``/archives/<id>/`` segment. Used to recover the channel to open for a channel-thread
    reply, whose thread_id carries only the root ts."""
    marker = "/archives/"
    i = permalink.find(marker)
    if i < 0:
        return ""
    rest = permalink[i + len(marker) :]
    j = rest.find("/")
    return rest[:j] if j >= 0 else rest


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
    #: Messenger message-request class: '' ordinary, 'request' ("You may know"), 'spam' (Spam tab). A
    #: non-'' thread is kept out of the main inbox and the unread counts and shows only under Requests.
    request: str = ""
    #: Whether this is an end-to-end-encrypted Messenger conversation. Messenger takes a spam REPORT
    #: only on an e2ee chat, so the web greys "Report spam" off a non-e2ee thread. False for non-Messenger.
    e2ee: bool = False
    #: Whether any of the thread's messages is in the inbox. Computed from the shared row SELECT (never a
    #: stored column), so one row shape serves the list, search and the GET /api/sync change feed. The feed
    #: carries it so the client can place a brand-new conversation into the "all"/inbox views live (#121).
    in_inbox: bool = False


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
    #: The text of the message this one replies to (Messenger quoted bubble), so the reader shows a small
    #: quote above it; "" when not a reply.
    reply_to: str = ""
    #: The video, voice clip, file or shared link this message carries, as ``({"kind","url","title"}, ...)``.
    media: tuple[dict[str, str], ...] = ()
    #: Whether this went as plain SMS/MMS, so the reader greys the reply that quotes it.
    sms: bool = False
    #: The files on a chat message, as ``({"id","name","mime","size","link"}, ...)``.
    files: tuple[dict[str, str | int], ...] = ()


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
    #: True when this is an end-to-end-encrypted Messenger chat (any of its messages carries the sticky
    #: e2ee flag). The open-thread toolbar greys "Report spam" off a non-e2ee chat, so the detail payload
    #: must carry this the way the list row does. False for every non-Messenger thread.
    e2ee: bool = False
    #: Whether Messenger has this chat in its archive, where an encrypted one has another address (a3048). Not the same
    #: as out of Bento's inbox: see ``_ARCHIVED_THERE``. False for every non-Messenger thread.
    archived: bool = False
    #: True when this is Scott's Messenger self-chat (his note-to-self conversation: no other sender, and
    #: the conversation name is his own). Messenger's self-chat row menu offers no Report, so the toolbar
    #: greys Report spam off it with a reason rather than queuing an action that can't be mirrored (a2795 M23b).
    self_chat: bool = False
    #: Whether any message in the thread is unread, as on the list row, so the toolbar can offer Mark read
    #: on a thread opened from outside the loaded list (search, a direct link).
    unread: bool = False
    #: A chat's name alone: its channel, or who it is with. Unlike ``title`` it never holds a message's words, so it
    #: is what may go out to other people (a2940). "" for Gmail, and for a chat naming nobody but Scott.
    chat_name: str = ""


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
    #: True when this label has no Gmail source for the account it was fetched for, so applying it
    #: only tags the thread inside Bento and never mirrors to Gmail. Only labels_for_account sets it.
    local_only: bool = False
    #: True when the label HAS a Gmail source for the account but its Gmail id isn't learned yet (an
    #: empty label: no mail carries it). Applying it stays Bento-local until the id is known, so the
    #: picker can say it won't reach Gmail until it has mail. Only labels_for_account sets it.
    mirror_pending: bool = False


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
    #: The exact page this account syncs from, matched to a browser tab by URL (spec 003 §4.2).
    #: '' until known: single-URL drivers get it at creation, gmail/slack learn it from the first tab.
    url: str = ""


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
    """Whether a message row is a Slack, Messages, Messenger or LinkedIn (chat) line, not Gmail."""
    return str(row["source"]) in _CHAT_SOURCES


def sender_names(row: Any) -> list[str]:
    """Who a stored message is from, one name each. A Google Messages group whose sender is not known -- its list
    preview -- is stored under the conversation's name, which is its members joined ("Dan Roe, Mel Roe"): read as
    one name, that listed everyone again in the title (a2901)."""
    name = str(row["from_name"] or "")
    if str(row["source"]) == "messages" and str(row["chip"]) == "Group DM":
        return name.split(",")
    return [name]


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
    """Chat (Slack / Messages / Messenger), like Gmail: the other party -- the DM contact or group
    members from each line's full sender name and recipients, or the channel chip when only Scott
    posted -- then "me" when Scott took part. Names are kept in FULL (the sender column elsewhere
    shortens to a first name; a contact that arrives both as a sender and on a recipient line would
    otherwise read twice, e.g. "Mike, Mike Panetta") and deduped by exact name, oldest-first, so a
    distinct one-word contact is never folded onto an unrelated fuller name (a2807). ``senders`` is
    read only to tell whether Scott is in the thread and as the last-ditch fallback."""
    chat_rows = [row for row in rows if _is_chat(row)]
    people: list[str] = []
    seen: set[str] = set()

    def add(name: str) -> None:
        name = name.strip()
        if not name or name == "me":
            return
        # Dedupe on the normalised display name (a2886): the same contact under two numbers can spell it
        # with different spacing/case, which an exact match would list twice.
        key = _norm_name_key(name)
        if key not in seen:
            seen.add(key)
            people.append(name)

    for row in chat_rows:
        # Scott's own line: his account address, or the chat "self" marker.
        is_me = str(row["from_address"]) == "self" or (
            bool(row["from_address"]) and row["from_address"] == row["account"]
        )
        if not is_me:
            for name in sender_names(row):
                add(name)
        for recipient in str(row["to_line"] or "").split(","):
            add(recipient)
    # A channel only Scott posted in has no recipient to name it, so its chip stands in.
    channel = next((str(row["chip"]) for row in chat_rows if str(row["chip"] or "").startswith("#")), "")
    if not people and channel:
        people.append(channel)
    if "me" in senders:
        people.append("me")
    return tuple(people) if people else tuple(senders)


def is_self_addressed(source: str, from_address: str, account: str, to_line: str) -> bool:
    """Whether a message is one Scott sent only to himself -- a chat note-to-self / self-DM, or mail to
    his own address with no other recipient. Such a message makes its thread an inbox thread, and each
    new one re-surfaces that thread unread like a received message (a2813). A message to anyone else,
    even one Scott sent, is NOT self-addressed and keeps today's sent-only behaviour.

    Chat (Slack / Messages / Messenger / LinkedIn): Scott's own line is marked ``from_address='self'`` and a
    self-conversation names him ("me") as its only recipient -- the collectors emit that for a DM / chat
    whose single party is Scott, which is what tells a note-to-self apart from a send to a contact whose
    name is not resolved yet. Gmail: from his own mailbox address, to that same address and no one else."""
    recipients = [part.strip().casefold() for part in (to_line or "").split(",") if part.strip()]
    if source in _CHAT_SOURCES:
        return from_address == "self" and recipients == ["me"]
    acct = (account or "").strip().casefold()
    if not acct or (from_address or "").strip().casefold() != acct:
        return False
    # Every recipient is his own address, in either header form ("addr" or "Name <addr>"). Matched as a
    # whole token, never a substring, so a different address that merely ends in his (notscott@…) is not
    # mistaken for him.
    return bool(recipients) and all(r == acct or r.endswith("<" + acct + ">") for r in recipients)


def _derive_chat_to_line(source: str, chip: str, from_address: str, to_line: str) -> str:
    """Fill a chat row's recipient ("to") line when the collector left it empty, so the reader names
    who the message went to instead of rendering a bare "to …". A Slack channel post is named by its
    "#channel" chip -- a channel is shown by its name, never a member list -- and an INCOMING text
    (Messages / Messenger / LinkedIn, a message NOT sent by Scott) is addressed to him, so it reads "me" exactly
    as Gmail shows received mail. A Slack DM / group DM is left to the API backfill (and the one-off
    migration), which resolve the real members; an outgoing row already carries its recipient. A
    non-chat source, or a line already filled, is returned unchanged."""
    if source not in _CHAT_SOURCES or to_line.strip():
        return to_line
    chip = chip.strip()
    if chip.startswith("#"):
        return chip
    if source in ("messages", "messenger", "linkedin") and from_address != "self":
        return "me"
    return to_line


def _norm_name_key(name: str) -> str:
    """The key a display name is deduped on: trimmed, inner whitespace collapsed to one space, and
    casefolded. The same person seen under two phone numbers or in two scrapes can carry the name with
    different spacing or case, so comparing on this key -- while keeping the first form seen -- folds
    the twins together (a2886)."""
    return " ".join(name.split()).casefold()


def dedupe_display_names(names: Iterable[str]) -> list[str]:
    """``names`` deduped by display name, first-appearance order kept, the first form of each seen
    returned. Blanks are dropped. Fixes a group title listing a participant twice because two rows for
    the one person spelled the name differently ('Group DM: Melina Boyce, Dan Boyce, Dan Boyce,
    Melina Boyce', a2886). "me" is deduped the same way as any other name."""
    out: list[str] = []
    seen: set[str] = set()
    for raw in names:
        name = raw.strip()
        if not name:
            continue
        key = _norm_name_key(name)
        if key not in seen:
            seen.add(key)
            out.append(name)
    return out


def _thread_other_parties(rows: list[Any]) -> list[str]:
    """The non-"me" participants of a chat thread, first-seen order, deduped: every sender who is not
    Scott, plus every name already written on a row's recipient line (minus "me" and any "#channel"
    chip). Used by the one-off to-line backfill to name an OWN (self) message's recipient, which only
    a whole-thread view reveals."""
    others: list[str] = []
    seen: set[str] = set()

    def add(name: str) -> None:
        name = name.strip()
        if not name or name == "me" or name.startswith("#"):
            return
        # Dedupe on the normalised display name (a2886), so a twin spelling does not list a person twice.
        key = _norm_name_key(name)
        if key not in seen:
            seen.add(key)
            others.append(name)

    for row in rows:
        if str(row["from_address"] or "") != "self":
            add(str(row["from_name"] or ""))
        for part in str(row["to_line"] or "").split(","):
            add(part)
    return others


def _backfill_chat_to_line(source: str, chip: str, from_address: str, from_name: str, others: list[str]) -> str:
    """The recipient line for ONE chat row the migration found stored empty, Gmail-style and matching
    what the collectors now send. A Slack channel is its "#channel" chip. Otherwise the recipients are
    the thread's other parties minus this row's own author: a SENT row (Scott's own) names them
    directly; a RECEIVED row appends "me" (so a 1:1 reads "me" and a group reads "them…, me"). A sent
    row whose thread revealed no other name falls back to the chip, then to "me", so no row is ever
    left blank -- the invariant the migration exists to guarantee."""
    if source not in _CHAT_SOURCES:
        return ""
    chip = chip.strip()
    if chip.startswith("#"):
        return chip
    recipients = [name for name in others if name != from_name.strip()]
    if from_address == "self":
        return ", ".join(recipients) or chip or "me"
    recipients.append("me")
    return ", ".join(recipients)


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


def forgets_shared_post(source: str, body_text: str, stored: str) -> bool:
    """Whether a LinkedIn message came back without the author and words of the post it shares, which Bento has.
    LinkedIn's data only points to the post: the rest is read while the conversation is open on LinkedIn."""
    known = "[Shared post by " in stored or "[Shared post: " in stored
    return source == "linkedin" and known and "[Shared post]" in body_text


#: A line the LinkedIn collector writes for something attached to a message: "[Photo]", "[File: plan.pdf]".
_ATTACHED_LINE_RE = re.compile(r"\[[A-Z][a-z ]+(: .*)?\]")


def adds_attachment(fuller: str, thinner: str) -> bool:
    """Whether ``fuller`` is ``thinner`` and, on lines of their own, only the names of what was attached."""
    added = fuller.removeprefix(thinner + "\n")
    return bool(thinner) and added != fuller and all(_ATTACHED_LINE_RE.fullmatch(line) for line in added.split("\n"))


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
        reply_to=str(row["reply_to"]) if "reply_to" in row.keys() else "",  # noqa: SIM118 — sqlite3.Row `in` tests values, not keys
        media=_media_items(str(row["media"])) if "media" in row.keys() else (),  # noqa: SIM118 — sqlite3.Row `in` tests values, not keys
        sms=bool(row["sms"]) if "sms" in row.keys() else False,  # noqa: SIM118 — sqlite3.Row `in` tests values, not keys
        files=_file_items(str(row["files"])) if "files" in row.keys() else (),  # noqa: SIM118 — sqlite3.Row `in` tests values, not keys
    )


def _media_items(raw: str) -> tuple[dict[str, str], ...]:
    """The stored ``media`` JSON column, defensively: a bad or empty value is no media, never a raise."""
    try:
        return media_from_json(json.loads(raw)) if raw else ()
    except ValueError:
        return ()


def _file_items(raw: str) -> tuple[dict[str, str | int], ...]:
    """The stored ``files`` JSON column, defensively: a bad or empty value is no files, never a raise."""
    try:
        return files_from_json(json.loads(raw)) if raw else ()
    except ValueError:
        return ()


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


def failure_counts(row: sqlite3.Row, turn: int | None, handed_out: str) -> bool:
    """Whether a report that something did not land says anything about it now: only while it is still handed
    out, and only from the try it was last handed out for. ``turn`` is None from an extension too old to say."""
    return str(row["state"]) == handed_out and turn in (None, int(row["turn"]))
