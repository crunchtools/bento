# SPDX-License-Identifier: AGPL-3.0-or-later
"""MessagesMixin: message ingest, bodies, enumeration, and summaries."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import sqlite3
from collections.abc import Iterable, Sequence
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, NamedTuple

from bento.eml import IngestMessage, html_to_text, list_attachments, parse_date_utc, parse_eml
from bento.emoji import demojize_to_unicode, normalize_reactions, predates_own_reaction, preserve_own_reactions
from bento.sources import SOURCES

from ._constants import (
    _ACTIONS_STANDING,
    _BODILESS_ACCOUNTS_SQL,
    _BODY_COLLISION_LIMIT,
    _BODY_MISS_LIMIT,
    _ENUM_PENDING_SQL_ACCOUNT,
    _ENUM_PENDING_SQL_ALL,
    _LINE_COLLECTED,
    _NEEDS_BODY,
    _SLACK_TO_HANDLE_RE,
    _THREAD_BODILESS_SQL,
    _UNSUMMARISED_SQL,
    GMAIL_FOLDER_CHECK_MAX,
    GMAIL_GHOST_CHECK_MAX,
    GMAIL_GHOST_MIN_AGE,
    GMAIL_REMINDER_SENDER,
    GMAIL_TRASH_KEEPS,
)
from ._rows import (
    _CHAT_SOURCES,
    _backfill_chat_to_line,
    _derive_chat_to_line,
    _expected_count,
    _keep,
    _norm_account,
    _project,
    _Projected,
    _thread_hex_of,
    _thread_other_parties,
    _ts_utc,
    adds_attachment,
    derive_message_id,
    forgets_shared_post,
    is_self_addressed,
)
from ._schema import _FTS_COLUMNS
from ._search_index import index_message, is_indexed, unindex_message
from ._search_reads import is_search_count
from .intents import LINE_SOURCES, MARKING, Intent, read_began

log = logging.getLogger("bento.store")


class _OwnClick(NamedTuple):
    """One of Scott's own reactions that a read may be too old to show."""

    action_id: int
    emoji: str
    off: bool  # taken off, not put on


#: A Google Messages list time precise to the minute or hour ("10:17 PM", "5 min", "Now"), not just a day.
_CLOCK_OR_AGE_RE = re.compile(r":|\b(now|mins?|minutes?|hrs?|hours?)\b", re.IGNORECASE)
#: A list time that is an age ("5m", "2 hr", "1w"): its unit's first letter, and how many seconds one is.
_AGE_UNIT_RE = re.compile(r"\d+\s*([mhwy])", re.IGNORECASE)
_AGE_UNIT_SECONDS = {"m": 60, "h": 3600, "w": 7 * 86400, "y": 366 * 86400}
#: How many distinct phrases keep their platform search hits (search_hits). The table is transient
#: UI state -- a re-run re-fills it -- so a handful of recent searches is plenty; older ones are evicted.
_MAX_SEARCH_HIT_QUERIES = 50
#: Messenger's own wording for something Scott sent that has no text, which carries no "You: " for the collector to
#: read. Matched whole, so a contact's "You sent the wrong file" stays the contact's.
_MESSENGER_OWN_NOTICE_RE = re.compile(
    r"You sent (?:an?|\d+) (?:photo|video|GIF|sticker|(?:voice|audio) message|attachment|file|link|location)s?\.?"
)

#: Google Messages' list line for a reaction, "\u200b❤️\u200b to “see you”", behind "Alex: " in a group.
_REACTION_LINE_RE = re.compile("\u200b.*to\\s*“")


def _list_time_error(label: str) -> int:
    """How many seconds a Google Messages or Messenger list time can be off, either way: the collector rounds "2h" to
    the top of an hour and "Mon" to midnight (a2925). A clock time or "now" is good to the minute, anything that isn't
    an age to the day. A line with no label has the time of the message itself."""
    if not label.strip():
        return 0
    if ":" in label or "now" in label.lower():
        return 60
    age = _AGE_UNIT_RE.match(label.strip())
    return _AGE_UNIT_SECONDS[age.group(1).lower()] if age else 86400


def _ts_seconds(value: str) -> float | None:
    """A timestamp string as epoch seconds, or None when empty/unparseable. Accepts an ISO-8601 string
    (received_at, and ISO ts_utc) or a bare epoch-float string, so twin timestamps compare either way."""
    s = str(value or "").strip()
    if not s:
        return None
    try:
        return datetime.fromisoformat(s).timestamp()
    except ValueError:
        try:
            return float(s)
        except ValueError:
            return None


#: A Google Messages list time that reads up to a minute late: "Now", or an age in minutes.
_MINUTE_LABEL_RE = re.compile(r"(?P<now>(?:just )?now)|\d+\s*min(?:ute)?s?", re.IGNORECASE)


def _steady_line_time(message: IngestMessage, line: tuple[str, str, str], existing: sqlite3.Row) -> str:
    """The time to store for a Google Messages list line (its sender, words and time) read again. Its age is rounded,
    so the same line can read a minute later than it did, never earlier than it was said: the earlier time stands
    (a3023). "Now" on a line he has read may be the same words said again, and keeps its own time, which is what makes
    it news."""
    stored = str(existing["ts_utc"])
    label = _MINUTE_LABEL_RE.fullmatch(message.date.strip())
    may_be_news = label is None or (label["now"] is not None and not existing["unread"])
    if may_be_news or line[:2] != (existing["from_address"], existing["snippet"]) or not (line[2] and stored):
        return line[2]
    drift = datetime.fromisoformat(line[2]) - datetime.fromisoformat(stored)
    return stored if timedelta(0) < drift <= timedelta(minutes=1) else line[2]


def _follows_line(newer: tuple[str, str, str, str], line: sqlite3.Row) -> bool:
    """Whether an incoming Google Messages list line (its sender, words, time and time label) is another text than the
    stored ``line``, said after it. The same words are the same text read again, unless their times are further apart
    than an hour and than both labels can be off. Other words that much earlier are an older text, which the list goes
    back to when the latest one is deleted."""
    _, words, newer_at, label = newer
    new, stored = _ts_seconds(newer_at), _ts_seconds(str(line["ts_utc"]))
    later = new - stored if new is not None and stored is not None else 0.0
    unsure = max(3600, _list_time_error(label) + _list_time_error(str(line["date_raw"])))
    if "".join(words.split()) == "".join(str(line["snippet"]).split()):
        return later > unsure
    return later >= -unsure


if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object


def _body_to_fetch(row: sqlite3.Row) -> dict[str, str]:
    """One message as the extension needs it to fetch its source. ``message_id`` is the DB key ("gmail:<hex>"),
    used to report the body back. The om permmsgid needs the BARE legacy hex, so that goes separately: the
    extension must key the per-message fetch on this id, NOT the thread hex (keying on the thread returns the
    thread's first message for every row -- the duplicated-body bug)."""
    thread_id, mid = str(row["thread_id"]), str(row["message_id"])
    return {
        "account": str(row["account"]),
        "message_id": mid,
        "message_hex": mid.split(":", 1)[1] if ":" in mid else mid,
        "thread_hex": thread_id.split("gmail:", 1)[1] if "gmail:" in thread_id else thread_id,
    }


class MessagesMixin(_Base):
    """Message ingest and bodies: upsert, identity, body and enumeration backfill, summaries and briefs."""

    def _derive_body_text_from_html(self) -> None:
        """One-time repair for HTML-only mail stored before body_text was derived from HTML:
        such rows kept body_html but an empty body_text, so they were uncountable, unsearchable
        and never left the backfill worklist. Derive body_text from body_html and reindex FTS.
        Idempotent -- only touches rows that still have html but no text. Caller holds the lock."""
        rows = self._conn.execute(
            "SELECT message_id, body_html FROM messages"
            " WHERE TRIM(COALESCE(body_text, '')) = '' AND TRIM(COALESCE(body_html, '')) <> ''"
        ).fetchall()
        if not rows:
            return
        repaired = 0
        for row in rows:
            text = html_to_text(str(row["body_html"]))
            if not text.strip():
                continue
            mid = str(row["message_id"])
            self._conn.execute("UPDATE messages SET body_text = ? WHERE message_id = ?", (text, mid))
            if self._fts:
                index_message(self._conn, mid)
            repaired += 1
        log.info("derived body_text from html for %d message(s)", repaired)

    def _clear_thread_level_summaries(self) -> None:
        """One-time repair for summaries written by the old THREAD-level summariser, which stored
        one summary across every message of a thread. The Summary tab now shows a summary PER
        message, so those identical copies are wrong; clear any summary shared by 2+ messages of a
        thread so the per-message worker regenerates each one. Self-limiting: once regenerated the
        per-message summaries differ, so they no longer match and are left alone. Caller holds the
        lock."""
        cur = self._conn.execute(
            "UPDATE messages SET summary = NULL WHERE thread_id || char(0) || summary IN ("
            "  SELECT thread_id || char(0) || summary FROM messages"
            "  WHERE TRIM(COALESCE(summary, '')) <> ''"
            "  GROUP BY thread_id, summary HAVING COUNT(*) > 1"
            ")"
        )
        if cur.rowcount:
            log.info("cleared %d thread-level summary copies for per-message regen", cur.rowcount)

    def _resolve_slack_handles(self, source: str, to_line: str) -> str:
        """Turn each "@handle" entry of a Slack "to" line into a person's name. The extension sends
        "@handle" for a group-DM member it knows only from the conversation's "mpdm-" name (Grid
        refuses conversations.members). A Slack handle is the mail local part in Scott's org, so the
        name is the one most often shown on mail from ``handle@…``. No match leaves the bare handle."""
        if source != "slack" or "@" not in to_line:
            return to_line

        def name_for(match: re.Match[str]) -> str:
            handle = match.group(1).lower()
            pattern = handle.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "@%"
            row = self._conn.execute(
                "SELECT from_name FROM messages WHERE source != 'slack' AND from_name != ''"
                " AND from_name NOT LIKE '%@%' AND from_name != 'me'"
                " AND lower(from_address) LIKE ? ESCAPE '\\'"
                " GROUP BY from_name ORDER BY count(*) DESC LIMIT 1",
                (pattern,),
            ).fetchone()
            return str(row[0]) if row else handle

        return _SLACK_TO_HANDLE_RE.sub(name_for, to_line)

    def _resolve_identity(
        self, message: IngestMessage, projected: _Projected, existing: sqlite3.Row | None
    ) -> tuple[str, str, str, str, str]:
        """Resolve a row's per-message identity -- (from_name, from_address, to_line, date_raw,
        ts_utc) -- under the source-wins rule. Per-message identity is owned by the real source,
        not the conversation-level list row: when THIS scrape brings real source its eml headers
        win outright; when it does not but the row was already sourced, keep the stored
        header-derived values rather than let a thin list re-scrape downgrade them (this stopped a
        later inbox scrape from re-stamping a reply with the thread's displayed sender and a
        locale-date timestamp, and a round-minute ts clobbering the Date header); only an unsourced
        row merges on empty."""
        sourced_now = bool(message.eml) and projected.eml == message.eml
        if sourced_now:
            return (
                projected.from_name,
                projected.from_address,
                projected.to,
                projected.date,
                _ts_utc(message, self._display_tz),
            )
        # The source-wins rule protects real, header-derived identity, and only gmail carries a real
        # source ``.eml``. A slack row's stored eml is COMPOSED from the scrape (``compose_eml``), so
        # keying "already sourced" off its presence pinned every slack row's sender and to-line forever
        # (the composed eml made ``bool(existing["eml"])`` always true). Gate it on gmail; slack merges.
        if message.source == "gmail" and existing is not None and bool(str(existing["eml"]).strip()):
            return (
                str(existing["from_name"]),
                str(existing["from_address"]),
                str(existing["to_line"]),
                str(existing["date_raw"]),
                str(existing["ts_utc"]),
            )
        # Merge on empty so a thinner re-scrape never blanks richer stored content. The sender name is
        # the one exception: the Slack API backfill resolves the REAL name from users.info and marks it
        # ``from_name_sourced`` -- that is authoritative and always wins; a DOM scrape (which reads
        # whatever Slack rendered, a handle or a real name) only FILLS an empty name. So the two passes
        # can never flip a sender between "Lee Sample" and "lsample" on successive runs.
        # A Google Messages list row ("L…") is ONE row per conversation, rewritten as its latest line
        # changes, so its sender must follow that line: keeping the first sender ever seen credited
        # Scott's own reply to the contact, and an incoming line to Scott (a2819).
        if message.source == "messages" and (message.source_message_id or "").startswith("L") and projected.from_name:
            return (
                projected.from_name,
                projected.from_address,
                projected.to,
                _keep(projected.date, existing, "date_raw"),
                self._finest_time(message, projected.date, existing),
            )
        # A Messenger list row is the same one rewritten row, so its sender follows the line too (a2825). A scrape
        # that read no line leaves the stored one, and so its sender; every line of the self-chat is Scott's.
        if (
            message.source == "messenger"
            and (message.source_message_id or "").startswith("L")
            and (
                existing is None
                or (
                    message.snippet
                    and not is_self_addressed("messenger", str(existing["from_address"]), "", str(existing["to_line"]))
                )
            )
        ):
            to_line = _keep(projected.to, existing, "to_line")
            own = projected.from_address == "self" or _MESSENGER_OWN_NOTICE_RE.fullmatch(message.snippet)
            # With no name read, the chat's own stands in, but never the "me" a received line is addressed to (a3005).
            known = (to_line, str(existing["from_name"]) if existing is not None else "")
            return (
                "me" if own else projected.from_name or next((n for n in known if n not in ("", "me")), ""),
                "self" if own else projected.from_address,
                to_line,
                _keep(projected.date, existing, "date_raw"),
                self._finest_time(message, projected.date, existing),
            )
        # LinkedIn resolves per-row identity -- sender name/address and the counterpart to-line -- afresh and
        # authoritatively from the conversation's GraphQL on every observe (the sender urn mapped to a name,
        # self excluded), so it must FOLLOW the latest observation: a corrected attribution overwrites a stale
        # stored one rather than being pinned by the merge-on-empty rule below. Without this, a row stored
        # before the self-fix kept its old from_name/to-line forever (an insert-or-ignore on attribution), so a
        # thread title still named Scott. Keep stored date/ts on empty, as the other list-row sources do.
        if message.source == "linkedin" and projected.from_name:
            return (
                projected.from_name,
                projected.from_address,
                projected.to,
                _keep(projected.date, existing, "date_raw"),
                _keep(_ts_utc(message, self._display_tz), existing, "ts_utc"),
            )
        if message.from_name_sourced and projected.from_name:
            from_name = projected.from_name
        elif message.source != "gmail" and existing is not None and str(existing["from_name"]):
            from_name = str(existing["from_name"])
        else:
            from_name = _keep(projected.from_name, existing, "from_name")
        return (
            from_name,
            _keep(projected.from_address, existing, "from_address"),
            _keep(projected.to, existing, "to_line"),
            _keep(projected.date, existing, "date_raw"),
            self._finest_time(message, projected.date, existing),
        )

    def _finest_time(self, message: IngestMessage, date_raw: str, existing: sqlite3.Row | None) -> str:
        """The time to store: this scrape's, unless it is only a coarser reading of the one Google Messages gave before.

        Overnight the list's "10:17 PM" becomes "Tuesday", which reads as that day's midnight: the exact time already
        stored for that day stays, or yesterday's conversations lose their order. A text's own time comes to the
        minute, plus its place in that minute in milliseconds once the page shows the minute whole; a look that shows
        only part of it sends the bare minute, and the place stays (a2819)."""
        ts_utc = _keep(_ts_utc(message, self._display_tz), existing, "ts_utc")
        if message.source != "messages" or existing is None:
            return ts_utc
        new, stored = _ts_seconds(ts_utc), _ts_seconds(str(existing["ts_utc"]))
        if new is None or stored is None:
            return ts_utc
        if (message.source_message_id or "").startswith("L"):
            coarser = not _CLOCK_OR_AGE_RE.search(date_raw) and new <= stored < new + 86400
        else:
            coarser = new % 60 == 0 and new < stored < new + 1
        return str(existing["ts_utc"]) if coarser else ts_utc

    def _own_text_threads_locked(self, messages: list[IngestMessage], self_name: str) -> set[str]:
        """The Google Messages threads in this batch that are Scott texting himself (a2819). The page names that
        conversation "You", or after his own contact card. A name alone proves nothing, a contact can share it,
        so a thread where anyone else has said a line, here or in the store, is never his. The list row ("L…")
        is a preview, not someone speaking."""
        named = {
            f"messages:{m.source_thread_id}"
            for m in messages
            if m.source == "messages" and m.from_address == "self" and m.to.strip().casefold() == self_name.casefold()
        }
        for m in messages:
            if m.source == "messages" and m.from_address != "self" and not (m.source_message_id or "").startswith("L"):
                named.discard(f"messages:{m.source_thread_id}")
        others = (
            "SELECT 1 FROM messages WHERE thread_id = ? AND from_address != 'self' AND message_id LIKE 'messages:M%'"
        )
        return {tid for tid in named if self._conn.execute(others + " LIMIT 1", (tid,)).fetchone() is None}

    def _misfiled_messages_threads_locked(self, account: str, messages: list[IngestMessage]) -> set[str]:
        """The Google Messages threads in this batch whose bubbles already belong to a DIFFERENT stored
        conversation (a2819). A bubble id is ``messages:M<conversation>_<suffix>`` and the suffix hashes
        the page's own message id, so one suffix belongs to one conversation forever; seeing it under a
        second one means the scrape read one chat's bubbles as another's. The caller refuses such a
        thread whole, because good and misfiled rows arrive together. Whole ids are never compared: they
        embed the conversation, so they cannot collide. A ``~`` suffix marks a bubble the page gave no
        id, whose hash is not unique across conversations, so it proves nothing. Logs a count only."""
        bubbles: list[tuple[str, str]] = []
        for message in messages:
            if message.source != "messages" or not message.source_thread_id:
                continue
            prefix = f"messages:M{message.source_thread_id}_"
            message_id = derive_message_id(account, message)
            suffix = message_id.removeprefix(prefix)
            if suffix != message_id and suffix and not suffix.startswith("~"):
                bubbles.append((f"messages:{message.source_thread_id}", suffix))
        if not bubbles:
            return set()
        self._conn.execute("CREATE TEMP TABLE IF NOT EXISTS _messages_bubbles (tid TEXT, suffix)")
        self._conn.execute("DELETE FROM _messages_bubbles")
        self._conn.executemany("INSERT INTO _messages_bubbles (tid, suffix) VALUES (?, ?)", bubbles)
        # CROSS JOIN makes SQLite look up each bubble in the index, not scan every stored text,
        # and ``suffix`` is untyped because an expression index can't serve a TEXT-typed comparison.
        # "messages:M<cid>_" is two characters longer than the thread id "messages:<cid>", so the stored
        # suffix starts at length + 3, the expression idx_messages_bubble_suffix indexes. Splitting on "_"
        # would be wrong: a conversation id may contain one.
        rows = self._conn.execute(
            "SELECT i.tid AS tid, COUNT(*) AS n FROM _messages_bubbles i CROSS JOIN messages m"
            " ON substr(m.message_id, length(m.thread_id) + 3) = i.suffix"
            " WHERE m.source = 'messages' AND m.account = ? AND m.message_id LIKE 'messages:M%'"
            " AND m.thread_id != i.tid GROUP BY i.tid",
            (account,),
        ).fetchall()
        self._conn.execute("DELETE FROM _messages_bubbles")
        for row in rows:
            log.warning("messages ingest refused for one thread: %d bubble(s) belong to another", int(row["n"]))
        return {str(row["tid"]) for row in rows}

    def upsert_messages(  # noqa: C901, PLR0912, PLR0913, PLR0915 -- one row-merge loop: resolve-identity, preserve-on-empty, membership
        self,
        account: str,
        messages: list[IngestMessage],
        reason: str = "inbox-scrape",
        search_query: str = "",
        *,
        observed_at: str | None = None,
        view: str = "",
    ) -> tuple[int, set[str], int]:
        """Store (or replace) each message. Returns ``(count stored, set of thread ids touched,
        count of brand-new messages)``. Idempotent: re-ingesting the same message overwrites it.
        ``reason`` records why in_inbox is at its value for any row whose membership this call
        changes, so a later reconcile bug can be undone surgically.

        ``observed_at`` is when the read of the site began, and ``view`` what it was a read of: what Scott did in
        Bento stands until a later read confirms it (see ``intents``), and a list of search results never says
        whether a stored message is read.

        ``search_query`` names the exact phrase a platform's OWN search returned this batch for (B9);
        when set, every message stored here is recorded as a hit for that phrase (see search_hits),
        so ``search_threads`` lists it even when Bento holds only its preview and local FTS can't
        re-match a phrase buried deep in the body. A chunked search posts several batches under the
        one phrase, so hits ACCUMULATE (no wipe per batch) and a re-run refreshes them."""
        # A Messenger search count is never a title: the line stands in, or nothing, which keeps the stored one (a2980).
        messages = [
            replace(m, subject="" if is_search_count(m.snippet) else m.snippet)
            if m.source == "messenger" and is_search_count(m.subject)
            else m
            for m in messages
        ]
        # Nor is it a recipient: with none, the stored one stays (a2967).
        messages = [replace(m, to="") if m.source == "messenger" and is_search_count(m.to) else m for m in messages]
        # Nor a sender, whom an open chat's message names in both fields (a3005).
        messages = [
            replace(
                m,
                from_name="" if is_search_count(m.from_name) else m.from_name,
                from_address="" if is_search_count(m.from_address) else m.from_address,
            )
            if m.source == "messenger"
            else m
            for m in messages
        ]
        threads: set[str] = set()
        spoke: set[str] = set()  # threads where a message of Scott's own is stored for the first time in this batch
        filed: set[str] = set()  # threads where a stored message turned out to carry files -> re-sent likewise
        departed: set[str] = set()  # threads a re-threaded message LEFT this batch -> re-sent on the next delta
        new_count = 0
        # Scott's own profile name (from his sent Gmail), read before the lock since self_identity() takes it.
        # Only needed to mark his Messenger self-chat; skip the GROUP BY when the batch has no Messenger rows.
        self_name = (
            self.self_identity().get("name", "").strip() if any(m.source == "messenger" for m in messages) else ""
        )
        # Messenger threads carrying a real (non-summary) bubble from someone OTHER than Scott in this batch, so
        # the self-chat detection never fires on a DM that merely shares his name. The L summary row (a list
        # scrape preview) is not a participant, so it is excluded.
        batch_nonself: set[str] = set()
        if self_name:
            for m in messages:
                # Nor is a search hit ("S"), which names no sender (a2979).
                if (
                    m.source != "messenger"
                    or m.from_address == "self"
                    or (m.source_message_id or "").startswith(("L", "S"))
                ):
                    continue
                batch_nonself.add(
                    f"messenger:{m.source_thread_id}" if m.source_thread_id else derive_message_id(account, m)
                )
        # Read before the lock, which self_identity() takes itself.
        text_self_name = (
            self.self_identity()["name"]
            if any(m.source == "messages" and m.from_address == "self" for m in messages)
            else ""
        )
        with self._tx() as received_at:
            # Cross-thread contamination backstop (a2795 Sev1): a fast chat-switch harvest can stamp one chat's
            # bubbles with another thread's id. A bubble id is messenger:M<thread>_<suffix>; the suffix (a hash of
            # the bubble's data-message-id, thread-INDEPENDENT) gets re-prefixed under the wrong thread, so whole
            # message_ids never collide (the bug that let 194 rows through) -- compare the SUFFIX, which belongs to
            # exactly one thread forever. Refuse the WHOLE batch of any thread whose incoming bubble suffix already
            # belongs to a DIFFERENT stored thread (good and contaminated rows arrive together). One JOIN over a
            # temp table, not a SELECT per message. M bubbles only (L rows have no suffix). Log the ids, never text.
            self._conn.because("ingest")
            refused_threads: set[str] = set()
            collisions: dict[str, list[str]] = {}
            msgr_bubbles: list[tuple[str, str, str]] = []  # (message_id, thread_id, suffix) for incoming M bubbles
            msgr_tids: set[str] = set()  # every Messenger thread id this batch touches
            for m in messages:
                if m.source != "messenger":
                    continue
                mid = derive_message_id(account, m)
                tid = f"messenger:{m.source_thread_id}" if m.source_thread_id else mid
                msgr_tids.add(tid)
                if mid.startswith("messenger:M") and "_" in mid:
                    msgr_bubbles.append((mid, tid, mid.split("_", 1)[1]))
            if msgr_bubbles:
                self._conn.execute(
                    "CREATE TEMP TABLE IF NOT EXISTS _ingest_bubbles (message_id TEXT, tid TEXT, suffix TEXT)"
                )
                self._conn.execute("DELETE FROM _ingest_bubbles")
                self._conn.executemany(
                    "INSERT INTO _ingest_bubbles (message_id, tid, suffix) VALUES (?, ?, ?)", msgr_bubbles
                )
                for row in self._conn.execute(
                    "SELECT i.tid AS tid, i.message_id AS message_id, m.message_id AS stored_id"
                    " FROM _ingest_bubbles i JOIN messages m"
                    " ON substr(m.message_id, instr(m.message_id, '_') + 1) = i.suffix"
                    " AND m.message_id LIKE 'messenger:M%' AND instr(m.message_id, '_') > 0"
                    " WHERE m.thread_id != i.tid"
                ):
                    refused_threads.add(str(row["tid"]))
                    collisions.setdefault(str(row["tid"]), []).append(
                        str(row["message_id"]) + " vs " + str(row["stored_id"])
                    )
                self._conn.execute("DELETE FROM _ingest_bubbles")
            for tid in sorted(refused_threads):
                ids = collisions[tid]
                log.warning(
                    "ingest refused for thread %s: %d bubble suffix(es) already stored under another thread: %s",
                    tid,
                    len(ids),
                    ",".join(sorted(ids)),
                )
            # Two batch-level precomputes over the batch's Messenger threads, each one JOIN over a temp table of
            # thread ids rather than a SELECT per message:
            #   stored_nonself_threads -- threads already holding a non-self participant (a real bubble from
            #     someone OTHER than Scott); with batch_nonself it drives self-chat detection below.
            #   fallback_stored_threads -- threads already holding a pending fallback bubble ("_~"); with the
            #     batch's own fallback bubbles it decides whether twin collapse can do anything at all.
            # A twin collapse can only ever merge a pending/sent pair where one side is a fallback id, so in a
            # steady-state re-harvest (every bubble a real id, no pending twin) collapse is skipped outright.
            stored_nonself_threads: set[str] = set()
            fallback_stored_threads: set[str] = set()
            fallback_threads: set[str] = set()  # threads with a fallback bubble arriving in THIS batch
            for m in messages:
                if m.source == "messenger" and m.from_address == "self" and "_~" in derive_message_id(account, m):
                    fallback_threads.add(
                        f"messenger:{m.source_thread_id}" if m.source_thread_id else derive_message_id(account, m)
                    )
            if msgr_tids:
                tids_sorted = sorted(msgr_tids)
                self._conn.execute("CREATE TEMP TABLE IF NOT EXISTS _ingest_tids (tid TEXT)")
                self._conn.execute("DELETE FROM _ingest_tids")
                self._conn.executemany("INSERT INTO _ingest_tids (tid) VALUES (?)", [(t,) for t in tids_sorted])
                if self_name:
                    for row in self._conn.execute(
                        "SELECT DISTINCT t.tid AS tid FROM _ingest_tids t JOIN messages m ON m.thread_id = t.tid"
                        " WHERE m.from_address != 'self' AND m.message_id NOT LIKE 'messenger:L%'"
                        " AND m.message_id NOT LIKE 'messenger:S%'"
                    ):
                        stored_nonself_threads.add(str(row["tid"]))
                for row in self._conn.execute(
                    "SELECT DISTINCT t.tid AS tid FROM _ingest_tids t JOIN messages m ON m.thread_id = t.tid"
                    " WHERE m.message_id LIKE 'messenger:M%' AND instr(m.message_id, '_~') > 0"
                ):
                    fallback_stored_threads.add(str(row["tid"]))
                self._conn.execute("DELETE FROM _ingest_tids")
            twinnable_threads = fallback_threads | fallback_stored_threads
            pictures_full = any(m.photos and m.source == "messenger" for m in messages) and self._media_full_locked()
            if pictures_full:
                log.warning("messenger pictures not kept: the picture store is full")
            misfiled = self._misfiled_messages_threads_locked(account, messages)
            own_texts = self._own_text_threads_locked(messages, text_self_name) if text_self_name else set()
            began = read_began(observed_at)
            if view != "search":
                self._confirm_marks_locked(began, messages)
            marks = self._intents_locked(began, MARKING)
            marked = {tid for tid, mark in marks.items() if mark.holds}
            put_away_since = self._put_away_since_locked(began, "messages")
            # Messenger's Chats list can keep a group chat's line bold after the chat was read there, so a read holds
            # the line he read for as long as Messenger hasn't shown it read (a2873). Bold after that, he marked the
            # chat unread there (a3009).
            summary_reads = {
                tid
                for tid, mark in marks.items()
                if tid.startswith("messenger:") and mark.action == "read" and not mark.seen
            }
            clicked = self._own_reactions_standing_locked(began)
            seen_reacts: set[int] = set()
            stored = 0
            search_hit_ids: list[str] = []  # message ids to record as platform search hits (when search_query set)
            for message in messages:
                message_id = derive_message_id(account, message)
                thread_id = f"{message.source}:{message.source_thread_id}" if message.source_thread_id else message_id
                if thread_id in refused_threads or thread_id in misfiled:
                    continue  # this thread's batch collides with another thread's bubbles -> drop it whole
                stored += 1
                threads.add(thread_id)
                is_line = message.source in LINE_SOURCES and str(message.source_message_id).startswith("L")
                if is_line and observed_at and view != "search":
                    if began < self._line_read.get(thread_id, ""):
                        continue  # an older look at the list than the one Bento has gone by since
                    self._line_read[thread_id] = began
                if search_query:
                    search_hit_ids.append(message_id)
                projected = _project(message)
                # A re-scrape can arrive thinner than what we already hold (e.g. the
                # extension's "show original" fetch failed this time, so eml and the
                # bodies come back empty). Never let an empty field clobber richer stored
                # content: merge against the existing row and keep the non-empty value.
                # Done in Python so the row and its FTS index stay in step.
                existing = self._conn.execute(
                    "SELECT thread_id, from_name, from_address, to_line, subject, date_raw, snippet,"
                    " body_text, body_html, eml, ts_utc, in_inbox, unread,"
                    " inbox_reason, inbox_changed_at, archived_at, reactions, chip, permalink, avatar_url,"
                    " expected_count, received_at, photos, request, e2ee, reply_to, media, files"
                    " FROM messages WHERE message_id = ?",
                    (message_id,),
                ).fetchone()
                if existing is None:
                    new_count += 1  # a genuinely new message (not a re-scrape update)
                elif str(existing["thread_id"]) != thread_id:
                    # This message is being RE-THREADED (re-homed to a different conversation). The thread it is
                    # leaving must be re-sent on the next delta so a client drops it from that thread's cached
                    # detail; record it and bump its change instant once the batch is written (a2795).
                    departed.add(str(existing["thread_id"]))

                # Per-message identity (sender, recipients, date, canonical ts) is owned by the
                # real source, not the conversation-level list row. _resolve_identity applies the
                # source-wins rule over this scrape vs the stored row.
                from_name, from_address, to_line, date_raw, ts_utc = self._resolve_identity(
                    message, projected, existing
                )
                to_line = self._resolve_slack_handles(message.source, to_line)
                subject = _keep(projected.subject, existing, "subject")
                # Known emoji shortcodes -> Unicode on the text we show, for every source. Demojize
                # is idempotent, so re-applying it to a kept (already-demojized) stored value is safe.
                snippet = demojize_to_unicode(_keep(message.snippet, existing, "snippet"))
                body_text = demojize_to_unicode(_keep(projected.body_text, existing, "body_text"))
                if existing is not None and forgets_shared_post(message.source, body_text, str(existing["body_text"])):
                    subject, snippet, body_text = (str(existing[k]) for k in ("subject", "snippet", "body_text"))
                body_html = _keep(projected.body_html, existing, "body_html")
                # Reactions: canonicalise + demojize what the scrape/source carried. A full bubble harvest
                # (reactions_read) is authoritative -- no reactions means Scott took them off, so clear a stale
                # stored value. A thinner re-scrape that never inspected the reaction area preserves the stored
                # set, like the other fields (batch 11).
                reactions = normalize_reactions(projected.reactions)
                own_clicks = clicked.get(message_id, ()) if existing is not None else ()
                without_his = existing is not None and any(
                    predates_own_reaction(reactions, str(existing["reactions"]), click.emoji, click.off)
                    for click in own_clicks
                )
                says_reactions = bool(reactions) or message.reactions_read
                if says_reactions and not without_his:
                    seen_reacts |= {click.action_id for click in own_clicks}
                # A read without his own click leaves them as they are too: a later one settles it.
                if existing is not None and (without_his or not says_reactions):
                    reactions = str(existing["reactions"])
                elif (
                    reactions
                    and existing is not None
                    and not (message.source in ("slack", "linkedin") and message.reactions_read)
                ):
                    # A scrape reports only aggregate counts, no ownership. Carry Scott's own 'mine' flag across
                    # from the stored set so an overwrite doesn't forget his reaction (a2795 C02 / r5090156736);
                    # an emoji gone from the scrape still clears (the authoritative read wins). Slack and LinkedIn
                    # say whose each one is, so an authoritative read there keeps the scrape's own flag.
                    reactions = preserve_own_reactions(reactions, str(existing["reactions"]))
                # Conversation chip ('#channel'/'DM'/'Group DM'/''): preserve-on-empty like the rest.
                chip = _keep(projected.chip, existing, "chip")
                # Name the conversation on a chat row the collector left without a recipient: a Slack
                # channel by its '#channel' chip (channels are shown by name, never a member list), a
                # received text as 'me' like Gmail. A Slack DM/group DM is left for the API backfill and
                # the one-off migration to name from resolved members. See _derive_chat_to_line.
                to_line = _derive_chat_to_line(message.source, chip, from_address, to_line)
                # Messenger self-chat (batch 13): a message Scott sends to himself is self-addressed -- its
                # recipient reads "me" and, by his product rule, it lands in the inbox. Decide this AT INSERT
                # (so a brand-new row is self-addressed when it is written, which #84's at-insert check needs),
                # by IDENTITY never name alone: his own line, in a thread named like him, with NO other
                # participant in this batch or already stored (a namesake contact would have sent a non-self
                # bubble). Then force the recipient to "me".
                self_addressed = (
                    message.source == "messenger"
                    and from_address == "self"
                    and bool(self_name)
                    and to_line.strip().casefold() == self_name.casefold()
                    and thread_id not in batch_nonself
                    and thread_id not in stored_nonself_threads
                )
                if self_addressed or (from_address == "self" and thread_id in own_texts):
                    to_line = "me"
                # Source permalink ('Open in Slack'): preserve-on-empty, so a reply re-scrape that
                # carries none never blanks a permalink an earlier search match supplied.
                permalink = _keep(projected.permalink, existing, "permalink")
                # Avatar URL: preserve-on-empty, so a re-scrape that didn't resolve the photo (name
                # cache miss, users.info unavailable) never blanks one an earlier pass supplied.
                avatar_url = _keep(projected.avatar_url, existing, "avatar_url")
                # Gmail self-stamp: a new message from a sender already resolved via users.lookupByEmail
                # gets the cached photo at ingest, so it shows a face without waiting for the next lookup.
                if message.source == "gmail" and not avatar_url and from_address:
                    cached_av = self._conn.execute(
                        "SELECT image_url, missing FROM avatar_cache WHERE cache_key = ?",
                        ("email:" + from_address,),
                    ).fetchone()
                    if cached_av is not None and not cached_av["missing"] and cached_av["image_url"]:
                        avatar_url = str(cached_av["image_url"])
                # Keep the LARGEST implied thread size seen: the latest reply references the most, and
                # a thin re-scrape (expected_count 0) must not shrink it below what a real source set.
                expected_count = max(
                    projected.expected_count,
                    int(existing["expected_count"]) if existing is not None else 0,
                )
                # _project always yields a non-empty eml (verbatim source, or one composed
                # from the fields), so _keep can't guard it. Only replace the stored eml
                # when this scrape actually brought a source eml; otherwise keep what we
                # have, so a composed-from-thin-fields eml never buries a real source.
                if message.eml:
                    eml = projected.eml
                elif existing is not None:
                    eml = str(existing["eml"])
                else:
                    eml = projected.eml
                # A message Scott sent only to himself (self-DM / note-to-self / mail to his own
                # address) is an inbox thread on its own identity, the main QE path: Scott messages
                # himself and it must surface. Unlike a view, that identity is reliable per-message, so
                # a BRAND-NEW self row defaults INTO the inbox and set_inbox_truth never sweeps it back
                # out. A re-scrape keeps the stored membership, so a self thread Scott archived stays
                # archived until a genuinely new self message re-surfaces it (a2813).
                self_msg = is_self_addressed(message.source, from_address, account, to_line)
                row_kind = (message.source_message_id or "")[:1] if message.source in ("messages", "messenger") else ""
                # A list line's rough time can read as either side of the chat's archive, so the line is dated by what
                # it says: one that still says what was archived is no news to anything below, and a new one is.
                archive = ""
                if row_kind == "L" and message.source == "messages" and existing is not None:
                    ts_utc = _steady_line_time(message, (from_address, snippet, ts_utc), existing)
                if row_kind == "L" and (
                    existing is None or (str(existing["archived_at"]) and not int(existing["in_inbox"]))
                ):
                    ts_utc, archive = self._date_list_line_locked(
                        message, thread_id, (from_address, snippet, ts_utc), afresh=existing is None
                    )
                # In Google Messages and Messenger only the list row ("L…") says a note-to-self is new: it is rewritten
                # when a new line is said. A bubble ("M…") is that line's stored copy or collected history,
                # so it never surfaces the thread, or old notes would flood the inbox (a2819). Nor does a search hit
                # ("S…"), an old message by nature (a2979). The list's rough time can't tell a note repeated word for
                # word from the same one, so that surfaces once.
                surfaces = (
                    self_msg
                    and not archive
                    and thread_id not in put_away_since
                    and (
                        row_kind not in ("M", "S")
                        if existing is None
                        else (row_kind == "L" and snippet != str(existing["snippet"]))
                        or (message.source == "slack" and self._late_self_note_locked(message_id, existing, ts_utc))
                    )
                )
                # Inbox membership is otherwise NEVER inferred from a scrape's view. Gmail updates the
                # URL hash before the rendered list catches up, so a system-folder / All-Mail / label
                # page scraped while the hash still read #inbox wrongly claimed the inbox (this put
                # ~45 personal, then 192, then 198 Red Hat rows back into the inbox). So upsert will
                # not set in_inbox=1 from any scrape: it keeps an EXISTING row's membership untouched
                # and defaults a BRAND-NEW non-self row OUT of the inbox (0). message.in_inbox is
                # ignored. Membership (1s and 0s) is otherwise owned solely by the #search/in:inbox
                # truth sweep via set_inbox_truth(), which pages the complete inbox and sets it at once.
                in_inbox = 1 if surfaces else int(existing["in_inbox"]) if existing is not None else 0
                # A self-addressed Messenger line goes INTO the inbox (Scott's rule) -- the one exception to
                # "a scrape never sets in_inbox" for an EXISTING row: when it first becomes self-addressed (its
                # recipient transitions to "me" on a later scrape), surface it ONCE; after that the truth sweep
                # and his own archive govern, so re-ingest can't drag an archived self-chat back (batch 13). A
                # brand-new row is ``surfaces``'s to decide, and a bubble never surfaces the chat (a2813).
                became_self_addressed = (
                    self_addressed and row_kind == "L" and existing is not None and str(existing["to_line"]) != "me"
                )
                if became_self_addressed:
                    in_inbox = 1
                # A Sponsored LinkedIn row (InMail) follows LinkedIn's own placement like any other
                # conversation and keeps its 'Sponsored' chip; it is NOT forced out of the inbox (a2883,
                # which undoes a2820's ad force-out -- LinkedIn itself shows a Sponsored InMail in Focused).
                # Stamp the reason/time only when membership actually changes (or on a new row);
                # otherwise keep what's there, so an unrelated re-scrape doesn't reset the audit.
                prev_inbox = int(existing["in_inbox"]) if existing is not None else None
                if prev_inbox is None or prev_inbox != in_inbox:
                    if surfaces:
                        inbox_reason = "self-note"  # a2813: a new self message
                    elif became_self_addressed:
                        inbox_reason = "self-addressed"  # batch 13: an existing row that just became self-addressed
                    else:
                        inbox_reason = reason
                    inbox_changed_at = received_at
                else:
                    inbox_reason = str(existing["inbox_reason"])
                    inbox_changed_at = str(existing["inbox_changed_at"])
                # A self message re-surfaces unread like a received one: a brand-new self row ingests
                # unread (the source shows Scott's own send as read), and a re-scrape keeps the stored
                # read state so reading it in Bento sticks rather than being reset to the source's.
                if existing is None and from_address == "self" and row_kind != "S":
                    spoke.add(thread_id)
                settled = self._unread_without_the_read_locked(message, existing, view, marks.get(thread_id), thread_id)
                # A self note only now recognised (its stored row was read, out of the inbox) surfaces unread like a
                # received one (a2813/a2909), even when this read carries no unread flag of its own -- so the stored
                # read flag must not hold it read (a3038). The self-note branch below owns that case.
                if settled is not None and not (self_msg and surfaces):
                    unread = settled
                elif self_msg:
                    unread = 1 if surfaces else int(existing["unread"]) if existing is not None else 0
                elif existing is not None and (
                    # A mark he made in Bento holds on the messages Bento has (see ``intents``). A list ("L") row
                    # stands for the latest line, so only while it is still that line.
                    (
                        thread_id in marked
                        and (
                            not (message.source_message_id or "").startswith("L")
                            or self._summary_row_stands_for_read_line(message, ts_utc, snippet, existing)
                        )
                    )
                    # Until a genuinely newer line arrives or Scott marks the chat unread, here or there.
                    or (
                        message.unread
                        and thread_id in summary_reads
                        and self._summary_row_stands_for_read_line(message, ts_utc, snippet, existing)
                    )
                ):
                    unread = int(existing["unread"])
                else:
                    unread = self._unread_locked(message, existing, thread_id, from_address, snippet)
                # Messages, Messenger and LinkedIn have no machine ts, so the archive guard falls back to
                # received_at; keep an existing chat row's received_at STABLE so a no-op re-scrape can't
                # churn it past an archive stamp and resurrect an archived conversation (a2760).
                row_received_at = received_at
                if existing is not None and message.source in ("messages", "messenger", "linkedin"):
                    row_received_at = str(existing["received_at"]) or received_at
                elif archive:
                    row_received_at = archive  # the line's time when the site shows none (a2925)
                # Photos (Messages step 3): write each image's bytes to the media table and keep
                # {id,mime} refs on the row. Preserve-on-empty like every other field -- a re-scrape
                # that carried no photos (a list row, or the capture failed this time) keeps the refs
                # an earlier open-conversation scrape stored. The bytes are never logged.
                photos_json = self._store_photos_locked(() if pictures_full else message.photos)
                if message.avatar and message.source == "messenger" and message.source_thread_id:
                    self._store_face_locked(thread_id, "" if is_line else message.from_name, message.avatar)
                if not photos_json and existing is not None:
                    photos_json = str(existing["photos"] or "")
                # The request flag is sticky: a later scrape that doesn't know it (the open thread, the
                # body backfill) sends '' and must not wipe the folder classification set by the
                # requests-grid scrape.
                request = message.request or (str(existing["request"] or "") if existing is not None else "")
                # e2ee is sticky and latches on: once any scrape of a conversation saw an /e2ee/t/ link,
                # the thread stays e2ee even on a later scrape (a body backfill, an action report) that
                # didn't carry the flag -- the encryption of a chat does not come and go per message.
                e2ee = 1 if (message.e2ee or (existing is not None and int(existing["e2ee"]))) else 0
                # reply_to is sticky like request: a body backfill that doesn't carry it must not wipe the
                # quoted-reply reference the open-thread harvest captured.
                reply_to = message.reply_to or (str(existing["reply_to"] or "") if existing is not None else "")
                media = json.dumps(message.media, ensure_ascii=False) if message.media else ""
                # A bubble read before its card drew names the kind alone; that never replaces a stored link.
                if existing is not None and not any(item["url"] or item["title"] for item in message.media):
                    media = str(existing["media"] or "") or media
                # Files are kept the same way: the page's own scrape and a search may not name them.
                files = json.dumps(message.files, ensure_ascii=False) if message.files else ""
                if existing is not None and files != str(existing["files"]):
                    if files:
                        filed.add(thread_id)
                    files = files or str(existing["files"])
                # An incoming line whose words weren't read stands for the one stored.
                if message.source == "messages" and row_kind == "L" and (from_address == "self" or message.snippet):
                    self._keep_replaced_text_locked(thread_id, (from_address, snippet, ts_utc, date_raw), received_at)
                self._conn.execute(
                    """
                    INSERT INTO messages (
                        message_id, thread_id, source, account, from_name, from_address,
                        to_line, subject, date_raw, snippet, body_text, body_html,
                        eml, received_at, ts_utc, in_inbox, inbox_reason, inbox_changed_at, unread,
                        reactions, chip, permalink, avatar_url, expected_count, photos, request, e2ee, reply_to,
                        media, sms, files
                    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(message_id) DO UPDATE SET
                        thread_id=excluded.thread_id, source=excluded.source,
                        account=excluded.account,
                        from_name=excluded.from_name, from_address=excluded.from_address,
                        to_line=excluded.to_line, subject=excluded.subject,
                        date_raw=excluded.date_raw, snippet=excluded.snippet,
                        body_text=excluded.body_text, body_html=excluded.body_html,
                        eml=excluded.eml, received_at=excluded.received_at,
                        ts_utc=excluded.ts_utc, in_inbox=excluded.in_inbox,
                        inbox_reason=excluded.inbox_reason,
                        inbox_changed_at=excluded.inbox_changed_at,
                        unread=excluded.unread,
                        reactions=excluded.reactions,
                        chip=excluded.chip,
                        permalink=excluded.permalink,
                        avatar_url=excluded.avatar_url,
                        expected_count=MAX(expected_count, excluded.expected_count),
                        photos=excluded.photos,
                        request=excluded.request,
                        e2ee=excluded.e2ee,
                        reply_to=excluded.reply_to,
                        media=excluded.media,
                        sms=excluded.sms,
                        files=excluded.files
                    """,
                    (
                        message_id,
                        thread_id,
                        message.source,
                        account,
                        from_name,
                        from_address,
                        to_line,
                        subject,
                        date_raw,
                        snippet,
                        body_text,
                        body_html,
                        eml,
                        row_received_at,
                        ts_utc,
                        in_inbox,
                        inbox_reason,
                        inbox_changed_at,
                        1 if became_self_addressed else unread,
                        reactions,
                        chip,
                        permalink,
                        avatar_url,
                        expected_count,
                        photos_json,
                        request,
                        e2ee,
                        reply_to,
                        media,
                        int(message.sms),
                        files,
                    ),
                )
                # Most of a scrape is messages Bento already holds unchanged: their index row stands.
                indexed_text = (subject, from_name, from_address, to_line, body_text, snippet)
                if self._fts and (
                    existing is None
                    or indexed_text != tuple(str(existing[name]) for name in _FTS_COLUMNS[1:])
                    or not is_indexed(self._conn, message_id)
                ):
                    index_message(self._conn, message_id)
                # One list-preview row per conversation. A scraper id-scheme change (a different hash for
                # the same conversation) would otherwise leave the old L row beside the new one, and a
                # stale L row with an empty ts_utc then drags the whole thread to the ingest time. On
                # ingesting a list-preview row, drop any OTHER list-preview row for the same thread so the
                # newest supersedes it, whatever formula minted the old id. Bubbles (M) keep their own ids.
                if message.source in ("messages", "messenger", "linkedin") and (
                    message.source_message_id or ""
                ).startswith("L"):
                    stale_ids = [
                        str(r["message_id"])
                        for r in self._conn.execute(
                            "SELECT message_id FROM messages WHERE thread_id = ?"
                            " AND message_id LIKE ? AND message_id != ?",
                            (thread_id, f"{message.source}:L%", message_id),
                        ).fetchall()
                    ]
                    if existing is None:
                        self._carry_over_list_line_locked(message_id, thread_id, stale_ids)
                        if archive or SOURCES[message.source].placement.per_thread_places:
                            self._keep_archived_locked(message_id, thread_id)
                    for stale_id in stale_ids:
                        self._delete_message_rows_locked(stale_id)
                self._collapse_derived_duplicates(message, account, from_address, subject)
                self._drop_superseded_bubble_locked(message, message_id, thread_id)
                self._drop_linkedin_thin_copy_locked(message_id)
                # Only when this thread actually carries a fallback bubble (this batch or already stored) can a
                # pending/sent twin exist to collapse; skip the candidate lookup for every other bubble.
                if thread_id in twinnable_threads:
                    self._collapse_messenger_bubble_twins(
                        thread_id, (message_id, from_name, from_address, body_text, ts_utc, row_received_at)
                    )
            # Summaries are PER MESSAGE now: a new message in a thread carries no summary of its own
            # (the worker picks it up), and its siblings' summaries still describe their own bodies,
            # so there is nothing to clear thread-wide here.
            # a2795 rules 1 & 2: reconcile each touched Messenger thread's read state ONCE, after the whole
            # batch, so the order bubbles arrive in never matters (a self reply and the incoming it answers
            # land together). A thread's unread rolls up as MAX over its messages, so an older incoming bubble
            # keeps it lit even after Scott replies (rule 1) or reads it in Messenger (rule 2); this clears it.
            self._confirm_ids_locked(began, seen_reacts)
            marked_unread = {tid for tid in marked if marks[tid].action == "unread"}  # Messenger doesn't show it yet
            for touched in threads - marked_unread if view != "search" else ():
                if touched.startswith("messenger:"):
                    self._clear_messenger_thread_read_locked(touched, touched in spoke)
            filed |= {tid for tid in threads if self._drop_collected_texts_locked(tid)}
            # Re-send each thread a message was re-homed OUT of (excluding any it merely moved WITHIN -- those
            # are in `threads` and already re-sent with a fresh row), so a client drops the departed row from
            # that thread's cached detail rather than keeping the contaminated copy; a thread emptied by the move
            # is tombstoned instead (a2795).
            for changed in (departed - threads) | filed:
                self._mark_thread_departed_locked(changed, account)
            # A thread that just received a message is alive again: drop any tombstone so the feed stops
            # reporting it gone (a re-homed message resurrecting its target, or a re-ingest after a repair).
            self._conn.executemany("DELETE FROM thread_tombstones WHERE thread_id = ?", [(t,) for t in threads])
            # Slack has just said this C… or G… id is a group DM: any of its messages filed as a channel's come home.
            if any(tid.startswith(("slack:C", "slack:G")) for tid in threads):
                self._fold_split_slack_groups_locked()
            self._wake_snoozes_locked(threads)
            # A note to himself is in the inbox from here on, before any inbox read (see ``surfaces``).
            self._cancel_overtaken_archives_locked(self._chats_back_before_archive_locked(), received_at)
            self._untrash_returned_chats_locked()
            if search_query and search_hit_ids:
                self._record_search_hits_locked(search_query, search_hit_ids)
            self._fold_search_hits_locked(threads)
        return stored, threads, new_count

    def _fold_search_hits_locked(self, threads: set[str]) -> None:
        """Drop each Messenger search hit ("S…") of these threads that Bento also holds as the message itself ("M…"), in
        favour of that message. A hit carries the words around the match as the results drew them, cut at either end,
        and no id of the message's own, so the words and whether Scott said them are what tells (a2979). The caller
        holds the lock and will commit."""
        for hit in self._conn.execute(
            "SELECT message_id, thread_id, from_address, body_text FROM messages"
            " WHERE message_id >= 'messenger:S' AND message_id < 'messenger:T'"
            " AND thread_id IN (SELECT value FROM json_each(?))",
            (json.dumps(sorted(t for t in threads if t.startswith("messenger:"))),),
        ).fetchall():
            drawn = " ".join(str(hit["body_text"]).split())
            words = drawn.strip("….")
            cut = drawn.startswith(("…", "..."))  # or a short hit would pass for any message with its words in it
            for real in self._conn.execute(
                "SELECT message_id, body_text FROM messages WHERE thread_id = ? AND message_id LIKE 'messenger:M%'"
                " AND (from_address = 'self') = (? = 'self') ORDER BY ts_utc",
                (hit["thread_id"], hit["from_address"]),
            ).fetchall():
                held = " ".join(str(real["body_text"]).split())
                if words in held if cut else held.startswith(words):
                    self._conn.execute(
                        "INSERT OR REPLACE INTO search_hits (query, message_id, found_at)"
                        " SELECT query, ?, found_at FROM search_hits WHERE message_id = ?",
                        (real["message_id"], hit["message_id"]),
                    )
                    self._conn.execute("DELETE FROM search_hits WHERE message_id = ?", (hit["message_id"],))
                    self._delete_message_rows_locked(str(hit["message_id"]))
                    break

    def _record_search_hits_locked(self, query: str, message_ids: list[str]) -> None:
        """Record each message a platform's own search returned for ``query`` as a hit for that phrase,
        so ``search_threads`` lists it regardless of what Bento locally holds of its body. Accumulates
        (a chunked search posts several batches under the one phrase) and refreshes ``found_at`` on a
        re-run, then evicts all but the most recent ``_MAX_SEARCH_HIT_QUERIES`` phrases. The phrase is
        Scott's own search text, never logged. Caller holds the lock."""
        phrase = query.strip()
        if not phrase:
            return
        now = datetime.now(UTC).isoformat()
        self._conn.executemany(
            "INSERT OR REPLACE INTO search_hits (query, message_id, found_at) VALUES (?, ?, ?)",
            [(phrase, mid, now) for mid in message_ids],
        )
        self._conn.execute(
            "DELETE FROM search_hits WHERE query NOT IN ("
            " SELECT query FROM search_hits GROUP BY query ORDER BY MAX(found_at) DESC LIMIT ?)",
            (_MAX_SEARCH_HIT_QUERIES,),
        )

    def _keep_replaced_text_locked(self, thread_id: str, newer: tuple[str, str, str, str], now: str) -> None:
        """Keep the incoming text a Google Messages list line stands for, now that the line ``newer`` (its sender,
        words, time and the list's label for that time) is about to take its place. The list shows only a chat's latest
        line, so a text not collected from the open chat yet has no other copy, and Scott's reply (a2946) or the next
        incoming text (a2950) lost it. It is stored like a bubble: out of the inbox and read, as the list line holds
        the chat's place there and its unread mark. A reaction is no text. The caller holds the lock."""
        from_address, _, newer_at, _ = newer
        cid = thread_id.removeprefix("messages:")
        for line in self._conn.execute(
            "SELECT message_id, snippet, date_raw, ts_utc FROM messages WHERE message_id >= ? AND message_id < ?"
            " AND +thread_id = ? AND from_address <> 'self' AND snippet <> ''",
            (f"messages:L{cid}_", f"messages:L{cid}`", thread_id),
        ).fetchall():
            if _REACTION_LINE_RE.search(str(line["snippet"])) or self._line_collected_locked(line):
                continue
            if from_address != "self" and not _follows_line(newer, line):
                continue
            # Its time was rounded, perhaps to that of the newer line or later.
            before_newer = datetime.fromisoformat(newer_at or now) - timedelta(milliseconds=1)
            said_at = min(str(line["ts_utc"]) or now, before_newer.isoformat())
            mark = hashlib.sha256(f"{said_at}\x1f{line['snippet']}".encode()).hexdigest()[:12]
            kept_id = f"messages:M{cid}_~line_{mark}"
            self._conn.execute(
                "INSERT OR IGNORE INTO messages (message_id, received_at, ts_utc, in_inbox, unread, inbox_reason,"
                " inbox_changed_at, thread_id, source, account, from_name, from_address, to_line, subject, date_raw,"
                " snippet, body_text, body_html, eml, chip, permalink, avatar_url, archived_at, sms)"
                " SELECT ?1, ?2, ?3, 0, 0, 'list-line', ?2, thread_id, source, account, from_name, from_address,"
                " to_line, subject, date_raw, snippet, body_text, body_html, eml, chip, permalink, avatar_url,"
                " archived_at, sms FROM messages WHERE message_id = ?4",
                (kept_id, now, said_at, str(line["message_id"])),
            )
            if self._fts:
                index_message(self._conn, kept_id)

    def _drop_collected_texts_locked(self, thread_id: str) -> bool:
        """Take out each text kept by ``_keep_replaced_text_locked`` that the thread now also holds as the real message.
        Returns whether any went. The caller holds the lock."""
        if not thread_id.startswith("messages:"):
            return False
        prefix = f"messages:M{thread_id.removeprefix('messages:')}_~line"
        collected = [
            str(kept["message_id"])
            for kept in self._conn.execute(
                "SELECT message_id, date_raw FROM messages WHERE message_id >= ? AND message_id < ?",
                (f"{prefix}_", f"{prefix}`"),
            ).fetchall()
            if self._line_collected_locked(kept)
        ]
        for message_id in collected:
            self._delete_message_rows_locked(message_id)
        return bool(collected)

    def _line_collected_locked(self, line: sqlite3.Row) -> bool:
        """Whether the text of a list line, or one kept from it, is stored as a real message too. The caller holds the
        lock."""
        window = max(3600, _list_time_error(str(line["date_raw"]))) / 86400
        return (
            self._conn.execute(_LINE_COLLECTED, {"line": line["message_id"], "window": window}).fetchone() is not None
        )

    def _carry_over_list_line_locked(self, message_id: str, thread_id: str, replaced: list[str]) -> None:
        """Give a list line stored under a new id what was put on the chat's old line, about to be deleted: its labels,
        Trash included, or a deleted chat Bento has no messages of turned up in Archived (a2928). An action that can
        still be undone or refused is then about the new line too. The caller holds the lock."""
        self._conn.execute(
            "INSERT OR IGNORE INTO message_labels (message_id, label_id)"
            " SELECT ?, label_id FROM message_labels WHERE message_id IN (SELECT value FROM json_each(?))",
            (message_id, json.dumps(replaced)),
        )
        self._conn.executemany(
            "UPDATE actions SET undo = replace(undo, ?1, ?2), prior = replace(prior, ?1, ?2)"
            " WHERE thread_id = ?3 AND state IN ('queued', 'sent', 'local')",
            [(json.dumps(old), json.dumps(message_id), thread_id) for old in replaced],
        )

    def _keep_archived_locked(self, message_id: str, thread_id: str) -> None:
        """Keep an archived conversation archived when its list line is stored under a new id, which happens each time
        its words or its time are read differently: without the archive's stamp the line counted as new, and the whole
        chat came back seconds after the archive (a2914). Only a line no newer than the archive takes the stamp, so a
        new message still brings the chat back. A Messages or Messenger line's time is too coarse for that alone, so
        the caller has ``_date_list_line_locked`` date the line first (a2925). The caller holds the lock."""
        self._conn.execute(
            "UPDATE messages SET (archived_at, inbox_reason, inbox_changed_at) ="
            " (SELECT archived_at, inbox_reason, inbox_changed_at FROM messages"
            "  WHERE thread_id = ?1 AND message_id <> ?2 ORDER BY archived_at DESC LIMIT 1)"
            " WHERE message_id = ?2 AND in_inbox = 0 AND COALESCE(NULLIF(ts_utc, ''), received_at) <="
            " (SELECT MAX(archived_at) FROM messages WHERE thread_id = ?1 AND message_id <> ?2)",
            (thread_id, message_id),
        )

    def _date_list_line_locked(
        self, message: IngestMessage, thread_id: str, line: tuple[str, str, str], *, afresh: bool
    ) -> tuple[str, str]:
        """The time to store for a Google Messages or Messenger list line, and when its chat was archived if the line
        says nothing newer than that, else ''. These lists date a line only roughly, so a message from before the
        archive can read as later than it (a2925), and a new one first read late as earlier (a2928). The line is old
        when the same side had said the same words by then, at a time this line's may stand for, and is dated no later
        than the archive. Other words, or the same ones said again later, are a new message, save in a line stored
        under a new id whose time is before the archive even at its most wrong: the page was only read differently. A
        new message from someone else whose rough time may stand for one after the archive is dated just past it; his
        own line keeps its time, as he has no news in it. A chat in the inbox has no archive to keep. ``message`` is
        the line as read, ``line`` its sender, words and time as they would be stored, ``afresh`` whether its id is
        new. The caller holds the lock."""
        from_address, snippet, ts_utc = line
        row = self._conn.execute(
            "SELECT MAX(archived_at) AS at FROM messages WHERE thread_id = ? HAVING MAX(in_inbox) = 0", (thread_id,)
        ).fetchone()
        archive = str(row["at"]) if row is not None else ""
        archived, said = _ts_seconds(archive), _ts_seconds(ts_utc)
        if archived is None:
            return ts_utc, ""
        earliest = ""
        error = _list_time_error(message.date)
        if said is not None:
            if afresh and said + error <= archived:
                return min(ts_utc, archive), archive
            # Twice: the stored line's time was as rough as this one's.
            earliest = datetime.fromtimestamp(said - 2 * error, UTC).isoformat()
        known = self._conn.execute(
            "SELECT 1 FROM messages WHERE thread_id = ? AND archived_at <> '' AND snippet = ?"
            " AND (from_address = 'self') = ? AND COALESCE(NULLIF(ts_utc, ''), received_at) BETWEEN ? AND archived_at",
            (thread_id, snippet, from_address == "self", earliest),
        ).fetchone()
        if known is not None:
            return min(ts_utc, archive), archive
        # By the time of this read alone: ``ts_utc`` can be a finer one kept from an earlier line.
        read = _ts_seconds(_ts_utc(message, self._display_tz))
        if read is not None and read <= archived < read + error and from_address != "self":
            just_past = datetime.fromisoformat(archive) + timedelta(microseconds=1)
            return max(ts_utc, just_past.isoformat()), ""
        return ts_utc, ""

    def _late_self_note_locked(self, message_id: str, existing: sqlite3.Row, ts_utc: str) -> bool:
        """Whether a stored Slack message, only now known to be Scott's note to himself, is still news. Slack's page
        can hand a line over before it knows who wrote it or to whom, so it is stored like any sent line: read, and
        out of the inbox. The read that names him must surface it as a new one (a2909), but only the conversation's
        newest line, and not one he has read, archived or deleted since. The caller holds the lock."""
        if int(existing["in_inbox"]) or is_self_addressed(
            "slack", str(existing["from_address"]), "", str(existing["to_line"])
        ):
            return False
        thread_id = str(existing["thread_id"])
        settled = self._conn.execute(
            "SELECT 1 FROM messages WHERE thread_id = ?1 AND message_id <> ?2 AND ts_utc > ?3"
            " UNION ALL SELECT 1 FROM messages WHERE thread_id = ?1 AND archived_at >= ?3"
            " UNION ALL SELECT 1 FROM actions WHERE thread_id = ?1 AND created_at >= ?3 AND state <> 'undone'"
            " AND action IN ('read', 'archive', 'trash') LIMIT 1",
            (thread_id, message_id, ts_utc),
        ).fetchone()
        return bool(ts_utc) and settled is None

    def _confirm_marks_locked(self, began: str, messages: Sequence[IngestMessage]) -> None:
        """Settle Scott's read marks that this batch, read from ``began`` on, shows at the site. A chat says it on its
        list line alone, Gmail on any message it lists, and Slack only in its sidebar (``set_slack_unread``). The
        caller holds the lock."""
        shown: dict[str, bool] = {}
        for message in messages:
            says = message.source == "gmail" or (
                message.source in LINE_SOURCES and str(message.source_message_id).startswith("L")
            )
            if says and message.unread is not None and message.source_thread_id:
                thread_id = f"{message.source}:{message.source_thread_id}"
                shown[thread_id] = shown.get(thread_id, False) or message.unread
        for action, lit in (("unread", True), ("read", False)):
            self._confirm_locked(began, (action,), {tid for tid, unread in shown.items() if unread is lit})

    def _summary_row_stands_for_read_line(
        self, message: IngestMessage, ts_utc: str, snippet: str, existing: sqlite3.Row
    ) -> bool:
        """True when a list ("L") summary scrape still stands for the exact line a Bento read was made on, so that
        read keeps the row read rather than the scrape re-lighting it. Only an "L" row is a summary; a real message
        is its own line. The preview must be unchanged AND the line no newer than the stored one: a genuinely newer
        line -- a changed preview, or a later timestamp even when the text repeats (a short reply or the same emoji
        sent again) -- re-lights the thread (a2873 / gatehouse r5111657554). When neither side carries a comparable
        time, the unchanged preview alone holds it. The caller holds the lock."""
        if not (message.source_message_id or "").startswith("L") or snippet != str(existing["snippet"]):
            return False
        new, stored = _ts_seconds(ts_utc), _ts_seconds(str(existing["ts_utc"]))
        return new is None or stored is None or new <= stored

    def _own_reactions_standing_locked(self, began: str) -> dict[str, list[_OwnClick]]:
        """Scott's own reactions that a read begun at ``began`` may be too old to show, by message id. The caller
        holds the lock."""
        self._let_go_of_old_intents_locked(("react",))
        clicks: dict[str, list[_OwnClick]] = {}
        for row in self._conn.execute(_ACTIONS_STANDING, (json.dumps(["react"]), began)):
            action_id = int(row["id"])
            undo = json.loads(row["undo"] or "{}")
            react = undo.get("react") or {}
            for message_id in undo.get("reactions_restore") or {}:
                clicked = clicks.setdefault(message_id, [])
                clicked.append(_OwnClick(action_id, str(react.get("emoji")), bool(react.get("remove"))))
                clicked += [_OwnClick(action_id, str(emoji), True) for emoji in react.get("replaces") or []]
        return clicks

    def _unread_without_the_read_locked(
        self, message: IngestMessage, existing: sqlite3.Row | None, view: str, mark: Intent | None, thread_id: str
    ) -> int | None:
        """The unread flag to store when what this read says of it doesn't count, else None. Search results say nothing
        of a stored message, nor does a read that left it out. And where he marked the chat unread and that holds, its
        list line says nothing either, a newer line included: only a read mark is overtaken by news. The caller holds
        the lock."""
        if existing is not None and (view == "search" or message.unread is None):
            return int(existing["unread"])
        is_line = message.source in LINE_SOURCES and str(message.source_message_id).startswith("L")
        if not is_line or mark is None or not mark.holds or mark.action != "unread":
            return None
        if existing is not None:
            return int(existing["unread"])
        # A line under a new id takes the chat's own mark.
        chat = self._conn.execute("SELECT MAX(unread) AS unread FROM messages WHERE thread_id = ?", (thread_id,))
        return int(chat.fetchone()["unread"] or 0)

    def _unread_locked(
        self,
        message: IngestMessage,
        existing: sqlite3.Row | None,
        thread_id: str,
        from_address: str,
        snippet: str,
    ) -> int:
        """The unread flag to store for a message that isn't a note to himself. ``from_address`` and ``snippet`` are
        as they will be stored. Caller holds the lock."""
        if message.source == "slack" and not message.unread and existing is not None:
            return int(existing["unread"])  # no read of the messages says so: only the sidebar does (set_slack_unread)
        if message.source in ("messages", "linkedin") and str(message.source_message_id).startswith("L"):
            # Their list row carries the site's own unread flag for the whole chat, which holds even when
            # the last line is Scott's: he can mark any chat unread.
            if message.unread is False:
                self._conn.execute("UPDATE messages SET unread = 0 WHERE thread_id = ? AND unread = 1", (thread_id,))
            return int(bool(message.unread))
        if from_address == "self" and not (message.source == "messenger" and message.unread):
            # A message Scott AUTHORED (his own send to someone else -- e.g. a Messenger reply, whose
            # list row reads "You: …") is never unread: you have no unread messages from yourself. This
            # is rule 1 (a2795). A self-ADDRESSED note-to-self never comes here: it keeps a2813's unread behaviour.
            return 0
        if message.source == "messenger" and message.from_address == "self" and existing is not None:
            # Messenger labels his own last line unread when he marked the chat unread. Just after a send
            # it can draw the row bold too, so a line that is new to this row doesn't count (rule 1).
            return int(snippet == str(existing["snippet"]))
        return 1 if message.unread else 0

    def _clear_messenger_thread_read_locked(self, thread_id: str, spoke: bool) -> None:
        """Clear a Messenger thread's unread when Messenger shows the conversation read (a2795 rules 1 & 2).

        The thread's unread is MAX(unread) over its messages, so an older incoming bubble keeps the whole
        thread lit even after Scott replies or reads it in Messenger. Two authorities say "read": the
        list row (L, one per conversation, always the latest list state) reads unread 0 -- Scott read it,
        or just sent into it so its preview is "You: …" (rule 2); OR the newest real bubble is Scott's own
        line, stored for the first time in this batch (``spoke``, rule 1). An older line of his says nothing: he
        may have marked the chat unread since, or been answered. Either clears every message in the thread.

        No-op when the thread carries no lit unread, or when it is a
        note-to-self -- a self line addressed to "me" -- which a2813 keeps unread so each new self note
        re-surfaces. Caller holds the lock."""
        lit = self._conn.execute(
            "SELECT 1 FROM messages WHERE thread_id = ? AND source = 'messenger' AND unread = 1 LIMIT 1",
            (thread_id,),
        ).fetchone()
        if lit is None:
            return
        # A note-to-self (self line addressed to "me") stays unread per a2813 -- never reconciled read here.
        # An ordinary self reply to a contact carries that contact on its to-line, not "me", so it is spared.
        self_note = self._conn.execute(
            "SELECT 1 FROM messages WHERE thread_id = ? AND source = 'messenger'"
            " AND from_address = 'self' AND lower(trim(to_line)) = 'me' LIMIT 1",
            (thread_id,),
        ).fetchone()
        if self_note is not None:
            return
        list_row = self._conn.execute(
            "SELECT unread FROM messages WHERE thread_id = ? AND message_id LIKE 'messenger:L%'"
            " ORDER BY ts_utc DESC, received_at DESC LIMIT 1",
            (thread_id,),
        ).fetchone()
        list_read = list_row is not None and int(list_row["unread"]) == 0
        newest = self._conn.execute(
            "SELECT from_address FROM messages WHERE thread_id = ? AND source = 'messenger'"
            " AND message_id NOT LIKE 'messenger:L%' ORDER BY ts_utc DESC, received_at DESC LIMIT 1",
            (thread_id,),
        ).fetchone()
        self_newest = spoke and newest is not None and newest["from_address"] == "self"
        if list_read or self_newest:
            self._conn.execute(
                "UPDATE messages SET unread = 0 WHERE thread_id = ? AND source = 'messenger' AND unread = 1",
                (thread_id,),
            )

    # --- Body backfill ---------------------------------------------------------------
    #
    # Most older Gmail rows were ingested before the "show original" fetch was reliable, so they
    # hold a composed-from-the-snippet eml (body_text == '') rather than real RFC 822 source. That
    # starves summaries and body search, and makes opening one wait on a live fetch. The extension
    # backfills them a few at a time from Gmail's om endpoint and posts the source back here; these
    # two methods are the worklist and the in-place store. A row drops off the worklist the instant
    # its body lands, so the backfill is naturally resumable.

    def messages_needing_body(self, account: str = "", limit: int = 20, days: int = 0) -> list[dict[str, str]]:
        """Gmail messages with no stored body, as ``{message_id, thread_hex}``. ``thread_hex`` is the
        legacy hex the extension feeds Gmail's ``view=om&th=`` URL. Scoped to one account when given,
        and to the last ``days`` when > 0.

        Ordered untried-first, then by how long ago it was last handed out, then newest. Handing a
        batch out STAMPS it (backfill_tried_at = now), so a message the om fetch can't satisfy rotates
        to the back instead of blocking the window head-of-line -- without that, un-fetchable newest
        messages were re-requested every cycle and starved the fetchable ones below them.

        "No body" means no text AND no html: an HTML-only message that yielded no extractable text
        still has its real source stored, so it is done and must not churn in the worklist forever. So
        is one that holds only files (``files_only``)."""
        where = [_NEEDS_BODY]
        params: list[object] = [_BODY_COLLISION_LIMIT, _BODY_MISS_LIMIT]
        if account:
            where.append("account = ?")
            params.append(account)
        if days > 0:
            cutoff = (datetime.now(UTC) - timedelta(days=days)).isoformat()
            where.append("COALESCE(NULLIF(ts_utc, ''), received_at) >= ?")
            params.append(cutoff)
        capped = max(1, min(int(limit), 200))
        with self._tx() as now:
            rows = self._conn.execute(
                "SELECT message_id, thread_id, account FROM messages WHERE "  # noqa: S608 — WHERE built from constant fragments; all values are ? params
                + " AND ".join(where)
                + " ORDER BY backfill_tried_at ASC,"
                " COALESCE(NULLIF(ts_utc, ''), received_at) DESC, rowid DESC LIMIT ?",
                (*params, capped),
            ).fetchall()
            if rows:
                self._conn.executemany(
                    "UPDATE messages SET backfill_tried_at = ? WHERE message_id = ?",
                    [(now, str(r["message_id"])) for r in rows],
                )
        return [_body_to_fetch(row) for row in rows]

    def thread_needing_body(self, thread_id: str, limit: int = 20) -> list[dict[str, str]]:
        """One conversation's messages with no stored body, newest first, as ``messages_needing_body`` hands them
        out: what to fetch at once when Scott opens it (a2978). Only a read, and nothing is stamped as handed out, so a
        fetch that fails doesn't send the message to the back of the backfill's line."""
        with self._lock:
            rows = self._conn.execute(
                _THREAD_BODILESS_SQL, (thread_id, _BODY_COLLISION_LIMIT, _BODY_MISS_LIMIT, limit)
            ).fetchall()
        return [_body_to_fetch(row) for row in rows]

    def _heal_sibling_collision(
        self, message_id: str, thread_id: str, parsed_message_id: str, collisions: int
    ) -> tuple[int, bool]:
        """Resolve the case where a backfill source's RFC Message-ID already belongs to a SIBLING row
        of the same thread (the duplicated-body bug's residue). The fetch was keyed on ``message_id``'s
        own id, so its source is authoritative for this row and the sibling is the stale one: clear the
        sibling (so the backfill refetches it by its own id) and count the heal. Past
        ``_BODY_COLLISION_LIMIT`` heals the two are one message under two keys (a true duplicate), so
        the row backs off. Returns ``(collisions, backed_off)``; the caller must refuse when backed_off.
        Caller holds the lock. No-op (returns the input unchanged) when no sibling collides."""
        collider = None
        for sib in self._conn.execute(
            "SELECT message_id, eml FROM messages WHERE thread_id = ? AND message_id <> ?"
            " AND TRIM(COALESCE(eml, '')) <> ''",
            (thread_id, message_id),
        ).fetchall():
            other = parse_eml(str(sib["eml"]))
            if other is not None and other.message_id == parsed_message_id:
                collider = str(sib["message_id"])
                break
        if collider is None:
            return collisions, False
        if collisions >= _BODY_COLLISION_LIMIT:
            self._conn.execute(
                "UPDATE messages SET backfill_tried_at = ? WHERE message_id = ?",
                (datetime.now(UTC).isoformat(), message_id),
            )
            log.warning(
                "set_message_body: backing off %s -- Message-ID %s is a confirmed duplicate of %s in "
                "thread %s after %d heals",
                message_id,
                parsed_message_id,
                collider,
                thread_id,
                collisions,
            )
            return collisions, True
        self._conn.execute(
            "UPDATE messages SET body_text = '', body_html = '', eml = '', files_only = 0,"
            " backfill_tried_at = '' WHERE message_id = ?",
            (collider,),
        )
        if self._fts:
            index_message(self._conn, collider)
        log.warning(
            "set_message_body: cleared stale sibling %s holding Message-ID %s; accepting %s into thread %s (heal %d)",
            collider,
            parsed_message_id,
            message_id,
            thread_id,
            collisions + 1,
        )
        return collisions + 1, False

    def note_body_miss(self, message_id: str) -> None:
        """Count one backfill fetch that returned no usable body for this row. Past ``_BODY_MISS_LIMIT``
        such misses ``messages_needing_body`` drops the row, so a message the om view can never render
        (attachment- or calendar-only mail, an unparseable source) or one the extension could not fetch
        at all stops being re-requested every cycle. Mirrors the body-collision backoff; no-op when the
        row is gone."""
        with self._tx():
            self._conn.execute(
                "UPDATE messages SET body_misses = COALESCE(body_misses, 0) + 1 WHERE message_id = ?",
                (message_id,),
            )

    def message_eml(self, message_id: str) -> str:
        """The stored ``.eml`` source of one message, or "" when Bento has no such message."""
        with self._lock:
            row = self._conn.execute("SELECT eml FROM messages WHERE message_id = ?", (message_id,)).fetchone()
        return "" if row is None else str(row["eml"])

    def set_message_body(self, message_id: str, eml: str) -> bool:
        """Replace one message's composed shell with real source, in place and keyed on the exact
        ``message_id`` (no id re-derivation). Parses ``eml`` to body_text/body_html, AND re-derives
        the header projection (sender, recipients, timestamp) from THIS message's own source,
        updates the row and re-indexes FTS. Returns False when the row is gone, the source carries
        neither a usable body nor a file, or the source's Message-ID is already held by another message of the same
        thread (a fetch that resolved to the wrong message -- e.g. the thread's first instead of this
        row's own), so a failed or mis-targeted fetch never buries a good snippet or stamps a
        sibling's body onto this row.

        Re-deriving the headers here is what makes a multi-message thread correct: the list scrape
        stores one row per message but has no recipients and only a locale-formatted date, so a row
        whose body is now its own real source must also pick up its own To/Cc and real Date header
        (with the sender's real offset). Mirrors ``_project`` on the ingest path: fill a header only
        where the scrape left it empty, except recipients -- the scrape never has them, so the parsed
        To line is always taken."""
        parsed = parse_eml(eml)
        body_text = demojize_to_unicode(parsed.body_text.strip()) if parsed else ""
        body_html = parsed.body_html.strip() if parsed else ""
        files_only = not body_text and not body_html
        if parsed is None or (files_only and not list_attachments(eml)):
            # Source that won't parse, or has no text, html or file to show (calendar-only mail), is a miss.
            # Count it so the row stops being handed out once it has missed _BODY_MISS_LIMIT times.
            self.note_body_miss(message_id)
            return False
        with self._tx():
            existing = self._conn.execute(
                "SELECT thread_id, subject, from_name, from_address, to_line, snippet, ts_utc,"
                " expected_count, body_collisions, body_text, body_html FROM messages WHERE message_id = ?",
                (message_id,),
            ).fetchone()
            if existing is None:
                return False
            if files_only:  # never blank a text that came another way
                body_text, body_html = str(existing["body_text"]), str(existing["body_html"])
            # Identity guard: a message's RFC Message-ID is unique within its thread, so if this
            # source's Message-ID already belongs to a SIBLING row, one of the two is the duplicated-body
            # bug's residue. The fetch was keyed on THIS row's own id, so its source is authoritative for
            # this row and the SIBLING is the one holding a Message-ID from an earlier wrong (thread-
            # fallback) fetch: clear the stale sibling so the backfill refetches it by its own id, and
            # accept this row. Count each heal -- if a row keeps colliding past _BODY_COLLISION_LIMIT the
            # two really are one message under two keys (a true duplicate), so it backs off the worklist
            # instead of retrying every cycle.
            self._conn.because("body fetch")
            thread_id = str(existing["thread_id"])
            collisions = int(existing["body_collisions"])
            if parsed.message_id:
                collisions, backed_off = self._heal_sibling_collision(
                    message_id, thread_id, parsed.message_id, collisions
                )
                if backed_off:
                    return False
            # The real source owns this message's identity: its From/To/Date win over the list row's
            # conversation-level values (the list "From" is the thread's displayed sender, not this
            # reply's author -- that is why a reply showed the wrong sender). Fall back to the stored
            # value only when the header is absent.
            from_name = parsed.from_name or str(existing["from_name"])
            from_address = parsed.from_address or str(existing["from_address"])
            to_line = parsed.to or str(existing["to_line"])
            when = parse_date_utc(parsed.date) if parsed.date else None
            ts_utc = when.isoformat() if when is not None else str(existing["ts_utc"])
            # The real source reveals this message's reference chain, so refresh the thread-size
            # estimate (keeping the largest seen) -- this is what lets the enumeration worklist notice
            # a reply that references messages the inbox never showed as a list row.
            expected_count = max(_expected_count(parsed), int(existing["expected_count"]))
            self._conn.execute(
                "UPDATE messages SET body_text = ?, body_html = ?, eml = ?, from_name = ?,"
                " from_address = ?, to_line = ?, ts_utc = ?, expected_count = ?, body_collisions = ?, files_only = ?"
                " WHERE message_id = ?",
                (
                    body_text,
                    body_html,
                    eml,
                    from_name,
                    from_address,
                    to_line,
                    ts_utc,
                    expected_count,
                    collisions,
                    int(files_only),
                    message_id,
                ),
            )
            # Real source replacing a shell is new content for THIS message: drop its snippet-made
            # summary (per-message now) so the async worker re-summarises it from the real body. Its
            # siblings' summaries describe their own bodies and are left untouched.
            self._conn.execute(
                "UPDATE messages SET summary = NULL WHERE message_id = ? AND summary IS NOT NULL",
                (message_id,),
            )
            if self._fts:
                index_message(self._conn, message_id)
        return True

    def repair_duplicated_gmail_bodies(self) -> dict[str, int]:
        """Repair the bug where every message of a Gmail thread was stamped with the thread's FIRST
        message's source. The enrich/backfill fetch keyed the om ``permmsgid`` on the THREAD id, so
        each row of a multi-message thread received the same raw ``.eml`` -- hence the same body,
        sender/recipient projection and date on every reply. Clear the body, html, source and
        backfill stamp of any Gmail row whose non-empty ``.eml`` is byte-identical to a sibling in
        the same thread, so the now per-message backfill refetches each by its own id and fills its
        own source (``set_message_body`` then re-derives its own sender, recipients and timestamp).

        Self-limiting and idempotent: once refetched, the siblings' sources differ, so they no
        longer match and are left alone; a row that is legitimately the thread's first message keeps
        its own source back on the next backfill. Returns ``{multi_message_threads, repaired_rows}``
        and logs both -- the before count of multi-message Gmail threads and how many duplicated
        bodies were cleared for refetch."""
        with self._tx():
            multi_threads = int(
                self._conn.execute(
                    "SELECT COUNT(*) FROM ("
                    "  SELECT thread_id FROM messages WHERE source = 'gmail'"
                    "  GROUP BY thread_id HAVING COUNT(*) > 1)"
                ).fetchone()[0]
            )
            victims = [
                str(r["message_id"])
                for r in self._conn.execute(
                    "SELECT message_id FROM messages WHERE source = 'gmail'"
                    " AND thread_id || char(0) || eml IN ("
                    "   SELECT thread_id || char(0) || eml FROM messages"
                    "   WHERE source = 'gmail' AND TRIM(COALESCE(eml, '')) <> ''"
                    "   GROUP BY thread_id, eml HAVING COUNT(*) > 1)"
                ).fetchall()
            ]
            if victims:
                self._conn.because("migration")
            for mid in victims:
                self._conn.execute(
                    "UPDATE messages SET body_text = '', body_html = '', eml = '', files_only = 0,"
                    " backfill_tried_at = '' WHERE message_id = ?",
                    (mid,),
                )
                if self._fts:
                    # The row's indexed body is now the wrong (shared) text; blank it until the
                    # per-message backfill refills and re-indexes it with this message's own body.
                    index_message(self._conn, mid)
        if victims:
            log.info(
                "repair: %d multi-message Gmail thread(s); cleared %d duplicated message "
                "bodies for per-message refetch",
                multi_threads,
                len(victims),
            )
        return {"multi_message_threads": multi_threads, "repaired_rows": len(victims)}

    def _resync_identity_from_eml(self) -> dict[str, int]:
        """Re-derive per-message identity (sender, recipients, timestamp) and the thread-size estimate
        from the stored source of every Gmail row that already holds real source, mirroring what
        ``set_message_body`` now does on fetch. Two live regressions this heals on rows backfilled by an
        earlier build: (1) the row kept the list scrape's conversation-level sender, so a reply -- even
        Scott's own -- showed the thread's displayed name instead of its true From (and never rendered
        "me"); (2) expected_count stayed 0, so ``threads_needing_enumeration`` never saw the reply's
        reference chain and a short thread was never enumerated. Only touches rows whose eml is real
        source (a parsed Message-ID); a composed shell has none and is left for the body backfill.
        Idempotent -- re-deriving from the same source yields the same values. Returns
        ``{sourced_rows, updated_rows}`` and logs the updated count."""
        with self._tx():
            rows = self._conn.execute(
                "SELECT message_id, from_name, from_address, to_line, ts_utc, subject, snippet,"
                " expected_count, eml FROM messages"
                " WHERE source = 'gmail' AND TRIM(COALESCE(eml, '')) <> ''"
            ).fetchall()
            sourced = 0
            updated = 0
            for row in rows:
                parsed = parse_eml(str(row["eml"]))
                if parsed is None or not parsed.message_id:
                    continue  # a composed shell, not real source -- leave it for the body backfill
                sourced += 1
                from_name = parsed.from_name or str(row["from_name"])
                from_address = parsed.from_address or str(row["from_address"])
                to_line = parsed.to or str(row["to_line"])
                when = parse_date_utc(parsed.date) if parsed.date else None
                ts_utc = when.isoformat() if when is not None else str(row["ts_utc"])
                expected_count = max(_expected_count(parsed), int(row["expected_count"]))
                if (
                    from_name == str(row["from_name"])
                    and from_address == str(row["from_address"])
                    and to_line == str(row["to_line"])
                    and ts_utc == str(row["ts_utc"])
                    and expected_count == int(row["expected_count"])
                ):
                    continue  # already in step; nothing to rewrite
                mid = str(row["message_id"])
                self._conn.because("migration")
                self._conn.execute(
                    "UPDATE messages SET from_name = ?, from_address = ?, to_line = ?, ts_utc = ?,"
                    " expected_count = ? WHERE message_id = ?",
                    (from_name, from_address, to_line, ts_utc, expected_count, mid),
                )
                if self._fts:
                    index_message(self._conn, mid)
                updated += 1
        if updated:
            log.info("resync: re-derived identity/thread-size from source for %d of %d Gmail row(s)", updated, sourced)
        return {"sourced_rows": sourced, "updated_rows": updated}

    def backfill_chat_to_lines(self) -> int:
        """One-off: fill the recipient ('to') line on chat rows (Slack, Messages, Messenger, LinkedIn)
        stored before the collectors recorded one -- Slack channel posts (shown by their #chip), a group DM
        whose members the API could not resolve, and older Messages/Messenger/LinkedIn rows -- so the thread
        header names who the message went to instead of a bare 'to …'. Derives each line the way ingest
        now does, naming an OWN message's recipient from the whole thread's other participants (which a
        single row cannot see). Updates the row and its FTS index. Idempotent and self-limiting: a
        filled row no longer matches. Returns how many rows were filled. Caller is Store.__init__,
        outside the init lock; takes its own lock."""
        # The chat sources as a parameter list, so the one constant (_CHAT_SOURCES) drives the SQL too.
        chat_in = ", ".join("?" * len(_CHAT_SOURCES))
        with self._tx():
            empties = self._conn.execute(
                "SELECT message_id, source, thread_id, from_address, from_name, chip FROM messages"  # noqa: S608 — IN list is '?' placeholders; all values are params
                f" WHERE source IN ({chat_in}) AND TRIM(COALESCE(to_line, '')) = ''",
                _CHAT_SOURCES,
            ).fetchall()
            if not empties:
                return 0
            # Every row of each affected thread, in ONE query (no per-thread N+1), so an own (self) row
            # can be named from the thread's other participants even when its own line is the empty one.
            thread_rows = self._conn.execute(
                "SELECT thread_id, from_name, from_address, to_line FROM messages"  # noqa: S608 — IN lists are '?' placeholders; all values are params
                f" WHERE source IN ({chat_in}) AND thread_id IN ("
                f"   SELECT thread_id FROM messages WHERE source IN ({chat_in})"
                "    AND TRIM(COALESCE(to_line, '')) = '')",
                (*_CHAT_SOURCES, *_CHAT_SOURCES),
            ).fetchall()
            grouped: dict[str, list[sqlite3.Row]] = {}
            for row in thread_rows:
                grouped.setdefault(str(row["thread_id"]), []).append(row)
            others_by_thread = {tid: _thread_other_parties(rows) for tid, rows in grouped.items()}
            filled = 0
            for row in empties:
                to_line = _backfill_chat_to_line(
                    str(row["source"]),
                    str(row["chip"]),
                    str(row["from_address"]),
                    str(row["from_name"]),
                    others_by_thread.get(str(row["thread_id"]), []),
                )
                if not to_line:
                    continue
                mid = str(row["message_id"])
                self._conn.execute("UPDATE messages SET to_line = ? WHERE message_id = ?", (to_line, mid))
                if self._fts:
                    index_message(self._conn, mid)
                filled += 1
        if filled:
            log.info("backfill: filled the recipient line on %d chat row(s)", filled)
        return filled

    def threads_needing_enumeration(self, account: str = "", limit: int = 20) -> list[dict[str, object]]:
        """Gmail threads whose stored source implies MORE messages than we hold rows for -- replies
        that were never scraped as a list row (a message is only a row while it is the conversation's
        latest, so a middle or sent message is missed). Compares a thread's largest reference chain
        (MAX(expected_count), set from real source) to its row count. Returns ``{thread_hex, account}``
        for the extension to open the conversation and read every message id. Newest-active first."""
        capped = max(1, min(int(limit), 200))
        with self._lock:
            if account:
                rows = self._conn.execute(_ENUM_PENDING_SQL_ACCOUNT, (account, capped)).fetchall()
            else:
                rows = self._conn.execute(_ENUM_PENDING_SQL_ALL, (capped,)).fetchall()
        # ``want``/``have`` ride along so the extension knows how many messages the conversation should
        # render (it waits for that many before reading, instead of scraping the first one painted) and
        # so the server log shows each thread's shortfall, not just the final added count.
        return [
            {
                "thread_hex": _thread_hex_of(str(row["thread_id"])),
                "account": str(row["account"]),
                "want": int(row["want"]),
                "have": int(row["have"]),
            }
            for row in rows
        ]

    def accounts_needing_enumeration(self) -> list[str]:
        """Gmail accounts with any thread short of its implied message count, so the extension opens a
        tab only when there is enumeration work. Empty once every thread is complete."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT account FROM messages WHERE source = 'gmail' AND account <> ''"
                " AND thread_id NOT IN (SELECT thread_id FROM enum_attempts"
                "   WHERE tried_at > strftime('%Y-%m-%dT%H:%M:%S', 'now', '-7 days'))"
                " GROUP BY thread_id, account HAVING MAX(expected_count) > COUNT(*)"
            ).fetchall()
        return sorted({str(row["account"]) for row in rows})

    def add_enumerated_messages(self, account: str, thread_hex: str, message_hexes: list[str]) -> int:
        """Create bodyless Gmail rows for the message ids the extension read off a conversation that
        we do not already hold, so the per-message backfill fills each with its own source (under the
        Message-ID identity guard). Existing rows are left untouched (upsert keys on the message id).
        Returns how many NEW rows were added."""
        msgs = [
            IngestMessage(source="gmail", source_message_id=h, source_thread_id=thread_hex)
            for h in message_hexes
            if h and h.strip()
        ]
        if not msgs:
            return 0
        _stored, _threads, new_rows = self.upsert_messages(account, msgs, reason="enumerate")
        return new_rows

    def note_enumeration(self, thread_hex: str, added: int) -> None:
        """Record one enumeration of a thread. Nothing new read: hold it back from the worklist for a
        week. Something new: clear any hold, since the thread may still be short and worth one more pass."""
        thread_id = f"gmail:{thread_hex}"
        with self._tx():
            if added:
                self._conn.execute("DELETE FROM enum_attempts WHERE thread_id = ?", (thread_id,))
            else:
                self._conn.execute(
                    "INSERT OR REPLACE INTO enum_attempts (thread_id, tried_at)"
                    " VALUES (?, strftime('%Y-%m-%dT%H:%M:%S', 'now'))",
                    (thread_id,),
                )

    def ensure_first_message_rows(self, limit: int = 100000) -> int:
        """Add the FIRST message of each short Gmail thread we don't already hold. Gmail's legacy thread
        id is the legacy id of the thread's first message, so a short thread whose thread hex is not
        stored as a ``message_id`` is missing its original email -- the common 'first email missing'
        case. Create that row; the per-message backfill then fills it by its own id (the om permmsgid
        resolves the thread hex to the first message), under the Message-ID identity guard. This is a
        server-side shortcut that needs no DOM read; the extension enumeration still recovers the middle
        and sent replies. Idempotent and self-limiting: once the row exists (filled or not) the thread is
        no longer short of its first message. Returns how many first-message rows were added."""
        with self._lock:
            rows = self._conn.execute(_ENUM_PENDING_SQL_ALL, (max(1, int(limit)),)).fetchall()
        shortfalls = [(str(r["thread_id"]), str(r["account"])) for r in rows]
        added = 0
        for thread_id, account in shortfalls:
            thread_hex = _thread_hex_of(thread_id)
            with self._lock:
                held = self._conn.execute(
                    "SELECT 1 FROM messages WHERE message_id = ? LIMIT 1", (f"gmail:{thread_hex}",)
                ).fetchone()
            if held is not None:
                continue  # the first message is already a row; only middle/sent replies remain
            added += self.add_enumerated_messages(account, thread_hex, [thread_hex])
        return added

    def messages_needing_summary(self, limit: int = 20) -> list[dict[str, str]]:
        """Messages that carry a body but no per-message summary yet, newest first -- the async
        summariser's worklist now that the Summary tab shows a summary PER message. A message drops
        off the instant its summary lands and re-appears when a backfilled body replaces its shell.
        Returns the fields the worker summarises with: ``{message_id, account, subject, body_text}``."""
        capped = max(1, min(int(limit), 200))
        with self._lock:
            rows = self._conn.execute(_UNSUMMARISED_SQL, (capped,)).fetchall()
        return [
            {
                "message_id": str(row["message_id"]),
                "account": str(row["account"]),
                "subject": str(row["subject"]),
                "body_text": str(row["body_text"]),
            }
            for row in rows
        ]

    def accounts_needing_body(self) -> list[str]:
        """The Gmail accounts with any message still missing a body, so the extension opens a tab
        only when there is work. Empty once the backfill has caught up."""
        with self._lock:
            rows = self._conn.execute(_BODILESS_ACCOUNTS_SQL).fetchall()
        return [str(row["account"]) for row in rows]

    def body_backfill_stats(self) -> dict[str, int]:
        """Coverage counters for the body backfill: total gmail rows, how many carry a real body, how
        many still need one (empty text AND html, not yet backed off), and how many have backed off
        (a confirmed duplicate or past the empty-body miss cap). ``needing`` falling to ``stuck`` is
        the signal that the backfill has drained and the retry loop is capped, not spinning."""
        with self._lock:
            total = self._conn.execute("SELECT COUNT(*) FROM messages WHERE source = 'gmail'").fetchone()[0]
            with_body = self._conn.execute(
                "SELECT COUNT(*) FROM messages WHERE source = 'gmail' AND TRIM(COALESCE(body_text, '')) <> ''"
            ).fetchone()[0]
            # A row "needs" a body while it has neither text nor html and has not backed off; once it hits
            # either cap it is "stuck" (a confirmed duplicate, or past the empty-body miss limit).
            needing = self._conn.execute(
                "SELECT COUNT(*) FROM messages WHERE source = 'gmail' AND files_only = 0"
                " AND TRIM(COALESCE(body_text, '')) = '' AND TRIM(COALESCE(body_html, '')) = ''"
                " AND COALESCE(body_collisions, 0) < ? AND COALESCE(body_misses, 0) < ?",
                (_BODY_COLLISION_LIMIT, _BODY_MISS_LIMIT),
            ).fetchone()[0]
            stuck = self._conn.execute(
                "SELECT COUNT(*) FROM messages WHERE source = 'gmail' AND files_only = 0"
                " AND TRIM(COALESCE(body_text, '')) = '' AND TRIM(COALESCE(body_html, '')) = ''"
                " AND (COALESCE(body_collisions, 0) >= ? OR COALESCE(body_misses, 0) >= ?)",
                (_BODY_COLLISION_LIMIT, _BODY_MISS_LIMIT),
            ).fetchone()[0]
        return {"total": int(total), "with_body": int(with_body), "needing": int(needing), "stuck": int(stuck)}

    def _delete_message_rows_locked(self, message_id: str) -> None:
        """Delete one message and its dependent rows (labels, and the FTS index when enabled). The caller
        holds the lock and will commit. The single place the message/label/FTS delete-triple lives. Labels go
        first, while the history can still see whose they were."""
        self._conn.execute("DELETE FROM message_labels WHERE message_id = ?", (message_id,))
        self._conn.execute("DELETE FROM messages WHERE message_id = ?", (message_id,))
        if self._fts:
            unindex_message(self._conn, message_id)

    def gmail_reminder_candidates(self, account: str) -> list[str]:
        """Up to GMAIL_FOLDER_CHECK_MAX stored messages of ``account`` (Gmail hex ids) that look like a
        snooze reminder: the sender is the one Gmail gives them. A look is not proof, so the extension
        asks Gmail about each before remove_gmail_reminders takes it out."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT message_id FROM messages WHERE account = ? AND source = 'gmail' AND from_address = ?"
                " AND message_id NOT LIKE 'gmail:derived:%' ORDER BY received_at DESC LIMIT ?",
                (account, GMAIL_REMINDER_SENDER, GMAIL_FOLDER_CHECK_MAX),
            ).fetchall()
        return [str(row["message_id"]).removeprefix("gmail:") for row in rows]

    def remove_gmail_reminders(self, account: str, hex_ids: list[str]) -> int:
        """Remove the stored messages Gmail itself labels as snooze reminders (``hex_ids``). A row that
        carries a real sender is never touched, whatever the ids say. Returns how many were removed."""
        removed = 0
        with self._tx():
            for hex_id in hex_ids:
                message_id = f"gmail:{hex_id}"
                row = self._conn.execute(
                    "SELECT thread_id FROM messages WHERE message_id = ? AND account = ? AND source = 'gmail'"
                    " AND from_address = ?",
                    (message_id, account, GMAIL_REMINDER_SENDER),
                ).fetchone()
                if row is None:
                    continue
                self._conn.because("gmail reminder")
                self._delete_message_rows_locked(message_id)
                self._mark_thread_departed_locked(str(row["thread_id"]), account)
                removed += 1
        return removed

    def gmail_ghost_candidates(self, account: str, floor: str | None = None) -> list[dict[str, Any]]:
        """Up to GMAIL_GHOST_CHECK_MAX of ``account``'s own stored messages that may be a draft Gmail no longer
        has, former drafts first: [{id, thread, draft}]. Bento once took a draft for sent mail when it read one
        off a list row (a2821), and those rows carry no mark, so any other message of his own that no read has
        shown is asked about too. Only within the sync window, which the reads cover, and only while it is
        younger than Gmail's 30 days in Trash, so mail Gmail purged by itself is never in question. Nothing
        newer than 10 minutes: Gmail's search may not have it yet. A look is not proof: see
        remove_gmail_ghosts."""
        now = datetime.now(UTC)
        with self._lock:
            rows = self._conn.execute(
                "SELECT message_id, thread_id, former_draft FROM messages"
                " WHERE account = ? AND source = 'gmail' AND LOWER(from_address) = LOWER(account)"
                " AND message_id NOT LIKE 'gmail:derived:%' AND thread_id NOT LIKE 'gmail:derived:%'"
                " AND COALESCE(NULLIF(ts_utc, ''), received_at) < ?"
                " AND (former_draft = 1 OR COALESCE(NULLIF(ts_utc, ''), received_at) >= ?)"
                " AND message_id NOT IN (SELECT ml.message_id FROM message_labels ml"
                "   JOIN labels l ON l.id = ml.label_id WHERE l.path = 'Drafts')"
                " ORDER BY former_draft DESC, COALESCE(NULLIF(ts_utc, ''), received_at) DESC",
                (
                    account,
                    (now - GMAIL_GHOST_MIN_AGE).isoformat(),
                    max(floor or "", (now - GMAIL_TRASH_KEEPS).isoformat()),
                ),
            ).fetchall()
        found = []
        for row in rows:
            hex_id = str(row["message_id"]).removeprefix("gmail:")
            if hex_id not in self._gmail_shown:
                thread = str(row["thread_id"]).removeprefix("gmail:")
                found.append({"id": hex_id, "thread": thread, "draft": bool(row["former_draft"])})
        return found[:GMAIL_GHOST_CHECK_MAX]

    def note_gmail_shown(self, hex_ids: Iterable[str]) -> None:
        """Gmail showed these as real mail, so they aren't asked about again while Bento runs, and one that was
        a draft is mail now."""
        shown = set(hex_ids) - self._gmail_shown
        with self._tx():
            self._conn.executemany(
                "UPDATE messages SET former_draft = 0 WHERE message_id = ? AND former_draft = 1",
                [(f"gmail:{hex_id}",) for hex_id in shown],
            )
        self._gmail_shown |= shown

    def remove_gmail_ghosts(self, account: str, hex_ids: list[str], floor: str | None = None) -> int:
        """Remove the messages Gmail was asked about and no longer has (``hex_ids``). Only ones Bento would still
        ask about, whatever the ids say. Returns how many were removed."""
        ghosts = [g for g in self.gmail_ghost_candidates(account, floor) if g["id"] in hex_ids]
        with self._tx():
            for ghost in ghosts:
                self._conn.because("gmail former draft")
                self._delete_message_rows_locked(f"gmail:{ghost['id']}")
                self._mark_thread_departed_locked(f"gmail:{ghost['thread']}", account)
        return len(ghosts)

    def _collapse_derived_duplicates(
        self, message: IngestMessage, account: str, from_address: str, subject: str
    ) -> None:
        """Remove rows this message now supersedes. When a Gmail message arrives with a real
        source id, its id is ``gmail:<id>`` -- but the same message may already be stored under
        a ``gmail:derived:...`` id from before the source id was available. Delete any such
        derived twin (same account, from and subject), along with its FTS and label rows, so
        the inbox shows the message once. The caller holds the lock and will commit."""
        if message.source != "gmail" or not message.source_message_id:
            return
        # Match on from + subject + the exact display date, not the account: a derived twin
        # from before the account regex was fixed carries a polluted account ("(scott@x"),
        # so an account column match misses it. date_raw disambiguates recurring mail (two
        # "Daily Status" rows from one sender). The normalised-account guard then rejects the
        # rare cross-account collision of identical from+subject+date.
        twins = self._conn.execute(
            # A range, not a LIKE: only this uses the key, and it runs for every Gmail message stored.
            "SELECT message_id, account FROM messages"
            " WHERE message_id >= 'gmail:derived:' AND message_id < 'gmail:derived;'"
            " AND from_address = ? AND subject = ? AND date_raw = ?",
            (from_address, subject, message.date),
        ).fetchall()
        norm = _norm_account(account)
        for twin in twins:
            if _norm_account(str(twin["account"])) != norm:
                continue
            self._delete_message_rows_locked(str(twin["message_id"]))

    def _drop_superseded_bubble_locked(self, message: IngestMessage, message_id: str, thread_id: str) -> None:
        """Remove the copy of one of Scott's own Messenger bubbles stored under the id it carried while it was
        still sending (a2795 M19). The hint only ever removes his own line, in the same conversation, with the
        same text as the row just stored. The caller holds the lock and will commit."""
        old_id = f"messenger:{message.supersedes}"
        if message.source != "messenger" or not message.supersedes.startswith("M") or old_id == message_id:
            return
        stray = self._conn.execute(
            "SELECT 1 FROM messages old JOIN messages new ON new.message_id = ?"
            " WHERE old.message_id = ? AND old.thread_id = ? AND old.from_address = 'self'"
            " AND new.from_address = 'self' AND old.body_text = new.body_text",
            (message_id, old_id, thread_id),
        ).fetchone()
        if stray is not None:
            self._delete_message_rows_locked(old_id)

    def _drop_linkedin_thin_copy_locked(self, message_id: str) -> None:
        """Keep one copy of a LinkedIn message heard once with its words alone and once with what was attached. Its id
        is made from its words, so the two are stored apart (a2913). The copy that names the attachment stays, with
        the other's pictures when it has none, whichever of them was just stored. The caller holds the lock."""
        if not message_id.startswith("linkedin:M"):
            return
        copies = self._conn.execute(
            "SELECT o.message_id, o.body_text, o.photos FROM messages o JOIN messages n ON n.message_id = ?"
            " WHERE o.thread_id = n.thread_id AND o.ts_utc = n.ts_utc AND n.ts_utc <> ''"
            " AND o.from_address = n.from_address AND o.message_id LIKE 'linkedin:M%'",
            (message_id,),
        ).fetchall()
        for thin in copies:
            full = next((c for c in copies if adds_attachment(str(c["body_text"]), str(thin["body_text"]))), None)
            if full is None:
                continue
            self._conn.execute(
                "UPDATE messages SET photos = ? WHERE message_id = ? AND photos = ''",
                (str(thin["photos"]), str(full["message_id"])),
            )
            self._delete_message_rows_locked(str(thin["message_id"]))

    def drop_downloaded_stand_ins(self, threads: set[str], waiting: object) -> int:
        """Take out the stand-ins ("Picture message, not downloaded") of a Google Messages conversation that its page
        no longer draws as waiting: the picture was downloaded and came in as a text of its own (a2819). ``waiting``
        is the page's word on it, None from any other source: the conversation, the time its read covers (``from``,
        and ``until`` when it was cut short) and the ``ids`` still waiting. Only for a conversation in ``threads``,
        the ones this batch stored, so a refused batch removes nothing. Returns how many went."""
        if not isinstance(waiting, dict):
            return 0
        thread_id = f"messages:{waiting.get('conversation')}"
        start, until, ids = waiting.get("from"), waiting.get("until"), waiting.get("ids")
        if thread_id not in threads or not isinstance(start, int | float) or not isinstance(ids, list):
            return 0
        end = float(until) if isinstance(until, int | float) else float("inf")
        prefix = f"messages:M{thread_id.removeprefix('messages:')}_~get_"
        kept = {prefix + i for i in ids if isinstance(i, str)}
        with self._tx():
            stand_ins = self._conn.execute(
                "SELECT message_id, ts_utc FROM messages WHERE thread_id = ? AND substr(message_id, 1, ?) = ?",
                (thread_id, len(prefix), prefix),
            ).fetchall()
            gone = [
                str(row["message_id"])
                for row in stand_ins
                if row["message_id"] not in kept and start <= (_ts_seconds(str(row["ts_utc"])) or -1.0) < end
            ]
            for message_id in gone:
                self._conn.because("picture downloaded")
                self._delete_message_rows_locked(message_id)
        return len(gone)

    def _collapse_messenger_bubble_twins(self, thread_id: str, incoming: tuple[str, str, str, str, str, str]) -> None:
        """Remove a just-sent Messenger bubble's PENDING twin -- a BACKSTOP to the extension skipping a still-
        sending bubble (batch 13/14/15). An outgoing bubble's optimistic render (no ``data-message-id`` -- a
        FALLBACK id marked "_~") and the real sent bubble hash to DIFFERENT ids, storing the one message twice.
        Collapse ONLY a true pending/sent pair: SAME thread, sender and body, at least one side a fallback id,
        and the timestamps either equal OR within a minute when the two were first seen within ~5s (the pending
        render can stamp the previous minute). Two real-id bubbles are never merged, so two genuine identical
        messages both survive. Runs ONLY for Scott's own (outgoing) bubbles -- a pending/sent twin only exists
        for a message he sends; an incoming bubble arrives already settled -- so the lookup is skipped for the
        many incoming/group messages rather than per bubble. ``incoming`` is (message_id, from_name,
        from_address, body_text, ts_utc, received_at) for the row just upserted. The caller holds the lock."""
        message_id, from_name, from_address, body_text, ts_utc, received_at = incoming
        if from_address != "self" or not message_id.startswith("messenger:M") or not body_text.strip():
            return
        incoming_ts = _ts_seconds(ts_utc)
        incoming_seen = _ts_seconds(received_at)
        candidates = self._conn.execute(
            "SELECT message_id, ts_utc, received_at FROM messages WHERE thread_id = ? AND message_id LIKE"
            " 'messenger:M%' AND message_id != ? AND from_name = ? AND from_address = ? AND body_text = ?",
            (thread_id, message_id, from_name, from_address, body_text),
        ).fetchall()

        def is_twin(twin_id: str, twin_ts: str, twin_seen: str) -> bool:
            if "_~" not in message_id and "_~" not in twin_id:
                return False  # two real-id bubbles are never merged
            a, b = incoming_ts, _ts_seconds(twin_ts)
            if a is None or b is None:
                return a == b  # no parseable ts on either side -> only an exact (both-missing) match
            if a == b:
                return True
            seen_a, seen_b = incoming_seen, _ts_seconds(twin_seen)
            close = seen_a is not None and seen_b is not None and abs(seen_a - seen_b) <= 5
            return close and abs(a - b) <= 60  # pending render can fall in the previous minute

        twin_ids = [
            str(c["message_id"])
            for c in candidates
            if is_twin(str(c["message_id"]), str(c["ts_utc"]), str(c["received_at"]))
        ]
        # If this incoming bubble is the pending one and a real-id twin already represents the message, drop the
        # just-inserted pending copy instead -- the real bubble wins.
        if "_~" in message_id and any("_~" not in tid for tid in twin_ids):
            self._delete_message_rows_locked(message_id)
            return
        # Otherwise drop any PENDING (fallback-id) twin this bubble supersedes; never a real-id twin.
        for tid in twin_ids:
            if "_~" in tid:
                self._delete_message_rows_locked(tid)

    # --- Summaries and the Inbox brief ------------------------------------------------

    def set_message_summary(self, message_id: str, summary: str) -> bool:
        """Store a model summary on ONE message (the Summary tab shows a summary per message now).
        Returns False if no message with that id exists."""
        with self._tx():
            cursor = self._conn.execute("UPDATE messages SET summary = ? WHERE message_id = ?", (summary, message_id))
        return cursor.rowcount > 0

    def get_brief(self) -> dict[str, str] | None:
        """The cached Inbox brief, or None if none generated yet."""
        with self._lock:
            row = self._conn.execute("SELECT content, created_at FROM inbox_brief WHERE id = 1").fetchone()
        return None if row is None else {"content": str(row["content"]), "created_at": str(row["created_at"])}

    def set_brief(self, content: str) -> dict[str, str]:
        """Cache the Inbox brief (replaces any prior one). Returns it with its timestamp."""
        with self._tx() as created_at:
            self._conn.execute(
                "INSERT INTO inbox_brief (id, content, created_at) VALUES (1, ?, ?)"
                " ON CONFLICT(id) DO UPDATE SET content = excluded.content,"
                " created_at = excluded.created_at",
                (content, created_at),
            )
        return {"content": content, "created_at": created_at}

    def get_brief_groups(self) -> dict[str, dict[str, str]]:
        """Every cached per-group brief: ``{grp: {"content", "created_at"}, ...}``. Groups never seen
        are simply absent; an empty dict means nothing has been generated yet."""
        with self._lock:
            rows = self._conn.execute("SELECT grp, content, created_at FROM inbox_brief_group").fetchall()
        return {str(row["grp"]): {"content": str(row["content"]), "created_at": str(row["created_at"])} for row in rows}

    def set_brief_group(self, grp: str, content: str) -> dict[str, str]:
        """Cache one provider group's brief ('work'|'personal'), replacing that group's prior one and
        leaving the other group untouched. Returns it with its timestamp."""
        with self._tx() as created_at:
            self._conn.execute(
                "INSERT INTO inbox_brief_group (grp, content, created_at) VALUES (?, ?, ?)"
                " ON CONFLICT(grp) DO UPDATE SET content = excluded.content,"
                " created_at = excluded.created_at",
                (grp, content, created_at),
            )
        return {"content": content, "created_at": created_at}
