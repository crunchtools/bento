# SPDX-License-Identifier: AGPL-3.0-or-later
"""InboxMixin: inbox truth, thread listing, search, and the sync change-feed."""

from __future__ import annotations

import json
import re
import sqlite3
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any

from bento.emoji import reactions_to_list
from bento.sources import SOURCES
from bento.sources._contract import Placement, new_phone_number

from ._constants import (
    _ANY_AGE_IN_INBOX,
    _ARCHIVED_THERE,
    _CHAT_PREVIEW_HIDDEN,
    _CHAT_SELF_ROW,
    _GMAIL_UNSOURCED,
    _IN_INBOX,
    _LATEST_ROW,
    _NOT_REQUEST,
    _NOT_SNOOZED,
    _REQUEST_THREADS,
    _SEARCH_PAGE_SELECT,
    _SLACK_TITLE_LINE_CHARS,
    _SNOOZED_NOW,
    _THREAD_META_SQL,
    _THREAD_PAGE_ALL_SQL,
    _THREAD_PAGE_BEFORE_SQL,
    _THREAD_PAGE_NEWEST_SQL,
    _THREAD_ROW_SELECT,
    _UNDO_OFFERED,
    _VISIBLE_THREAD,
    _WOKE_AT,
    _YMK_REQUEST_THREADS,
    ACTION_LABEL_PATHS,
    CATEGORY_LABEL_PATHS,
    CATEGORY_PATHS,
    NON_PRIMARY_CATEGORY_TOKENS,
    RESERVED_LABEL_PATHS,
    SEARCH_PAGE,
    recent_ts,
)
from ._rows import (
    ThreadDetail,
    ThreadRow,
    _decode_thread_cursor,
    _encode_thread_cursor,
    _name_column,
    _row_to_stored_message,
    dedupe_display_names,
    is_self_addressed,
    sender_names,
)
from ._search import parse_search_query
from .intents import LABELLING, MARKING, PLACING, REMOVING, read_began

if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object


def _fold_messenger_participants(names: Iterable[str], conv: str) -> tuple[str, ...]:
    """Messenger names a sender by first name in a bubble ("Casey") but by full name in the
    conversation title ("Casey Morgan"), so the raw distinct set doubles them up and a blank sender
    leaves an empty entry. Keep first-seen order and drop blanks; drop a name that is exactly the
    conversation title (the summary L-row and any title-as-sender echo); collapse a first name into a
    fuller name of ANOTHER participant, so a group's "Casey, Casey Morgan" becomes "Casey Morgan".

    A first name that is only an echo of the conversation TITLE ("planning" for "planning talks")
    is the group name, not a person, so it drops too -- EXCEPT when it is the sole other party, which
    is how a DM looks: its contact only ever appears first-name ("Jordan" under the title "Jordan
    Lake"), and folding that away would leave just "me". So the title-echo drop never empties the
    other-party set. "me" is never folded or dropped."""
    title = conv.strip()
    ordered = [n for n in dict.fromkeys(x.strip() for x in names if x.strip()) if n == "me" or n != title]
    kept = [p for p in ordered if p == "me" or not any(o not in ("me", p) and o.startswith(p + " ") for o in ordered)]
    echoes = [p for p in kept if p != "me" and title.startswith(p + " ")]
    others = [p for p in kept if p != "me"]
    if echoes and len(others) > len(echoes):
        kept = [p for p in kept if p == "me" or p not in echoes]
    return tuple(kept)


#: Safety cap on how many Messenger conversations the compose picker query returns (a2795 M03). Far above the
#: real conversation count; it only guards against a pathological store, and with the newest-first ordering it
#: drops the OLDEST rather than an arbitrary set if it ever bites.
_MESSENGER_RECIPIENTS_HARD_CAP = 5000

#: How long a thread Gmail's Inbox VIEW vouched for (inbox_reason 'inbox-view') is kept safe from the
#: in:inbox SEARCH sweep's removal arm. Gmail's search index can lag its own Inbox label view, so a thread
#: the view shows but the search omits must not be dropped by the search alone (a2862). Comfortably longer
#: than the inbox sweep interval so a continuously-shown thread never flaps; a thread genuinely archived in
#: Gmail stops being re-vouched by the view, ages past this, and the search may then remove it.
_INBOX_VIEW_VOUCH = timedelta(hours=6)

#: A Gmail message id is the millisecond Gmail filed it, above this many bits of its own.
_GMAIL_ID_LOW_BITS = 20


def gmail_filed_at(message_id: str) -> datetime | None:
    """When Gmail filed a message, by Gmail's own clock. None for an id that isn't Gmail's."""
    hex_id = message_id.removeprefix("gmail:")
    if not re.fullmatch(r"[0-9a-f]{14,16}", hex_id):
        return None
    return datetime.fromtimestamp((int(hex_id, 16) >> _GMAIL_ID_LOW_BITS) / 1000, UTC)


def _messenger_title_and_participants(rows: Sequence[Any]) -> tuple[str, tuple[str, ...]]:
    """A Messenger thread's (conversation name, participants). The name is the header/conversation name
    carried on every bubble's to_line -- the title, never a participant. The participants are the distinct
    senders, first names folded into their fuller form, with the conversation name dropped. Used for both
    the thread header and the inbox name column; the 'messenger:L…' summary row (whose from_name is the
    conversation name) is excluded by that same drop. Rows are oldest-first."""
    conv = next((str(r["to_line"]).strip() for r in reversed(rows) if str(r["to_line"]).strip()), "")
    participants = _fold_messenger_participants(
        (
            "me" if str(r["from_address"]) == "self" else str(r["from_name"])
            for r in rows
            if (str(r["from_address"]) == "self" or str(r["from_name"]).strip()) and str(r["from_name"]).strip() != conv
        ),
        conv,
    )
    return conv, participants


def _messenger_name_column(rows: Sequence[Any]) -> tuple[str, ...]:
    """The inbox list's names for one Messenger thread, oldest row first. When Scott is the only sender
    stored, the conversation's own name (on every row's to_line) says who he wrote to, so the row never reads
    as a bare "me" (a2825). His note-to-self chat, the one with a line addressed to "me", stays "me"."""
    participants = _messenger_title_and_participants(rows)[1]
    if participants != ("me",):
        return participants
    own_to = [str(r["to_line"]).strip() for r in rows if str(r["from_address"]) == "self"]
    if any(name.casefold() == "me" for name in own_to):
        return participants
    contact = next((name for name in reversed(own_to) if name), "")
    return (contact, "me") if contact else participants


@dataclass(frozen=True)
class CountScope:
    """Which threads a badge/nav count covers. Bundles the optional filters ``count_threads`` applies
    so the call sites read as one scope, not a run of positional flags -- and so a new filter is a
    field, not another parameter (keeping ``count_threads`` under ruff's max-args and off the
    flag-argument smell gourmand flags).

    ``source`` limits to one source; ``inbox_only`` to threads with a message in the inbox (never a
    snoozed or request thread); ``since`` to the account's sync window; ``accounts`` to those
    addresses (an EMPTY list means no account qualifies, so the count is 0); ``label_id`` to threads
    carrying that label; ``unread_only`` to threads with an unread message -- the Gmail-style badge,
    which counts unread conversations, not all of them (a2882)."""

    source: str | None = None
    inbox_only: bool = False
    since: str | None = None
    accounts: list[str] | None = None
    label_id: int | None = None
    unread_only: bool = False


#: The all-threads scope: the default for ``count_threads``, shared because a frozen CountScope is
#: immutable (so it is safe as a default without the function-call-in-default smell).
_ALL_THREADS = CountScope()


class InboxMixin(_Base):
    """Inbox truth and reading: inbox/category/label reconciliation, listing, search, sync, and detail."""

    def count_messages(self) -> int:
        """How many messages the store holds (for the health check)."""
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) AS n FROM messages").fetchone()
        return int(row["n"])

    def count_contaminated_suffixes(self) -> int:
        """How many Messenger bubble suffixes are stored under more than one thread (a2795 Sev1). A bubble id is
        ``messenger:M<thread>_<suffix>`` and the suffix belongs to exactly one thread forever; any suffix seen
        under two thread_ids is cross-thread contamination. 0 means clean -- this backs a Nagios check that
        alarms at > 0. List rows (``messenger:L...``) carry no suffix and are excluded."""
        with self._lock:
            row = self._conn.execute(
                "SELECT COUNT(*) AS n FROM ("
                " SELECT substr(message_id, instr(message_id, '_') + 1) AS suffix FROM messages"
                " WHERE message_id LIKE 'messenger:M%' AND instr(message_id, '_') > 0"
                " GROUP BY suffix HAVING COUNT(DISTINCT thread_id) > 1)"
            ).fetchone()
        return int(row["n"])

    def latest_ingest_time(self) -> str | None:
        """The newest message's ingest time (received_at), or None when the store is empty.
        A durable fallback for "last synced" that survives a restart, unlike the in-memory
        sync coordinator's clock."""
        with self._lock:
            row = self._conn.execute("SELECT MAX(received_at) AS t FROM messages").fetchone()
        return row["t"] if row and row["t"] else None

    def count_threads(self, scope: CountScope = _ALL_THREADS) -> int:
        """How many distinct threads the store holds within ``scope`` (see ``CountScope``): one source,
        only inbox threads, only the sync window, only some accounts, only one label, and/or only
        threads with an unread message. An empty ``accounts`` list means no account qualifies, so the
        count is 0; a ``label_id`` of None from a reserved-folder lookup that found no label likewise
        yields 0 (the caller passes no scope then)."""
        if scope.accounts is not None and not scope.accounts:
            return 0
        where: list[str] = []
        params: list[object] = []
        if scope.source is not None:
            where.append("source = ?")
            params.append(scope.source)
        if scope.inbox_only:
            where.append("thread_id IN (SELECT thread_id FROM messages WHERE in_inbox = 1)")
            where.append(f"thread_id NOT IN {_SNOOZED_NOW}")
            where.append(f"thread_id NOT IN {_REQUEST_THREADS}")  # requests stay out of the counts
        if scope.since:
            recent = f"{recent_ts()} >= ?"
            where.append(f"({_ANY_AGE_IN_INBOX} OR {recent})" if scope.inbox_only else recent)
            params.append(scope.since)
        if scope.accounts is not None:
            where.append("account IN (" + ",".join("?" for _ in scope.accounts) + ")")
            params.extend(scope.accounts)
        if scope.label_id is not None:
            where.append(
                "thread_id IN (SELECT m2.thread_id FROM messages m2"
                " JOIN message_labels ml ON ml.message_id = m2.message_id WHERE ml.label_id = ?)"
            )
            params.append(scope.label_id)
        if scope.unread_only:
            where.append("thread_id IN (SELECT thread_id FROM messages WHERE unread = 1)")
        sql = "SELECT COUNT(DISTINCT thread_id) AS n FROM messages"
        if where:
            sql += " WHERE " + " AND ".join(where)
        with self._lock:
            row = self._conn.execute(sql, params).fetchone()
        return int(row["n"])

    def reconcile_inbox(self, account: str, source: str, seen_ids: set[str], floor: str | None = None) -> int:
        """After an inbox scrape, drop from the inbox any message for this account+source that
        was in the inbox, is within the visible window, and was not in the scrape -- it has been
        archived in Gmail. The message stays in All Mail and keeps its labels. Returns how many
        were dropped. An empty scrape (no ids) is a no-op, so a failed scrape can never empty
        the inbox. ``floor`` bounds which messages are eligible: a caller that paged the whole
        inbox back to the sync window passes that window's cutoff (so anything in the window not
        seen is archived); otherwise the oldest message the scrape saw is used (so only the
        rendered span is reconciled, and older mail is left alone)."""
        if not seen_ids:
            return 0
        seen = sorted(seen_ids)
        placeholders = ",".join("?" for _ in seen)
        with self._tx() as now:
            if floor is None:
                floor_row = self._conn.execute(
                    f"SELECT MIN({recent_ts()}) AS floor"  # noqa: S608
                    f" FROM messages WHERE message_id IN ({placeholders})",
                    seen,
                ).fetchone()
                floor = floor_row["floor"] if floor_row else None
            if not floor:
                return 0
            self._conn.because("inbox read")
            cursor = self._conn.execute(
                "UPDATE messages SET in_inbox = 0,"  # noqa: S608 -- fixed fragment, bound values
                " inbox_reason = 'reconcile', inbox_changed_at = ?"
                " WHERE account = ? AND source = ?"
                f" AND in_inbox = 1 AND {recent_ts()} >= ?"
                f" AND message_id NOT IN ({placeholders})",
                [now, account, source, floor, *seen],
            )
        return cursor.rowcount

    def reconcile_inbox_from_walk(  # noqa: PLR0913 -- (account, source) key one read; the rest say what it covered
        self,
        account: str,
        source: str,
        seen_thread_ids: set[str],
        floor: str | None = None,
        gone_reason: str = "gone-at-source",
        *,
        observed_at: str | None = None,
    ) -> list[str]:
        """Drop from Bento's inbox any thread of ``source`` for this account that a complete-list walk did not
        see -- it was deleted, archived, or moved aside on the source's own side, so it is gone there (a2795
        A01; a2884; generalized off ``SourceDescriptor.placement`` in a2892). ``seen_thread_ids`` are the full
        thread ids (``<source>:<id>``) the walk enumerated; ``gone_reason`` is the ``inbox_reason`` stamped on a
        swept row (the descriptor's ``placement.gone_reason``).

        ``floor`` (an ISO instant, or None) bounds the sweep to what the walk actually covered: with a
        floor, only a thread whose latest activity is at or after it is eligible -- the walk scrolls the
        recency-ordered list from the top, so it has drawn every row down to the floor, and a thread newer
        than the floor it did not see is genuinely gone, while an older one it never scrolled to is left
        alone. This is what lets a deep walk reach a chat deleted months ago that the shallow top-of-list
        floor never covered, without a bottom-of-list read. None means the walk reached the list's bottom,
        so every unseen thread is eligible. Three guards still keep a live thread from being swept on a walk
        that momentarily missed it: never drop one that is unread, that Scott moved and this walk, begun at
        ``observed_at``, can't speak for (see ``intents``), or that drew a message row in the last ten minutes. A
        chat Scott put away that the walk went past without seeing is confirmed gone. Returns the swept thread ids (the
        caller logs the count and the ids, never message text)."""
        if not seen_thread_ids:
            return []
        seen = sorted(seen_thread_ids)
        placeholders = ",".join("?" for _ in seen)
        cutoff = (datetime.now(UTC) - timedelta(minutes=10)).isoformat()
        floor_clause = ""
        floor_params: list[object] = []
        if floor:
            # Only a thread the walk's depth actually reached (latest activity at or above the floor) is
            # eligible; an older row the walk never scrolled to is never taken for gone (a2884).
            floor_clause = (
                " AND m.thread_id IN (SELECT thread_id FROM messages WHERE source = ?"
                " AND COALESCE(NULLIF(ts_utc, ''), received_at) >= ?)"
            )
            floor_params = [source, floor]
        began = read_began(observed_at)
        with self._tx() as now:
            away = [
                str(r["thread_id"])
                for r in self._conn.execute(
                    "SELECT thread_id FROM messages WHERE account = ? AND source = ? AND in_inbox = 0"
                    " GROUP BY thread_id HAVING MAX(COALESCE(NULLIF(ts_utc, ''), received_at)) >= ?",
                    (account, source, floor or ""),
                )
            ]
            self._confirm_locked(began, REMOVING, set(away) - seen_thread_ids)
            victims = [
                str(r["thread_id"])
                for r in self._conn.execute(
                    "SELECT DISTINCT thread_id FROM messages m"  # noqa: S608 -- fixed fragments, bound values
                    " WHERE m.account = ? AND m.source = ? AND m.in_inbox = 1"
                    f" AND m.thread_id NOT IN ({placeholders})"
                    + floor_clause
                    # keep a thread that is unread, or that drew a new row in the last ten minutes
                    + " AND m.thread_id NOT IN (SELECT thread_id FROM messages"
                    " WHERE source = ? AND (unread = 1"
                    " OR COALESCE(NULLIF(ts_utc, ''), received_at) >= ?))"
                    # keep a thread Scott moved, until a later walk confirms it
                    " AND m.thread_id NOT IN (SELECT value FROM json_each(?))",
                    [
                        account,
                        source,
                        *seen,
                        *floor_params,
                        source,
                        cutoff,
                        json.dumps(sorted(self._held_locked(began, *PLACING))),
                    ],
                ).fetchall()
            ]
            if not victims:
                return []
            vph = ",".join("?" for _ in victims)
            self._conn.because("inbox read")
            self._conn.execute(
                "UPDATE messages SET in_inbox = 0,"  # noqa: S608 -- fixed fragment, bound values
                " inbox_reason = ?, inbox_changed_at = ?"
                f" WHERE account = ? AND source = ? AND in_inbox = 1 AND thread_id IN ({vph})",
                [gone_reason, now, account, source, *victims],
            )
        return victims

    def bring_back_places(
        self,
        account: str,
        source: str,
        seen_thread_ids: set[str],
        bring_back_reason: str,
        observed_at: str | None = None,
    ) -> list[str]:
        """Return to Bento's inbox any chat of ``source`` Bento had archived that is back in the source's own
        list (the ``seen`` set of a list walk): a source moves a chat back to its list when a reply or new
        activity arrives, so its reappearance is the platform's word that it belongs in the inbox again
        -- the placement truth LinkedIn's ``set_linkedin_places`` already follows (a2884; source-generic off
        ``SourceDescriptor.placement`` since a2892). The chat's stored activity time is too coarse to trust for
        this (Messenger renders only a relative age), so presence in the walk is the signal, guarded so neither
        Scott's own archive nor a Bento-local archive that never reached the source (a2893) is undone:

        - only a chat Bento ARCHIVED (``archived_at`` set, and not a message request) is a candidate;
        - only one whose archive actually REACHED the source -- an archive/delete action that landed there --
          because only then did the source ever remove it from its list, so its being back there means the
          source put it back; a local-only archive (no ``done`` action) never left the list and is a2893's to
          replay, not this one's to resurrect;
        - never one Scott moved in Bento that this walk, begun at ``observed_at``, can't speak for (see
          ``intents``), so a fresh archive is not fought.

        ``bring_back_reason`` is the ``inbox_reason`` stamped (the descriptor's ``placement.bring_back_reason``).
        Returns the thread ids brought back (the caller logs the count, never message text)."""
        if not seen_thread_ids:
            return []
        seen = sorted(seen_thread_ids)
        placeholders = ",".join("?" for _ in seen)
        began = read_began(observed_at)
        with self._tx() as now:
            self._confirm_locked(began, ("unarchive",), seen)
            back = [
                str(r["thread_id"])
                for r in self._conn.execute(
                    "SELECT DISTINCT thread_id FROM messages m"  # noqa: S608 -- fixed fragments, bound values
                    " WHERE m.account = ? AND m.source = ? AND m.in_inbox = 0"
                    f" AND m.thread_id IN ({placeholders})"
                    # archived in Bento (not a message request, which is not "archived")
                    " AND m.thread_id IN (SELECT thread_id FROM messages WHERE source = ?"
                    " AND archived_at <> '' AND COALESCE(request, '') = '')"
                    # whose archive actually reached the source -- only then does its being back in the list prove
                    # the source moved it back, rather than a local-only archive that never left (a2893)
                    " AND m.thread_id IN (SELECT thread_id FROM actions"
                    " WHERE action IN ('archive', 'delete') AND landed_at != '' AND landed_at < ?)"
                    # never fight a change Scott just made or that is still on its way
                    " AND m.thread_id NOT IN (SELECT value FROM json_each(?))",
                    [account, source, *seen, source, began, json.dumps(sorted(self._held_locked(began, *PLACING)))],
                ).fetchall()
            ]
            if not back:
                return []
            bph = ",".join("?" for _ in back)
            self._conn.because("inbox read")
            self._conn.execute(
                "UPDATE messages SET in_inbox = 1, archived_at = '',"  # noqa: S608 -- fixed fragment, bound values
                " inbox_reason = ?, inbox_changed_at = ?"
                f" WHERE account = ? AND source = ? AND thread_id IN ({bph})",
                [bring_back_reason, now, account, source, *back],
            )
            self._untrash_returned_chats_locked()
        return back

    def reconcile_messenger_requests(self, account: str, seen: dict[str, str], complete: bool) -> dict[str, object]:
        """Authoritative Messenger message-request reconcile (a2795 M22). ``seen`` maps each conversation's
        full thread id (``messenger:<cid>``) that a /requests/ walk found to its class ('request' for "You may
        know", 'spam' for the Spam tab). Set each seen thread's request class (correcting a row that moved
        between the two tabs), and -- only on a COMPLETE both-tab walk -- CLEAR the request flag on any
        Messenger thread still flagged but no longer in Messenger's Requests (accepted into Chats, or declined),
        so a stale flag can't strand a conversation in the Requests/Spam view forever. A partial walk
        (``complete`` false) only sets, never clears. Returns {set, cleared:[thread ids]}."""
        set_count = 0
        with self._tx():
            for thread_id, cls in seen.items():
                if cls not in ("request", "spam"):
                    continue
                cur = self._conn.execute(
                    "UPDATE messages SET request = ? WHERE account = ? AND source = 'messenger'"
                    " AND thread_id = ? AND request IS NOT ?",
                    (cls, account, thread_id, cls),
                )
                set_count += cur.rowcount
            cleared: list[str] = []
            if complete:
                keep = sorted(seen)
                placeholders = ",".join("?" for _ in keep) if keep else "''"
                cleared = [
                    str(r["thread_id"])
                    for r in self._conn.execute(
                        "SELECT DISTINCT thread_id FROM messages"  # noqa: S608 -- fixed fragments, bound values
                        " WHERE account = ? AND source = 'messenger' AND request != ''"
                        f" AND thread_id NOT IN ({placeholders})",
                        [account, *keep],
                    ).fetchall()
                ]
                if cleared:
                    vph = ",".join("?" for _ in cleared)
                    self._conn.execute(
                        "UPDATE messages SET request = ''"  # noqa: S608 -- fixed fragment, bound values
                        f" WHERE account = ? AND source = 'messenger' AND thread_id IN ({vph})",
                        [account, *cleared],
                    )
        return {"set": set_count, "cleared": cleared}

    def _set_sweep_state(
        self, account: str, source: str, high_water: int, candidate_count: int, candidate_at: str
    ) -> None:
        """Upsert the per-(account, source) A01 sweep state (high-water bar + first-walk candidate). Takes its
        own lock, so never call it while holding ``self._lock`` (it is not reentrant)."""
        with self._tx():
            self._conn.execute(
                "INSERT INTO inbox_sweep_state (account, source, high_water, candidate_count, candidate_at)"
                " VALUES (?, ?, ?, ?, ?)"
                " ON CONFLICT(account, source) DO UPDATE SET high_water = excluded.high_water,"
                " candidate_count = excluded.candidate_count, candidate_at = excluded.candidate_at",
                (account, source, high_water, candidate_count, candidate_at),
            )

    def _do_sweep(  # noqa: PLR0913, PLR0917 -- (account, source) key one sweep; the rest tune one guarded removal
        self,
        account: str,
        source: str,
        seen_thread_ids: set[str],
        new_bar: int,
        floor: str | None = None,
        back: int = 0,
        gone_reason: str = "gone-at-source",
        observed_at: str | None = None,
    ) -> dict[str, object]:
        """Run the A01 sweep (floored by ``floor`` when given), set the high-water bar to ``new_bar`` and clear
        the candidate. ``back`` is how many chats this read already brought back into the inbox. Returns the
        outcome."""
        swept = self.reconcile_inbox_from_walk(
            account, source, seen_thread_ids, floor=floor, gone_reason=gone_reason, observed_at=observed_at
        )  # takes its own lock; must not nest
        self._set_sweep_state(account, source, high_water=new_bar, candidate_count=0, candidate_at="")
        return {"applied": True, "removed": len(swept), "high_water": new_bar, "swept": swept, "back": back}

    def sweep_if_authoritative(  # noqa: PLR0913, PLR0917 -- (account, source) key one sweep; the rest tune its gate
        self,
        account: str,
        source: str,
        seen_thread_ids: set[str],
        floor: str | None = None,
        complete: bool = False,
        margin: int = 5,
        confirm_gap_min: int = 10,
        observed_at: str | None = None,
    ) -> dict[str, object]:
        """Guarded A01 placement sweep from a complete-list walk (walk count = ``len(seen_thread_ids)``), the
        Messenger mechanism generalized off ``SourceDescriptor.placement`` so any source that declares
        ``authoritative_sweep`` drives it (a2884 Messenger; a2892 LinkedIn). First, unless the source names each
        conversation's place itself (``per_thread_places``), bring back any archived chat the walk shows is back in
        the source's list (``bring_back_places``). Then remove the chats gone at the source, under guards. The
        bring-back and gone ``inbox_reason`` stamps come from the descriptor's ``placement``.

        A ``complete`` walk reached the list's bottom, so it is authoritative over the WHOLE list: every unseen
        thread is eligible regardless of age (sweep floor None), and a single honest walk sweeps at once. A
        ``floor`` (the walk's deepest drawn instant) instead bounds a PARTIAL walk's removal to what it covered,
        so a deep walk reaches a chat deleted below the recent window without a bottom-of-list read. Either way a
        single walk is safe to sweep on: only the cross-tab shrink guard applies (refuse a walk below the
        high-water bar minus ``margin``, so a shrunk/second-tab read can't sweep). This is what lets a short
        complete walk drop a chat Scott deleted (a2884, Prime live), and replaced the two-walk candidate wait
        that never let a first walk sweep.

        With neither a floor nor ``complete`` the removal would drop EVERY unseen thread off an unbounded read,
        so the conservative two-walk gate stays: record the first walk as a candidate and sweep only when a
        SECOND walk at least ``confirm_gap_min`` minutes later agrees within ``margin``, so a mis-claimed read
        never empties the inbox. Returns {applied, removed, high_water, back[, swept][, skipped]}."""
        place = SOURCES[source].placement if source in SOURCES else Placement()
        # Not where the source names each conversation's place itself (LinkedIn): its list is whatever a tab last heard,
        # so a tab left open would undo an archive LinkedIn still holds (a2914). ``set_linkedin_places`` does it there.
        back = (
            0
            if place.per_thread_places
            else len(
                self.bring_back_places(
                    account, source, seen_thread_ids, place.bring_back_reason, observed_at=observed_at
                )
            )
        )  # takes its own lock; must not nest
        gone_reason = place.gone_reason
        count = len(seen_thread_ids)
        now = datetime.now(UTC)
        with self._lock:
            row = self._conn.execute(
                "SELECT high_water, candidate_count, candidate_at FROM inbox_sweep_state"
                " WHERE account = ? AND source = ?",
                (account, source),
            ).fetchone()
        high = int(row["high_water"]) if row else 0
        cand = int(row["candidate_count"]) if row else 0
        cand_at = str(row["candidate_at"]) if row else ""
        if complete or floor is not None:
            if high > 0 and count < high - margin:
                return {"applied": False, "removed": 0, "high_water": high, "skipped": "below high-water", "back": back}
            # A complete walk saw the whole list -> no age bound; a partial walk is bounded by its floor.
            sweep_floor = None if complete else floor
            return self._do_sweep(
                account,
                source,
                seen_thread_ids,
                max(high, count),
                floor=sweep_floor,
                back=back,
                gone_reason=gone_reason,
                observed_at=observed_at,
            )
        if high > 0:
            if count < high - margin:
                return {"applied": False, "removed": 0, "high_water": high, "skipped": "below high-water", "back": back}
            return self._do_sweep(
                account,
                source,
                seen_thread_ids,
                max(high, count),
                back=back,
                gone_reason=gone_reason,
                observed_at=observed_at,
            )
        gap_ok = bool(cand_at) and (now - datetime.fromisoformat(cand_at)) >= timedelta(minutes=confirm_gap_min)
        if cand and gap_ok and abs(count - cand) <= margin:
            return self._do_sweep(
                account,
                source,
                seen_thread_ids,
                max(cand, count),
                back=back,
                gone_reason=gone_reason,
                observed_at=observed_at,
            )
        if not cand or gap_ok:
            # No candidate yet, or a stale candidate that this walk disagrees with -> (re)start the candidate.
            self._set_sweep_state(account, source, high_water=0, candidate_count=count, candidate_at=now.isoformat())
        return {
            "applied": False,
            "removed": 0,
            "high_water": 0,
            "skipped": "awaiting a second agreeing walk",
            "back": back,
        }

    def _mail_since_archive_locked(self, message_ids: set[str]) -> set[str]:
        """The Gmail threads whose archive hasn't landed and that hold one of ``message_ids``, which Gmail's inbox
        lists, filed after Scott pressed it. His own reply is no news. The caller holds the lock."""
        rows = self._conn.execute(
            "SELECT m.message_id, m.thread_id, m.account, m.from_address, m.to_line, MAX(a.created_at) AS pressed"
            " FROM actions a JOIN messages m ON m.thread_id = a.thread_id WHERE a.state IN ('queued', 'sent')"
            " AND a.action = 'archive' AND a.thread_id LIKE 'gmail:%' GROUP BY m.message_id"
        ).fetchall()
        back: set[str] = set()
        for row in rows:
            sender, account = str(row["from_address"]), str(row["account"])
            own = sender.casefold() == account.casefold()
            filed = gmail_filed_at(str(row["message_id"]))
            if (
                str(row["message_id"]) in message_ids
                and filed is not None
                and filed > datetime.fromisoformat(str(row["pressed"]))
                and (not own or is_self_addressed("gmail", sender, account, str(row["to_line"])))
            ):
                back.add(str(row["thread_id"]))
        return back

    def _mail_since_removal_locked(self, message_ids: set[str], threads: set[str]) -> set[str]:
        """Those of ``message_ids`` that came into one of these Gmail ``threads`` after Scott archived, deleted or
        reported it, so the change never touched them and Gmail's inbox read is right about them (a2938). None while
        a change is still on its way: it takes every message there when it goes out. After that, a message is later
        if Gmail filed it after the press and didn't show it when the change was made. For a change that reported no
        messages, only one filed after the report counts. The caller holds the lock."""
        later: set[str] = set()
        for thread_id in sorted(threads):
            since = datetime.min.replace(tzinfo=UTC)
            taken: set[str] = set()
            removals = self._conn.execute(
                "SELECT id, state, created_at, updated_at FROM actions WHERE thread_id = ?"
                " AND action IN ('archive', 'trash', 'spam') AND state IN ('queued', 'sent', 'done')"
                " AND result != 'superseded'",
                (thread_id,),
            ).fetchall()
            if any(str(row["state"]) != "done" for row in removals):
                continue
            for row in removals:
                shown = self._conn.execute(
                    "SELECT labels_before FROM action_attempts WHERE action_id = ? AND labels_before != ''",
                    (row["id"],),
                ).fetchall()
                taken.update(f"gmail:{hex_id}" for tried in shown for hex_id in json.loads(tried["labels_before"]))
                since = max(since, datetime.fromisoformat(str(row["created_at" if shown else "updated_at"])))
            for row in self._conn.execute("SELECT message_id FROM messages WHERE thread_id = ?", (thread_id,)):
                message_id = str(row["message_id"])
                filed = gmail_filed_at(message_id)
                if message_id in message_ids and message_id not in taken and filed is not None and filed > since:
                    later.add(message_id)
        return later

    def set_inbox_truth(  # noqa: PLR0913 -- orthogonal truth-pass dimensions (floor/remove/unfloored_adds), each distinct
        self,
        account: str,
        source: str,
        seen_ids: set[str],
        floor: str | None = None,
        *,
        remove: bool = True,
        unfloored_adds: bool = False,
        observed_at: str | None = None,
    ) -> tuple[int, int]:
        """Authoritative inbox membership from a #search/in:inbox page-through. Within the window
        ``floor``, the seen ids are inbox mail: set exactly those rows to in_inbox=1. When ``remove``
        is True (the full paged pass, which reached the window edge), ALSO set every OTHER in-window
        row to 0 -- the seen set is then the whole inbox. When ``remove`` is False (the quick, add-only
        first-page pass for freshness between full passes), only ADD: new mail shows at once and nothing
        is archived off a partial read. This is the only place membership is set to 1 -- no scrape view
        is ever trusted, because Gmail's URL hash leads the rendered list. An empty set is a no-op (a
        failed sweep must never empty the inbox). Returns (added, removed). ``floor`` is required.

        ``unfloored_adds`` lifts the age floor on the ADD arm only (removal stays floored): for a read that
        is Gmail's own Inbox-FOLDER (fd) listing, the authoritative label index, a listed thread is in the
        inbox however old it is, so an archived thread last touched before the sync window is still restored
        (a2876). A rendered #inbox view keeps the floor -- that path restores through restore_inbox_from_view.

        The id namespace is keyed on ``source`` (``gmail:``/``slack:``), so this serves Slack too: on
        Slack there is no external archive, so inbox membership is defined here from the account's
        "to:me" window set. Archiving is Bento-local (``archived_at``): a Slack row is re-added only when
        it was never archived (``archived_at=''``) OR it is newer than the conversation's archive stamp
        -- so a new message brings an archived conversation back (Gmail semantics) but an archived one
        with no new activity stays out. Google Messages lists its whole inbox, so there a chat it had archived too
        and lists again was moved back on the phone, and comes back as well (a3009). Gmail keeps the
        ``inbox_reason`` guard (its archive lives in Gmail, so a ``user:archive`` row must not be re-added by a
        truth pass).

        A conversation Scott moved in Bento stays where he put it until a pass begun after the move landed shows the
        same (see ``intents``). ``observed_at`` is when this one began."""
        if not seen_ids:
            return (0, 0)
        if not floor:
            return (0, 0)
        # Read the source's placement facts off the descriptor, never its name (a2892): archive_is_local
        # (gmail alone keeps its archive at the source), dom_list (a whole-drawn-list source adds un-floored),
        # and server_view_restore (gmail alone vouches from its own Inbox view).
        desc = SOURCES.get(source)
        archive_is_local = desc.archive_is_local if desc else False
        place = desc.placement if desc else Placement()
        seen = {f"{source}:{i.split(':', 1)[1]}" if ":" in i else f"{source}:{i}" for i in seen_ids}
        began = read_began(observed_at)
        with self._tx() as now:
            self._conn.because("inbox read")
            self._conn.execute("CREATE TEMP TABLE IF NOT EXISTS _inbox_truth (mid TEXT PRIMARY KEY)")
            self._conn.execute("DELETE FROM _inbox_truth")
            self._conn.executemany("INSERT OR IGNORE INTO _inbox_truth (mid) VALUES (?)", [(m,) for m in seen])
            # Archive guard. Slack / Messages / Messenger / LinkedIn: Bento-local archive -- re-add only
            # rows never archived or newer than their conversation's archive stamp, so a new message
            # resurrects the conversation. Gmail: don't resurrect a row the user archived/trashed in Bento
            # (inbox_reason 'user:…') WHILE Bento is still trying to make that archive stick in Gmail.
            if archive_is_local:
                archive_guard = (
                    " AND (archived_at = '' OR COALESCE(NULLIF(ts_utc, ''), received_at) > archived_at"
                    " OR thread_id IN (SELECT value FROM json_each(?)))"
                )
            else:
                # Gmail: a 'user:%' row is normally kept out so a truth pass never undoes Scott's own
                # archive. But a confirmed, complete in:inbox pass IS Gmail's inbox truth: once that
                # archive no longer holds (see ``intents``) and the pass began after it, a
                # thread Gmail KEEPS listing has beaten Bento's stale archive -- let Gmail win and re-add
                # it (a2800). ``leaving`` below also stops a message of a just-archived thread Bento had
                # not seen yet, which arrives as a new row with no 'user:' reason. Mail that reached Gmail
                # after the archive is not part of it, and comes in at once (``later``, a2938).
                archive_guard = " AND (inbox_reason IS NULL OR inbox_reason NOT LIKE 'user:%' OR inbox_changed_at < ?)"
            if not archive_is_local:
                self._cancel_overtaken_archives_locked(sorted(self._mail_since_archive_locked(seen)), now)
            # Only a non-local archive (Gmail) must be made to stick at the source, so only there does an
            # in-flight archive/trash/spam hold a just-archived row out of a truth re-add.
            held = self._held_locked(began, *PLACING)
            leaving = {tid for tid, action in held.items() if action in REMOVING and not archive_is_local}
            later = self._mail_since_removal_locked(seen, leaving)
            shows_removals = remove and (place.dom_list or not archive_is_local)
            self._confirm_places_locked(began, account, source, floor if shows_removals else "", later)
            held = self._held_locked(began, *PLACING)
            # One he moved back since is in the inbox already, unless it left again after that was confirmed: then a
            # read from before says nothing. His archive of a chat kept in Bento has a guard of its own, above.
            leaving = {tid for tid, action in held.items() if action == "unarchive" or not archive_is_local}
            # Messenger's and LinkedIn's moves back are told by their own walks (see ``sweep_if_authoritative``).
            lists_inbox = place.dom_list and not place.authoritative_sweep
            moved_back = self._put_away_there_locked(began, source) if lists_inbox else set()
            leaving |= self._put_away_since_locked(began, source) if lists_inbox else set()
            # A DOM-scraped chat (Messages/Messenger/LinkedIn) posts its WHOLE drawn conversation list as
            # the seen set, so a conversation still listed is in the inbox however old it is -- the age
            # floor must NOT drop it (that left old-but-listed threads out). The floor still gates REMOVAL
            # below, so a virtualised old row is never swept. Gmail/Slack page a windowed search, so their
            # ADD stays floored -- UNLESS ``unfloored_adds``: Gmail's own Inbox-FOLDER (fd) listing is the
            # authoritative label index for what is in the inbox right now, so a thread it lists is in the
            # inbox however old it is (a thread last touched before the window, a2876). Removal stays floored.
            add_floored = not place.dom_list and not unfloored_adds
            added = self._conn.execute(
                "UPDATE messages SET in_inbox = 1,"  # noqa: S608 -- fixed fragments, bound values
                " inbox_reason = 'inbox-truth', inbox_changed_at = ?"
                " WHERE account = ? AND source = ? AND in_inbox = 0"
                + (f" AND {recent_ts()} >= ?" if add_floored else "")
                + archive_guard
                + " AND message_id IN (SELECT mid FROM _inbox_truth)"
                " AND (thread_id NOT IN (SELECT value FROM json_each(?))"
                " OR message_id IN (SELECT value FROM json_each(?)))",
                [
                    *(now, account, source, *([floor] if add_floored else [])),
                    json.dumps(sorted(moved_back)) if archive_is_local else began,
                    *(json.dumps(sorted(leaving)), json.dumps(sorted(later))),
                ],
            ).rowcount
            if archive_is_local:
                self._cancel_overtaken_archives_locked(self._chats_back_before_archive_locked(), now)
            if place.dom_list:
                # A chat back in the inbox is archived no more. Left on it, the old stamp would hide the chat for good
                # once a read missed it, as its list line's rough time can come to read as before the archive (a2931).
                # Not Slack, which is read message by message: what was archived there stays so beside a new message.
                self._conn.execute(
                    "UPDATE messages SET archived_at = '' WHERE account = ?1 AND source = ?2 AND archived_at <> ''"
                    " AND thread_id IN (SELECT thread_id FROM messages"
                    " WHERE account = ?1 AND source = ?2 AND in_inbox = 1)",
                    (account, source),
                )
            # A thread Gmail's Inbox VIEW vouched for recently (inbox_reason 'inbox-view') is NOT swept
            # out by the in:inbox SEARCH: Gmail's search index can lag its own label view, so the search
            # is not the whole inbox and must not drop a thread the view still shows (a2862). Gmail only;
            # the other sources have no such view and keep the old behaviour untouched.
            vouch_clause = ""
            vouch_params: list[object] = []
            if place.server_view_restore:
                vouch_clause = " AND NOT (inbox_reason = 'inbox-view' AND inbox_changed_at >= ?)"
                vouch_params = [(datetime.now(UTC) - _INBOX_VIEW_VOUCH).isoformat()]
            removed = 0
            if remove:
                removed = self._conn.execute(
                    "UPDATE messages SET in_inbox = 0,"  # noqa: S608 -- fixed fragments, bound values
                    " inbox_reason = 'inbox-truth', inbox_changed_at = ?"
                    " WHERE account = ? AND source = ? AND in_inbox = 1"
                    f" AND {recent_ts()} >= ?"
                    " AND message_id NOT IN (SELECT mid FROM _inbox_truth)"
                    # A note-to-self / self-DM is in the inbox on its own identity, not because a sweep
                    # saw it (Slack's "to:me" union never matches a self-DM), so it must never be swept
                    # out. Scott still archives it the normal way (that sets in_inbox=0 directly). (a2813)
                    f" AND NOT {_CHAT_SELF_ROW}"
                    + vouch_clause
                    + " AND thread_id NOT IN (SELECT value FROM json_each(?))",
                    [now, account, source, floor, *vouch_params, json.dumps(sorted(held))],
                ).rowcount
            # Strip inbox-only labels from every non-inbox row, any age: Scott's four action labels
            # (@Action/@Waiting/@Read/@FYI, his inbox-only rule) and every inbox category (the tabs,
            # Primary and Purchases included). category-truth only (un)links in-inbox rows, and the sweep
            # re-scrapes just a thread's latest row, so a stale category stranded on an older, now-out-of-
            # inbox message would otherwise keep the whole thread on the wrong tab even after Gmail moved
            # it (a2800).
            strip_paths = (*ACTION_LABEL_PATHS, *CATEGORY_PATHS)
            strip_ph = ",".join("?" for _ in strip_paths)
            self._conn.execute(
                "DELETE FROM message_labels WHERE label_id IN"  # noqa: S608 -- bound values
                f" (SELECT id FROM labels WHERE path IN ({strip_ph}))"
                " AND message_id IN (SELECT message_id FROM messages"
                " WHERE account = ? AND source = ? AND in_inbox = 0)"
                # Undo may still bring this one back, tab and all; a later read strips it.
                " AND message_id NOT IN (SELECT message_id FROM messages"
                f" WHERE thread_id IN {_UNDO_OFFERED})",
                (*strip_paths, account, source, now),
            )
            self._conn.execute("DELETE FROM _inbox_truth")
            if archive_is_local:
                self._untrash_returned_chats_locked()
        return (added, removed)

    def _confirm_places_locked(self, began: str, account: str, source: str, floor: str, later: set[str]) -> None:
        """Settle what the inbox read in ``_inbox_truth`` confirms: a move back to the inbox by a conversation it
        lists, and, when ``floor`` says the read was complete down to there, an archive, delete or spam report by one
        it doesn't. Mail that came in since (``later``) says nothing about those. The caller holds the lock."""
        listed = {
            str(row["thread_id"])
            for row in self._conn.execute(
                "SELECT DISTINCT thread_id FROM messages WHERE message_id IN (SELECT mid FROM _inbox_truth)"
                " AND message_id NOT IN (SELECT value FROM json_each(?))",
                (json.dumps(sorted(later)),),
            )
        }
        self._confirm_locked(began, ("unarchive",), listed)
        if floor:
            covered = self._conn.execute(
                "SELECT DISTINCT thread_id FROM messages WHERE account = ? AND source = ?"
                " AND COALESCE(NULLIF(ts_utc, ''), received_at) >= ?",
                (account, source, floor),
            )
            self._confirm_locked(began, REMOVING, {str(row["thread_id"]) for row in covered} - listed)

    def restore_inbox_from_view(
        self,
        account: str,
        source: str,
        thread_ids: set[str],
        floor: str | None,
        message_ids: set[str] | None = None,
    ) -> int:
        """Gmail's own Inbox VIEW (a confirmed #inbox / #category render Scott is looking at) lists these
        threads, so they ARE in Gmail's inbox -- even when the in:inbox SEARCH page-through that feeds
        set_inbox_truth omits them, which Gmail's search index does when it lags its own label view (seen
        live: Gmail's Inbox showed a thread that an `in:inbox` search would not return, leaving a thread
        Bento had archived but Gmail never actually archived stranded out of Bento's inbox for good, a2862).

        A row is matched by EITHER the current thread id the view reports OR a stored MESSAGE id the view
        reports. Gmail re-keys a thread's id when it is relabelled, so the id a fresh render carries can
        differ from the one Bento stored against the archived row -- a single-message thread's stored row
        is keyed by that message id, and matching only on the re-keyed thread id missed it, leaving the
        thread stranded forever (a2876). The message id is stable across a re-key, so it is the reliable
        link back to the stored row; the thread-id arm still catches multi-message threads the view lists.

        ADD-ONLY and GMAIL-ONLY: bring back a stored row the view lists and that Bento has out of the inbox,
        UNLESS Scott's own archive/trash still holds (see ``intents``), so a view read that predates his archive can
        never undo it. When a page was drawn isn't known, only when it was looked at, so this read always counts as
        an unstamped one. A thread
        still shown keeps its 'inbox-view' vouch fresh so the SEARCH sweep's removal arm leaves it be (see
        set_inbox_truth). It NEVER removes: a rendered view is not a complete paged read, so it can only
        vouch for what it shows -- removal stays the search's job. ``floor`` bounds it to the sync window, as
        the truth passes are; a non-Gmail source, no floor, or neither a thread nor a message id is a no-op.
        Returns the count restored."""
        threads = sorted(thread_ids or set())
        mids = sorted(message_ids or set())
        desc = SOURCES.get(source)
        if desc is None or not desc.placement.server_view_restore or not floor or (not threads and not mids):
            return 0
        # Match a stored row by the thread id the view reports OR by a message id it reports; the latter
        # survives Gmail's re-key of a thread id, so the archived row stays reachable (a2876).
        match_parts: list[str] = []
        match_params: list[object] = []
        if threads:
            match_parts.append("thread_id IN (" + ",".join("?" for _ in threads) + ")")
            match_params.extend(threads)
        if mids:
            match_parts.append("message_id IN (" + ",".join("?" for _ in mids) + ")")
            match_params.extend(mids)
        match_sql = "(" + " OR ".join(match_parts) + ")"
        # Refresh a still-shown vouch only once it is half-stale, so a continuously-shown thread stays safe
        # from the search's removal arm without bumping inbox_changed_at (and re-sending the thread down the
        # change feed) on every scrape.
        refresh_before = (datetime.now(UTC) - _INBOX_VIEW_VOUCH / 2).isoformat()
        with self._tx() as now:
            self._conn.because("inbox view")
            began = read_began(None)
            held = self._held_locked(began, *PLACING)
            leaving = json.dumps(sorted(held))
            self._conn.execute(
                "UPDATE messages SET inbox_changed_at = ?"  # noqa: S608 -- fixed fragments, bound values
                " WHERE account = ? AND source = 'gmail' AND in_inbox = 1 AND inbox_reason = 'inbox-view'"
                f" AND {match_sql} AND inbox_changed_at < ?",
                [now, account, *match_params, refresh_before],
            )
            return self._conn.execute(
                "UPDATE messages SET in_inbox = 1,"  # noqa: S608 -- fixed fragments, bound values
                " inbox_reason = 'inbox-view', inbox_changed_at = ?"
                " WHERE account = ? AND source = 'gmail' AND in_inbox = 0"
                f" AND {match_sql}"
                # Window on the shared recency predicate (a2864), so an unsourced Gmail row -- timeless, never
                # recent anywhere else -- is not force-revived into the inbox by a view render either.
                f" AND {recent_ts()} >= ?"
                # Only ever revive a row the inbox lost to a decision the view can now correct: Scott's own
                # archive/trash that Gmail may never have applied, or a search pass that dropped it. NEVER a
                # brand-new or never-placed row (inbox-scrape/self-*/''): new mail still defaults OUT and
                # waits for the in:inbox truth, so a stale render can't push fresh mail into the inbox.
                " AND inbox_reason IN ('user:archive', 'user:trash', 'inbox-truth')"
                # Don't fight Scott's own archive/trash while it is fresh or still on its way to Gmail.
                " AND (inbox_reason NOT LIKE 'user:%'"
                " OR inbox_changed_at < ?)"
                " AND thread_id NOT IN (SELECT value FROM json_each(?))",
                [now, account, *match_params, floor, began, leaving],
            ).rowcount

    def set_linkedin_places(
        self, account: str, places: dict[str, str], observed_at: str | None = None
    ) -> tuple[int, int]:
        """Follow where LinkedIn keeps each conversation: ``places`` is {thread_id: "inbox" or "away"} for those
        LinkedIn itself just named. One archived there leaves the inbox, stamped like an archive in Bento so
        that only a newer message or LinkedIn's own word brings it back; one moved back there returns. A change
        Scott made in Bento wins until LinkedIn, in what the tab heard from ``observed_at`` on, says the same (see
        ``intents``). A Sponsored InMail follows LinkedIn's placement like any other conversation
        (a2883, undoing a2820's ad force-out). Returns (threads put back, threads put away)."""
        moved = {"inbox": 0, "away": 0}
        now = datetime.now(UTC).isoformat()
        with self._lock:
            self._conn.because("inbox read")
            began = read_began(observed_at)
            self._confirm_locked(began, REMOVING, {tid for tid, place in places.items() if place == "away"})
            self._confirm_locked(began, ("unarchive",), {tid for tid, place in places.items() if place == "inbox"})
            held = self._held_locked(began, *PLACING)
            for thread_id, place in places.items():
                here = self._conn.execute(
                    "SELECT MAX(in_inbox) AS inside, MIN(in_inbox) AS whole"
                    " FROM messages WHERE thread_id = ? AND account = ? AND source = 'linkedin'",
                    (thread_id, account),
                ).fetchone()
                # In the inbox means every row is: a new message lands out of it (label-ingest) and must follow
                # LinkedIn's word in, whether or not the thread was ever archived.
                settled = not here["inside"] if place == "away" else bool(here["whole"])
                if here["inside"] is None or settled:
                    continue
                if thread_id in held:
                    continue
                self._conn.execute(
                    "UPDATE messages SET in_inbox = ?, archived_at = ?, inbox_reason = ?, inbox_changed_at = ?"
                    " WHERE thread_id = ? AND account = ? AND source = 'linkedin'",
                    (
                        int(place == "inbox"),
                        "" if place == "inbox" else now,
                        f"linkedin:{place}",
                        now,
                        thread_id,
                        account,
                    ),
                )
                moved[place] += 1
            self._conn.commit()
        return moved["inbox"], moved["away"]

    def set_slack_unread(self, rows: list[tuple[str, bool]], observed_at: str | None = None) -> tuple[int, int]:
        """Slack read-state from its own sidebar (the only source that knows it; the read-only web API
        does not expose unread on Enterprise Grid). ``rows`` is each sidebar conversation the scrape saw
        as ``(conversation_id, is_unread)``. For each, set/clear ``unread`` on every message of the
        matching Bento thread -- ``slack:<conversation_id>`` -- so the thread row's ``MAX(unread)`` lights
        the dot like the other sources. Keyed on the globally-unique conversation id, so the grid-vs-team
        account id mismatch does not matter, and ONLY conversations the sidebar listed are touched (a
        conversation scrolled out of view keeps its last-known state rather than being wrongly cleared).
        A DM / group DM maps to one thread; a channel's thread rows are keyed by root ts, not the channel
        id, so a channel sidebar entry simply matches nothing. Returns (lit, cleared).

        A mark made in Bento wins until the sidebar, in a read begun at ``observed_at`` after Slack had it, shows the
        same (see ``intents``): it can lag Slack's own state by half a minute, and flipped the mark back (a2984). But a
        message that came in since he read the chat is news that his mark says nothing about."""
        want_by_tid = [(f"slack:{cid}", 1 if is_unread else 0) for cid, is_unread in rows if cid]
        if not want_by_tid:
            return (0, 0)
        lit = cleared = 0
        with self._tx():
            # A temp table joined into two set-based UPDATEs (one to light, one to clear), so a large
            # sidebar is a couple of statements, not one per conversation -- the same idiom set_inbox_truth
            # uses, and with no dynamic SQL.
            self._conn.because("slack sidebar read")
            self._conn.execute("CREATE TEMP TABLE IF NOT EXISTS _slack_unread (tid TEXT PRIMARY KEY, want INTEGER)")
            self._conn.executemany("INSERT OR REPLACE INTO _slack_unread (tid, want) VALUES (?, ?)", want_by_tid)
            began = read_began(observed_at)
            want_by_id = dict(want_by_tid)
            self._confirm_locked(began, ("unread",), {tid for tid, want in want_by_tid if want})
            self._confirm_locked(began, ("read",), {tid for tid, want in want_by_tid if not want})
            marked = {
                tid
                for tid, action in self._held_locked(began, *MARKING).items()
                if tid in want_by_id and not (action == "read" and self._slack_news_since_read_locked(tid))
            }
            self._conn.execute(
                "DELETE FROM _slack_unread WHERE tid IN (SELECT value FROM json_each(?))",
                (json.dumps(sorted(marked)),),
            )
            lit = self._conn.execute(
                "UPDATE messages SET unread = 1 WHERE source = 'slack' AND unread <> 1"
                " AND thread_id IN (SELECT tid FROM _slack_unread WHERE want = 1)"
            ).rowcount
            cleared = self._conn.execute(
                "UPDATE messages SET unread = 0 WHERE source = 'slack' AND unread <> 0"
                " AND thread_id IN (SELECT tid FROM _slack_unread WHERE want = 0)"
            ).rowcount
            self._conn.execute("DELETE FROM _slack_unread")
        return (lit, cleared)

    def _slack_news_since_read_locked(self, thread_id: str) -> bool:
        """Whether someone wrote in this Slack conversation after Scott's latest read mark on it. The caller holds the
        lock."""
        row = self._conn.execute(
            "SELECT 1 FROM messages WHERE thread_id = ?1 AND from_address != 'self' AND ts_utc >"
            " (SELECT MAX(created_at) FROM actions WHERE thread_id = ?1 AND action = 'read'"
            " AND state NOT IN ('undone', 'failed')) LIMIT 1",
            (thread_id,),
        ).fetchone()
        return row is not None

    def set_category_truth(
        self,
        account: str,
        source: str,
        category_path: str,
        seen_ids: set[str],
        floor: str | None = None,
    ) -> tuple[int, int]:
        """Authoritative membership of ONE inbox category (Category/Promotions, ...) from a COMPLETE
        #search/category:X in:inbox page-through. Within the window ``floor``, link exactly the seen
        inbox rows to the category label and unlink every OTHER in-window inbox row from it. Categories
        are reserved labels Scott never assigns by hand, so this is safe to own fully. Unlike the inbox,
        an EMPTY confirmed set is legitimate (a category with no mail) and clears the category. Returns
        (added, removed). The caller gates on complete:true; floor is required."""
        if not floor:
            return (0, 0)
        label_id = self.label_id_by_path(category_path)
        if label_id is None:
            return (0, 0)
        seen = {f"gmail:{i.split(':', 1)[1]}" if ":" in i else f"gmail:{i}" for i in seen_ids}
        with self._tx():
            self._conn.because("category read")
            self._conn.execute("CREATE TEMP TABLE IF NOT EXISTS _cat_truth (mid TEXT PRIMARY KEY)")
            self._conn.execute("DELETE FROM _cat_truth")
            if seen:
                self._conn.executemany("INSERT OR IGNORE INTO _cat_truth (mid) VALUES (?)", [(m,) for m in seen])
            added = self._conn.execute(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id)"  # noqa: S608 -- recent_ts() is a fixed column/prefix fragment; every value is bound as a ? parameter
                " SELECT m.message_id, ? FROM messages m"
                " WHERE m.account = ? AND m.source = ? AND m.in_inbox = 1"
                f" AND {recent_ts('m.')} >= ?"
                " AND m.message_id IN (SELECT mid FROM _cat_truth)",
                [label_id, account, source, floor],
            ).rowcount
            removed = self._conn.execute(
                "DELETE FROM message_labels WHERE label_id = ? AND message_id IN ("  # noqa: S608 -- recent_ts() is a fixed column/prefix fragment; every value is bound as a ? parameter
                " SELECT m.message_id FROM messages m"
                " WHERE m.account = ? AND m.source = ? AND m.in_inbox = 1"
                f" AND {recent_ts('m.')} >= ?"
                " AND m.message_id NOT IN (SELECT mid FROM _cat_truth))",
                [label_id, account, source, floor],
            ).rowcount
            self._conn.execute("DELETE FROM _cat_truth")
        return (added, removed)

    def set_label_truth(  # noqa: PLR0913 -- (account, source) key one read; the rest say what it covered
        self,
        account: str,
        source: str,
        label_path: str,
        seen_ids: set[str],
        floor: str | None = None,
        *,
        observed_at: str | None = None,
    ) -> tuple[int, int]:
        """Authoritative membership of ONE user label from a COMPLETE #search/label:"X" page-through
        (search box confirmed). Within the window ``floor``, link exactly the seen rows to the label
        and unlink every OTHER in-window row of this account from it. Unlike categories this is not
        inbox-bound (a label lives on any mail). Guarded to a GMAIL-SOURCED, non-reserved label so it
        never disturbs reserved folder/category labels or manual Bento-only labels. An empty confirmed
        set clears the label (a label with no mail in the window). A thread whose labels Scott
        changed in Bento is left alone until Gmail confirms it (see ``intents``): a page-through is long, and may
        have begun, at ``observed_at``, before the change (a2828). One label can't confirm a change of several.
        Returns (added, removed)."""
        if not floor:
            return (0, 0)
        if label_path in RESERVED_LABEL_PATHS:
            return (0, 0)
        label_id = self.label_id_by_path(label_path)
        if label_id is None:
            return (0, 0)
        seen = {f"gmail:{i.split(':', 1)[1]}" if ":" in i else f"gmail:{i}" for i in seen_ids}
        with self._tx():
            # Only own a label that is actually gmail-sourced; a manual Bento-only label is never swept.
            sourced = self._conn.execute(
                "SELECT 1 FROM label_sources WHERE label_id = ? AND source = ?", (label_id, source)
            ).fetchone()
            if sourced is None:
                return (0, 0)
            self._conn.because("label read")
            self._conn.execute("CREATE TEMP TABLE IF NOT EXISTS _label_truth (mid TEXT PRIMARY KEY)")
            self._conn.execute("DELETE FROM _label_truth")
            changing = json.dumps(sorted(self._held_locked(read_began(observed_at), *LABELLING)))
            if seen:
                self._conn.executemany("INSERT OR IGNORE INTO _label_truth (mid) VALUES (?)", [(m,) for m in seen])
            added = self._conn.execute(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id)"  # noqa: S608 -- recent_ts() is a fixed column/prefix fragment; every value is bound as a ? parameter
                " SELECT m.message_id, ? FROM messages m"
                " WHERE m.account = ? AND m.source = ?"
                f" AND {recent_ts('m.')} >= ?"
                " AND m.message_id IN (SELECT mid FROM _label_truth)"
                " AND m.thread_id NOT IN (SELECT value FROM json_each(?))",
                [label_id, account, source, floor, changing],
            ).rowcount
            removed = self._conn.execute(
                "DELETE FROM message_labels WHERE label_id = ? AND message_id IN ("  # noqa: S608 -- recent_ts() is a fixed column/prefix fragment; every value is bound as a ? parameter
                " SELECT m.message_id FROM messages m"
                " WHERE m.account = ? AND m.source = ?"
                f" AND {recent_ts('m.')} >= ?"
                " AND m.message_id NOT IN (SELECT mid FROM _label_truth)"
                " AND m.thread_id NOT IN (SELECT value FROM json_each(?)))",
                [label_id, account, source, floor, changing],
            ).rowcount
            self._conn.execute("DELETE FROM _label_truth")
        return (added, removed)

    def count_primary_unread(self, account: str, source: str = "gmail", since: str | None = None) -> int:
        """Gmail's Inbox nav badge: unread CONVERSATIONS in Primary. A thread is on Primary when it
        carries the explicit Category/Primary marker OR carries none of the non-primary TAB categories
        (Gmail shows a message under every tab it is marked for, so a Primary-marked thread counts even
        if it is also on another tab). It counts when it is in the inbox, within the window, has an
        unread message, is not snoozed, and meets that Primary rule."""
        tab_paths = [CATEGORY_LABEL_PATHS[t] for t in NON_PRIMARY_CATEGORY_TOKENS]
        tab_ids = [lid for lid in (self.label_id_by_path(p) for p in tab_paths) if lid is not None]
        primary_id = self.label_id_by_path(CATEGORY_LABEL_PATHS["primary"])
        with self._lock:
            params: list[object] = [account, source]
            clause = ""
            if since:
                clause = f" AND {recent_ts('m.')} >= ?"
                params.append(since)
            primary_clause = ""
            if tab_ids:
                tab_ph = ",".join("?" for _ in tab_ids)
                carries_tab = (
                    "m.thread_id IN (SELECT DISTINCT m2.thread_id FROM messages m2"  # noqa: S608 -- bound values
                    " JOIN message_labels ml ON ml.message_id = m2.message_id"
                    f" WHERE m2.account = ? AND ml.label_id IN ({tab_ph}))"
                )
                if primary_id is not None:
                    # On Primary = carries the explicit Primary marker, OR carries no tab category.
                    primary_clause = (
                        " AND (m.thread_id IN (SELECT DISTINCT m3.thread_id FROM messages m3"  # noqa: S608 -- bound values
                        " JOIN message_labels ml3 ON ml3.message_id = m3.message_id"
                        " WHERE m3.account = ? AND ml3.label_id = ?)"
                        f" OR NOT ({carries_tab}))"
                    )
                    params.extend([account, primary_id, account, *tab_ids])
                else:
                    primary_clause = f" AND NOT ({carries_tab})"
                    params.extend([account, *tab_ids])
            row = self._conn.execute(
                "SELECT COUNT(DISTINCT m.thread_id) FROM messages m"  # noqa: S608
                " WHERE m.account = ? AND m.source = ? AND m.in_inbox = 1 AND m.unread = 1"
                f" AND m.thread_id NOT IN {_SNOOZED_NOW}" + clause + primary_clause,
                params,
            ).fetchone()
        return int(row[0]) if row else 0

    def list_threads(  # noqa: PLR0913, PLR0917 -- list_threads filter facets (account/folder/label/category/page) are distinct params
        self,
        limit: int = 200,
        source: str | None = None,
        label_id: int | None = None,
        inbox_only: bool = False,
        since: str | None = None,
        accounts: list[str] | None = None,
        view: str = "",
    ) -> list[ThreadRow]:
        """The inbox list: one row per thread, its latest message's fields, newest
        first. ``limit`` is clamped to a sane range so a caller can't ask for the moon.
        Pass ``source`` ("gmail"/"slack") to list only that connector's threads,
        ``label_id`` to list only threads with a message carrying that label,
        ``inbox_only`` to list only threads with a message in the inbox, ``since`` (an ISO
        timestamp) to list only threads whose latest message is at or after it (the sync
        window, which a LinkedIn conversation in the inbox is let off), or ``accounts`` to list
        only threads belonging to one of those accounts (the
        per-account and All-inboxes views). A snoozed thread is left out of the inbox until it is
        due. ``view`` "archived" lists threads out of the inbox that are not (wholly, for mail) in Trash, Spam or
        Snoozed: what was archived, on any platform. An empty ``accounts`` list yields nothing."""
        if accounts is not None and not accounts:
            return []
        limit = max(1, min(limit, 1000))
        params: list[object] = []
        clauses = ""
        if source is not None:
            clauses += " AND m.source = ?"
            params.append(source)
        if since:
            recent = f"{recent_ts('m.')} >= ?"
            clauses += f" AND (m.{_ANY_AGE_IN_INBOX} OR {recent})" if inbox_only else f" AND {recent}"
            params.append(since)
        if accounts is not None:
            clauses += " AND m.account IN (" + ",".join("?" for _ in accounts) + ")"
            params.extend(accounts)
        if view == "requests":
            # The Messenger Requests folder: the "You may know" message requests only. Spam requests go to the
            # Spam folder instead (Prime's placement, a2795 M22); both kinds are hidden from the inbox.
            clauses += f" AND m.thread_id IN {_YMK_REQUEST_THREADS}"
        if inbox_only:
            clauses += " AND m.thread_id IN (SELECT thread_id FROM messages WHERE in_inbox = 1)"
            clauses += f" AND m.thread_id NOT IN {_SNOOZED_NOW}"
            clauses += f" AND {_NOT_REQUEST}"  # a message request is never in the main inbox
        if view == "archived":
            clauses += " AND m.thread_id NOT IN (SELECT thread_id FROM messages WHERE in_inbox = 1)"
            clauses += f" AND m.thread_id NOT IN {_SNOOZED_NOW}"
            # Judge Trash/Spam by the thread's REAL messages, never a Messenger 'messenger:L…' summary row: a
            # stale reserved-folder label on the L row (an L row is a list preview, not a message) otherwise
            # hid the whole conversation from Archived AND Trash, stranding it (a2795, Prime live-QE).
            # Gmail files each message by itself, so mail with a message outside both is archived, whatever became of
            # the others (a2909); a row still waiting for its source says nothing.
            clauses += (
                " AND (m.thread_id NOT IN (SELECT c.thread_id FROM messages c"  # noqa: S608 -- fixed fragments
                " JOIN message_labels ml ON ml.message_id = c.message_id"
                " JOIN labels l ON l.id = ml.label_id"
                " WHERE l.path IN ('Trash', 'Spam') AND c.message_id NOT LIKE 'messenger:L%')"
                " OR (m.source = 'gmail' AND EXISTS (SELECT 1 FROM messages c WHERE c.thread_id = m.thread_id"
                f" AND NOT ({_GMAIL_UNSOURCED.format(p='c.')}) AND NOT EXISTS (SELECT 1 FROM message_labels ml"
                " JOIN labels l ON l.id = ml.label_id"
                " WHERE ml.message_id = c.message_id AND l.path IN ('Trash', 'Spam')))))"
            )
        if view == "spam":
            # The Spam folder: anything with the reserved Spam label on a REAL message (never a Messenger
            # 'messenger:L…' summary row -- a stale L-row label would otherwise strand the thread), OR a
            # Messenger spam message-request (request = 'spam'), which has no label (a2795 M22, Prime's
            # placement). Gmail spam rides the label arm; a Messenger spam-request rides the request arm.
            clauses += (
                " AND (m.thread_id IN (SELECT c.thread_id FROM messages c"
                " JOIN message_labels ml ON ml.message_id = c.message_id"
                " JOIN labels l ON l.id = ml.label_id"
                " WHERE l.path = 'Spam' AND c.message_id NOT LIKE 'messenger:L%')"
                " OR m.thread_id IN (SELECT thread_id FROM messages WHERE request = 'spam'))"
            )
        if label_id is not None:
            clauses += (
                " AND m.thread_id IN ("
                "SELECT m2.thread_id FROM messages m2"
                " JOIN message_labels ml ON ml.message_id = m2.message_id"
                " WHERE ml.label_id = ?)"
            )
            params.append(label_id)
        with self._lock:
            rows = self._conn.execute(
                _THREAD_ROW_SELECT.format(clauses=clauses, tail="LIMIT ?"),
                [*params, *params, limit],
            ).fetchall()
            return self._rows_to_threadrows(rows)

    def messenger_recipients(self, limit: int = 2000, source: str = "messenger") -> list[dict[str, object]]:
        """Known Messenger (or, with source="linkedin", LinkedIn) conversations for the compose picker
        (a2795 M03, a2820). The LinkedIn branch returns the simpler {name, thread_id} shape; everything
        below is the Messenger path.

        Known Messenger conversations for the compose picker (a2795 M03), each {name, thread_id, group,
        self}. The name is the conversation's OWN name -- the L-summary row's from_name captured by the Chats
        walk, or the other party's name -- NEVER a message preview or body (a DM thread's row title is its last
        message text, which would leak message content into the picker). A thread with no resolvable name is
        dropped; the self-chat appears once as "<name> (you)". Deduped by name. Ordered newest-first and capped
        generously so the cap, if it ever bites, drops the OLDEST conversations rather than an arbitrary half
        (an un-ordered LIMIT silently dropped live groups like "Hikers")."""
        if source == "linkedin":
            return self._linkedin_recipients(limit)
        self_name = self.self_identity().get("name", "").strip()
        with self._lock:
            rows = self._conn.execute(
                "SELECT m.thread_id AS tid, MAX(m.chip) AS chip,"
                " MAX(CASE WHEN m.from_address <> 'self' AND m.message_id NOT LIKE 'messenger:L%'"
                "          THEN 1 ELSE 0 END) AS has_other,"
                # Self-addressed stamp: a bubble Scott sent to himself has its recipient forced to 'me' at
                # ingest (see messages.py self_addressed). That -- not any name match -- is the self-chat signal.
                " MAX(CASE WHEN m.from_address = 'self' AND TRIM(LOWER(m.to_line)) = 'me' THEN 1 ELSE 0 END)"
                "   AS self_addr,"
                " (SELECT l.from_name FROM messages l WHERE l.thread_id = m.thread_id"
                # When the latest line is Scott's the L-row is his ("me"), and conv_name below names the chat.
                "    AND l.message_id LIKE 'messenger:L%' AND l.from_address <> 'self'"
                "    AND TRIM(l.from_name) <> '' LIMIT 1) AS lname,"
                # The conversation's own header name, carried on every bubble's to_line (what get_thread uses
                # as the title) -- this is the GROUP name for a group, and the only name a group has (its
                # members are participants, not the title), so without it named groups were dropped (a2795 M03).
                " (SELECT c.to_line FROM messages c WHERE c.thread_id = m.thread_id AND c.source = 'messenger'"
                "    AND TRIM(c.to_line) <> '' AND LOWER(TRIM(c.to_line)) <> 'me'"
                "    ORDER BY c.rowid DESC LIMIT 1) AS conv_name,"
                " (SELECT o.from_name FROM messages o WHERE o.thread_id = m.thread_id"
                "    AND o.from_address <> 'self' AND o.message_id NOT LIKE 'messenger:L%'"
                "    AND TRIM(o.from_name) <> '' ORDER BY o.rowid DESC LIMIT 1) AS other_name"
                " FROM messages m WHERE m.source = 'messenger' GROUP BY m.thread_id"
                " ORDER BY MAX(COALESCE(NULLIF(m.ts_utc, ''), m.received_at)) DESC LIMIT ?",
                (max(1, min(limit, _MESSENGER_RECIPIENTS_HARD_CAP)),),
            ).fetchall()
        out: list[dict[str, object]] = []
        seen: set[str] = set()
        for row in rows:
            # Self-chat (his note-to-self): no non-self bubble AND at least one self-addressed bubble. Shown
            # once as "<name> (you)". A self thread without the stamp (a legacy one, whose name resolved to
            # Bento's "me" alias) is NOT offered -- a literal "me" is never a recipient.
            is_self = not int(row["has_other"]) and bool(int(row["self_addr"]))
            if is_self:
                name = f"{self_name or 'You'} (you)"
            else:
                # Name priority: the Chats-list L-row name, then the conversation's own header name (the group
                # title for a group), then the other party. Never a preview/body.
                name = (
                    str(row["lname"] or "").strip()
                    or str(row["conv_name"] or "").strip()
                    or str(row["other_name"] or "").strip()
                )
                if name.casefold() == "me":
                    continue
            if not name or name in seen:
                continue
            seen.add(name)
            out.append(
                {"name": name, "thread_id": str(row["tid"]), "group": str(row["chip"]) == "Group DM", "self": is_self}
            )
        return out

    def _linkedin_recipients(self, limit: int = 2000) -> list[dict[str, object]]:
        """Known LinkedIn conversations for the compose To-picker (a2820), each {name, thread_id}. The name is
        the other party/parties or group name, read from the latest L row exactly as the extension wrote it:
        the counterparts joined (to_line) when that is not Bento's "me" alias, else the sender (from_name) --
        neither ever Scott, so "me"/self is never offered. Rows chipped "Sponsored" (ads) are left out. When
        two conversations share a name case-insensitively, the name is returned ONCE with thread_id "" so the
        picker guesses no thread; the web refuses to send to that name, or to one not listed here."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT m.thread_id AS tid,"
                " (SELECT c.to_line FROM messages c WHERE c.thread_id = m.thread_id AND c.source = 'linkedin'"
                "    AND c.message_id LIKE 'linkedin:L%' ORDER BY c.rowid DESC LIMIT 1) AS to_line,"
                " (SELECT c.from_name FROM messages c WHERE c.thread_id = m.thread_id AND c.source = 'linkedin'"
                "    AND c.message_id LIKE 'linkedin:L%' ORDER BY c.rowid DESC LIMIT 1) AS from_name,"
                " (SELECT c.chip FROM messages c WHERE c.thread_id = m.thread_id AND c.source = 'linkedin'"
                "    AND c.message_id LIKE 'linkedin:L%' ORDER BY c.rowid DESC LIMIT 1) AS chip"
                " FROM messages m WHERE m.source = 'linkedin' AND m.message_id LIKE 'linkedin:L%'"
                " GROUP BY m.thread_id"
                " ORDER BY MAX(COALESCE(NULLIF(m.ts_utc, ''), m.received_at)) DESC LIMIT ?",
                (max(1, min(limit, _MESSENGER_RECIPIENTS_HARD_CAP)),),
            ).fetchall()
        # Candidate (name, thread_id) per conversation; "me" and the empty name are never a recipient.
        cands: list[tuple[str, str]] = []
        for row in rows:
            if str(row["chip"] or "") == "Sponsored":
                continue
            to_line = str(row["to_line"] or "").strip()
            from_name = str(row["from_name"] or "").strip()
            name = to_line if to_line and to_line.casefold() != "me" else from_name
            if not name or name.casefold() == "me":
                continue
            cands.append((name, str(row["tid"])))
        # A name shared by two+ conversations is ambiguous: offer it once with no thread so nothing is guessed.
        counts: dict[str, int] = {}
        for name, _tid in cands:
            counts[name.casefold()] = counts.get(name.casefold(), 0) + 1
        out: list[dict[str, object]] = []
        seen: set[str] = set()
        for name, tid in cands:
            key = name.casefold()
            if key in seen:
                continue
            seen.add(key)
            out.append({"name": name, "thread_id": "" if counts[key] > 1 else tid})
        return out

    def recipients(self, source: str, account: str = "", q: str = "", limit: int = 2000) -> list[dict[str, object]]:
        """Known conversations for a compose recipient picker, for any chat source, each at least
        {name, thread_id} (the picker guesses no thread for an ambiguous name). The picker offers
        ONLY conversations Bento already knows, so a new message resolves to exactly one existing
        conversation and a wrong send stays impossible (spec §4.3). Each name is the conversation's
        OWN name -- never a message body or preview. ``q`` filters names case-insensitively."""
        if source in ("messenger", "linkedin"):
            rows = self.messenger_recipients(limit=limit, source=source)
        elif source == "slack":
            rows = self._slack_recipients(account=account, limit=limit)
        elif source == "messages":
            rows = self._messages_recipients(limit=limit)
        else:
            return []
        if q:
            needle = q.casefold()
            rows = [r for r in rows if needle in str(r["name"]).casefold()]
        return rows

    @staticmethod
    def _dedup_recipients(cands: list[tuple[str, str]]) -> list[dict[str, object]]:
        """Each unique name once; a name shared by two or more conversations is offered with
        thread_id "" so the picker guesses no thread and a new message can't go to the wrong one."""
        counts: dict[str, int] = {}
        for name, _tid in cands:
            counts[name.casefold()] = counts.get(name.casefold(), 0) + 1
        out: list[dict[str, object]] = []
        seen: set[str] = set()
        for name, tid in cands:
            key = name.casefold()
            if key in seen:
                continue
            seen.add(key)
            out.append({"name": name, "thread_id": "" if counts[key] > 1 else tid})
        return out

    def _slack_recipients(self, account: str = "", limit: int = 2000) -> list[dict[str, object]]:
        """Known Slack conversations for the compose picker, each {name, thread_id}. A channel's name
        is its ``#name`` chip; a DM / group DM's name is its counterparts, and Scott's DM with himself is his own name
        and "(you)", as Slack lists it: only there is a line of his own addressed to him. The counterparts are those
        the latest line is from and to: one from somebody else names them only as its sender (a2915). In alphabetical
        order, so a group keeps its name whoever wrote last.
        Only top-level conversations (``slack:<conv>``, no root-ts dot) are offered -- a channel-thread
        is not a new-message target. Filtered to ``account`` (a workspace) when given (empty = any)."""
        me = self.self_identity().get("name", "")
        with self._lock:
            rows = self._conn.execute(
                "SELECT m.thread_id AS tid, MAX(m.chip) AS chip,"
                " (SELECT CASE WHEN c.from_address = 'self' THEN '' ELSE c.from_name || ',' END || c.to_line"
                "    FROM messages c WHERE c.thread_id = m.thread_id AND c.source = 'slack' AND TRIM(c.to_line) <> ''"
                "    AND (LOWER(TRIM(c.to_line)) <> 'me' OR (c.from_address <> 'self' AND TRIM(c.from_name) <> ''))"
                "    ORDER BY c.rowid DESC LIMIT 1) AS people,"
                " (SELECT c.from_name FROM messages c WHERE c.thread_id = m.thread_id AND c.from_address = 'self'"
                "    AND LOWER(TRIM(c.to_line)) = 'me' ORDER BY c.from_name = '', c.rowid DESC LIMIT 1) AS self_name"
                " FROM messages m WHERE m.source = 'slack' AND m.thread_id NOT LIKE '%.%'"
                " AND (? = '' OR m.account = ?)"
                " GROUP BY m.thread_id"
                " ORDER BY MAX(COALESCE(NULLIF(m.ts_utc, ''), m.received_at)) DESC LIMIT ?",
                (account, account, max(1, min(limit, _MESSENGER_RECIPIENTS_HARD_CAP))),
            ).fetchall()
        cands: list[tuple[str, str]] = []
        for row in rows:
            chip = str(row["chip"] or "")
            if chip.startswith("#"):
                name = chip  # a channel: the chip IS the name
            elif row["self_name"] is not None:
                name = (str(row["self_name"]).strip() or me or "Me") + " (you)"
            else:
                people = {p.strip() for p in str(row["people"] or "").split(",")} - {""}
                name = ", ".join(sorted((p for p in people if p.casefold() != "me"), key=str.casefold))
            if not name:
                continue
            cands.append((name, str(row["tid"])))
        return self._dedup_recipients(cands)

    def _messages_recipients(self, limit: int = 2000) -> list[dict[str, object]]:
        """Known Google Messages conversations for the compose picker, each {name, thread_id}. The name
        is the conversation's own name from its ``messages:L%`` summary row -- the other party's
        ``from_name`` when the latest line is incoming, else the ``to_line`` the own row carries --
        never a message preview. Scott's conversation with himself, where a line of his own is addressed to him and
        nobody else has said one, is his own name and "(you)", with what else he may type for it in ``aliases``
        (a3023)."""
        me = self.self_identity().get("name", "")
        with self._lock:
            rows = self._conn.execute(
                "SELECT m.thread_id AS tid,"
                " (SELECT l.from_name FROM messages l WHERE l.thread_id = m.thread_id"
                "    AND l.message_id LIKE 'messages:L%' AND l.from_address <> 'self'"
                "    AND TRIM(l.from_name) <> '' ORDER BY l.rowid DESC LIMIT 1) AS lname,"
                " (SELECT c.to_line FROM messages c WHERE c.thread_id = m.thread_id AND c.source = 'messages'"
                "    AND TRIM(c.to_line) <> '' AND LOWER(TRIM(c.to_line)) <> 'me'"
                "    ORDER BY c.rowid DESC LIMIT 1) AS conv_name,"
                " MAX(m.from_address = 'self' AND LOWER(TRIM(m.to_line)) = 'me') AS to_himself,"
                " MAX(m.from_address <> 'self' AND m.message_id LIKE 'messages:M%') AS has_other"
                " FROM messages m WHERE m.source = 'messages' GROUP BY m.thread_id"
                " ORDER BY MAX(COALESCE(NULLIF(m.ts_utc, ''), m.received_at)) DESC LIMIT ?",
                (max(1, min(limit, _MESSENGER_RECIPIENTS_HARD_CAP)),),
            ).fetchall()
        cands: list[tuple[str, str]] = []
        himself = f"{me or 'Me'} (you)"
        for row in rows:
            name = str(row["lname"] or "").strip() or str(row["conv_name"] or "").strip()
            if int(row["to_himself"]) and not int(row["has_other"]):
                name = himself
            if not name or name.casefold() == "me":
                continue
            cands.append((name, str(row["tid"])))
        out = self._dedup_recipients(cands)
        for offered in out:
            if offered["name"] == himself:
                offered["aliases"] = ["me", *([me] if me else [])]
        return out

    def texted_numbers(self, source: str) -> list[str]:
        """The phone numbers Bento has started a conversation with on ``source``, in E.164 form. Each has one there by
        now, though it may be listed under a contact's name, which doesn't say the number (a3023)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT DISTINCT thread_id FROM drafts WHERE source = ? AND state = 'sent' AND thread_id LIKE ?",
                (source, f"{source}:new:%"),
            ).fetchall()
        numbers = (new_phone_number(str(row["thread_id"]), source) for row in rows)
        return sorted(number for number in numbers if number)

    def _rows_to_threadrows(self, rows: list[sqlite3.Row]) -> list[ThreadRow]:
        """Map rows from ``_THREAD_ROW_SELECT`` to ThreadRows, resolving participants in one query.
        The caller holds the lock (``_participants_for`` reads the connection)."""
        participants = self._participants_for({str(row["thread_id"]) for row in rows})
        return [
            ThreadRow(
                thread_id=row["thread_id"],
                source=row["source"],
                account=row["account"],
                from_name=row["from_name"],
                from_address=row["from_address"],
                subject=row["subject"],
                date=row["date_raw"],
                snippet=row["snippet"],
                message_count=int(row["message_count"]),
                last_received=row["received_at"],
                timestamp=row["timestamp"],
                # Row title = the thread's earliest (root) message's subject; snippet/from stay latest.
                title=str(row["title"] if row["title"] is not None else row["subject"]),
                chip=str(row["chip"] or ""),
                unread=bool(row["unread"]),
                starred=bool(row["starred"]),
                participants=participants.get(str(row["thread_id"]), ()),
                reactions=tuple(reactions_to_list(str(row["reactions"]))),
                avatar_url=str(row["avatar_url"] or ""),
                request=str(row["request"] or ""),
                e2ee=bool(row["e2ee"]),
                in_inbox=bool(row["in_inbox"]),
            )
            for row in rows
        ]

    # ---- the GET /api/sync change feed -------------------------------------------------------
    #
    # The browser's IndexedDB cache polls GET /api/sync?since=<cursor> for a delta instead of
    # re-downloading the inbox on every wake. The cursor is a high-water mark over times the store
    # already records -- a message's own timestamp and inbox_changed_at -- so no new column is
    # needed (only an additive index). See sync_cursor and sync_delta below for the details.

    #: One thread's change instant: the newer of its latest message's time and its last inbox-
    #: membership change. ``m`` is the latest-message row (the _THREAD_ROW_SELECT / tombstone
    #: correlated subquery already pins one row per thread), so this reflects both new mail (a newer
    #: row) and an archive/trash (inbox_changed_at bumped on every row, the latest included). A snooze
    #: that has run out changes the thread too, at the moment it did: nothing writes a row then, so
    #: without it an open page never learned that the thread was back (a2821).
    _CHANGE_INSTANT = f"max(COALESCE(NULLIF(m.ts_utc, ''), m.received_at), m.inbox_changed_at, {_WOKE_AT})"

    #: How many threads one GET /api/sync page delivers. The feed is keyset-paginated on the change
    #: instant, so a reset or a large backlog comes in pages rather than one unbounded response, and
    #: the per-page detail load is bounded to this many threads (no unbounded N+1).
    _SYNC_PAGE = 200

    def _latest_wake_locked(self, accounts: list[str] | None) -> str:
        """When the most recent of these accounts' finished snoozes ran out, '' for none. Part of the
        feed's high-water mark, so a woken thread is reported once. The caller holds the lock."""
        row = self._conn.execute(
            "SELECT MAX(s.until) FROM snoozes s WHERE s.until <= strftime('%Y-%m-%dT%H:%M:%S', 'now')"
            " AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = s.thread_id"
            " AND (? OR m.account IN (SELECT value FROM json_each(?))))",
            (accounts is None, json.dumps(accounts or [])),
        ).fetchone()
        return str(row[0] or "")

    def sync_cursor(self, accounts: list[str] | None = None) -> str:
        """The change feed's high-water mark: the newest change instant across the given accounts'
        mail (a message arriving, or a thread moving into or out of the inbox). '' when there is
        nothing yet. GET /api/sync returns this as ``cursor`` and takes it back as ``?since=``. An
        empty ``accounts`` list yields '' (nothing is in scope)."""
        if accounts is not None and not accounts:
            return ""
        params: list[object] = []
        clause = ""
        if accounts is not None:
            clause = " WHERE account IN (" + ",".join("?" for _ in accounts) + ")"
            params.extend(accounts)
        with self._lock:
            row = self._conn.execute(
                "SELECT MAX(max(COALESCE(NULLIF(ts_utc, ''), received_at), inbox_changed_at))"  # noqa: S608 -- fixed fragment; the only interpolation is a bound-placeholder list
                f" FROM messages{clause}",
                params,
            ).fetchone()
            # Emptied-thread tombstones carry their own change instant; fold them into the high-water so the
            # cursor advances past a tombstone once delivered instead of re-reporting it forever (a2795).
            tomb = self._conn.execute(
                f"SELECT MAX(deleted_at) FROM thread_tombstones{clause}",  # noqa: S608 -- same bound-placeholder clause
                params,
            ).fetchone()
            woke = self._latest_wake_locked(accounts)
        return max(str(row[0] or ""), str(tomb[0] or ""), woke)

    def sync_delta(
        self,
        since: str,
        accounts: list[str],
        window: str | None = None,
        limit: int = _SYNC_PAGE,
        upserts_only: bool = False,
    ) -> tuple[list[ThreadRow], list[str], str]:
        """One page of everything that changed after ``since`` (an earlier cursor), for the given
        accounts, as (upserts, tombstones, next_cursor).

        Upserts are inbox ThreadRows (the list_threads shape) the cache stores; tombstones are the
        thread ids that left the windowed inbox (archived, trashed, marked spam, snoozed, or aged out
        of the window) and the cache drops. A thread is an upsert when it is in the inbox, not snoozed,
        and its latest message is within ``window``; any other changed thread is a tombstone.

        The feed is keyset-paginated on the change instant to never silently drop data: changed threads
        are taken OLDEST first, at most ``limit`` per call, and ``next_cursor`` only advances as far as
        this page actually delivered (the last row's instant when a full page was returned, else the
        global high-water mark once caught up). The caller polls with ``next_cursor`` until it stops
        moving. ``upserts_only`` (the cold-cache reset, whose empty cache needs no tombstones) restricts
        the page to upsert-eligible threads, so a reset pages through the whole inbox without spending
        page slots on tombstones. An empty ``accounts`` list yields ([], [], '')."""
        if not accounts:
            return [], [], ""
        page = max(1, min(limit, 1000))
        account_ph = ",".join("?" for _ in accounts)
        params: list[object] = [*accounts, since]
        # A reset pages over only the inbox-visible threads (its empty cache needs no tombstones); a
        # delta scans every changed thread and classifies each in Python below.
        inbox_filter = ""
        if upserts_only:
            inbox_filter = f" AND {_IN_INBOX} AND {_NOT_SNOOZED}"
            if window:
                inbox_filter += f" AND (m.{_ANY_AGE_IN_INBOX} OR COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?)"
                params.append(window)
        clauses = f" AND m.account IN ({account_ph}) AND {self._CHANGE_INSTANT} > ?{inbox_filter}"
        scan = (
            f"SELECT m.thread_id AS thread_id, {self._CHANGE_INSTANT} AS ci,"  # noqa: S608 -- fixed fragments; the only interpolations are placeholder lists and vetted SQL constants above
            " COALESCE(NULLIF(m.ts_utc, ''), m.received_at) AS activity,"
            f" {_VISIBLE_THREAD} AS visible, m.{_ANY_AGE_IN_INBOX} AS any_age FROM messages m"
            f" WHERE {_LATEST_ROW.format(clauses=clauses)}{clauses} ORDER BY ci ASC, m.rowid ASC LIMIT ?"
        )
        with self._lock:
            # The clauses stand twice in the scan. The +1 row probes whether another page follows; it is never returned.
            rows = self._conn.execute(scan, [*params, *params, page + 1]).fetchall()
            has_more = len(rows) > page
            rows = rows[:page]
            upsert_ids: list[str] = []
            tombstones: list[str] = []
            for r in rows:
                tid = str(r["thread_id"])
                in_window = not window or bool(r["any_age"]) or str(r["activity"]) >= window
                if r["visible"] and in_window:
                    upsert_ids.append(tid)
                else:
                    tombstones.append(tid)
            # Emptied-thread tombstones (threads that lost their last row): a delta reports those whose departure
            # is newer than the cursor, so a client drops the now-gone conversation it would otherwise keep. A
            # reset (upserts_only) skips them -- its empty cache has nothing to drop. They are few and delivered
            # in full each call (idempotent: dropping an already-absent thread is a no-op), so they ride outside
            # the keyset page; the caught-up cursor below includes their high-water so they stop once delivered.
            if not upserts_only:
                tomb_rows = self._conn.execute(
                    "SELECT thread_id FROM thread_tombstones"  # noqa: S608 -- fixed fragment; the only interpolation is a bound-placeholder list
                    f" WHERE account IN ({account_ph}) AND deleted_at > ?",
                    [*accounts, since],
                ).fetchall()
                tombstones.extend(str(tr["thread_id"]) for tr in tomb_rows)
            if has_more:
                next_cursor = str(rows[-1]["ci"] or "")
            else:
                caught = self._conn.execute(
                    "SELECT MAX(max(COALESCE(NULLIF(ts_utc, ''), received_at), inbox_changed_at))"  # noqa: S608 -- fixed fragment; the only interpolation is a bound-placeholder list
                    f" FROM messages WHERE account IN ({account_ph})",
                    accounts,
                ).fetchone()
                tomb_hw = self._conn.execute(
                    "SELECT MAX(deleted_at) FROM thread_tombstones"  # noqa: S608 -- fixed fragment; the only interpolation is a bound-placeholder list
                    f" WHERE account IN ({account_ph})",
                    accounts,
                ).fetchone()
                next_cursor = max(str(caught[0] or ""), str(tomb_hw[0] or ""), self._latest_wake_locked(accounts))
            upserts: list[ThreadRow] = []
            if upsert_ids:
                id_ph = ",".join("?" for _ in upsert_ids)
                up_rows = self._conn.execute(
                    _THREAD_ROW_SELECT.format(clauses=f" AND m.thread_id IN ({id_ph})", tail=""),
                    [*upsert_ids, *upsert_ids],
                ).fetchall()
                upserts = self._rows_to_threadrows(up_rows)
        return upserts, tombstones, next_cursor

    def search_threads(
        self, q: str, accounts: list[str] | None = None, limit: int = 100, offset: int = 0
    ) -> list[ThreadRow]:
        """The rows of ``search_page``, without the total."""
        return self.search_page(q, accounts=accounts, limit=limit, offset=offset)[0]

    def search_page(  # noqa: C901, PLR0912 -- search_page assembles SQL across independent filter facets
        self, q: str, accounts: list[str] | None = None, limit: int = SEARCH_PAGE, offset: int = 0
    ) -> tuple[list[ThreadRow], int]:
        """Full-text + operator search across ALL stored mail (every account and source), returned
        as thread rows paged by ``limit``/``offset``, and how many threads match in all (0 for a page past
        the end). The threads a platform's own search found come first, then the rest, newest first (see
        _SEARCH_PAGE_SELECT). Searches anywhere by default
        (not just the inbox) -- Gmail's box behaviour. ``accounts`` scopes to those addresses (the
        enabled set); the ``account:`` operator narrows further. An empty or all-noise query, or one
        with no FTS when the build lacks FTS5, finds nothing. See parse_search_query for the syntax."""
        if accounts is not None and not accounts:
            return [], 0
        parsed = parse_search_query(q)
        if parsed["empty"]:
            return [], 0
        if parsed["fts_match"] and not self._fts:
            return [], 0  # text search needs FTS5; a structured-only query can still run below
        limit = max(1, min(limit, 1000))
        offset = max(0, offset)
        clauses = ""
        params: list[object] = []
        if accounts is not None:
            clauses += " AND m.account IN (" + ",".join("?" for _ in accounts) + ")"
            params.extend(accounts)
        if parsed["fts_match"]:
            # Local FTS over stored text (subject/from/to/body/snippet) UNION the platform's own search
            # hits for this exact phrase (search_hits): Bento keeps only a preview for an old search hit
            # until its body is backfilled, so local FTS alone misses a phrase buried deep in the body --
            # but the platform already matched the full body, so its vouched hits list regardless (a2966).
            clauses += (
                " AND m.thread_id IN ("
                "SELECT thread_id FROM messages WHERE message_id IN ("
                "SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?)"
                " UNION "
                "SELECT thread_id FROM messages WHERE message_id IN ("
                "SELECT message_id FROM search_hits WHERE query = ?))"
            )
            params.append(parsed["fts_match"])
            params.append(q.strip())
        scope = parsed["account_scope"]
        if scope in ("slack", "messages", "messenger", "linkedin"):
            # A single-source scope (one chat connector): filter to that source. The scope token is the
            # source name, validated against the allowlist in _search.py, and bound as a parameter.
            clauses += " AND m.source = ?"
            params.append(scope)
        elif scope in ("redhat", "personal"):
            with self._lock:
                arows = self._conn.execute("SELECT address, kind FROM accounts").fetchall()
            personal = {a.lower() for a in (self.get_settings().get("openrouter_accounts") or [])}
            scoped = [
                str(r["address"])
                for r in arows
                if str(r["kind"]) == "gmail"
                and (
                    (scope == "personal" and str(r["address"]).lower() in personal)
                    or (scope == "redhat" and str(r["address"]).lower() not in personal)
                )
            ]
            if not scoped:
                return [], 0
            clauses += " AND m.account IN (" + ",".join("?" for _ in scoped) + ")"
            params.extend(scoped)
        if parsed["inbox"] is True:
            clauses += " AND m.thread_id IN (SELECT thread_id FROM messages WHERE in_inbox = 1)"
        if parsed["is_unread"] is True:
            clauses += " AND m.thread_id IN (SELECT thread_id FROM messages WHERE unread = 1)"
        elif parsed["is_unread"] is False:
            clauses += " AND m.thread_id NOT IN (SELECT thread_id FROM messages WHERE unread = 1)"
        if parsed["is_starred"] is True:
            clauses += (
                " AND m.thread_id IN (SELECT c.thread_id FROM messages c"
                " JOIN message_labels ml ON ml.message_id = c.message_id"
                " JOIN labels l ON l.id = ml.label_id WHERE l.path = 'Starred')"
            )
        elif parsed["is_starred"] is False:
            clauses += (
                " AND m.thread_id NOT IN (SELECT c.thread_id FROM messages c"
                " JOIN message_labels ml ON ml.message_id = c.message_id"
                " JOIN labels l ON l.id = ml.label_id WHERE l.path = 'Starred')"
            )
        if parsed["has_attachment"]:
            clauses += (
                " AND m.thread_id IN (SELECT thread_id FROM messages"
                " WHERE files <> '' OR eml LIKE '%Content-Disposition: attachment%')"
            )
        if parsed["after"]:
            clauses += " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) >= ?"
            params.append(parsed["after"])
        if parsed["before"]:
            clauses += " AND COALESCE(NULLIF(m.ts_utc, ''), m.received_at) < ?"
            params.append(parsed["before"])
        for sub in parsed["labels"]:
            clauses += (
                " AND m.thread_id IN (SELECT c.thread_id FROM messages c"
                " JOIN message_labels ml ON ml.message_id = c.message_id"
                " JOIN labels l ON l.id = ml.label_id WHERE LOWER(l.path) LIKE ?)"
            )
            params.append("%" + sub + "%")
        with self._lock:
            rows = self._conn.execute(
                _SEARCH_PAGE_SELECT.format(found=_THREAD_ROW_SELECT.format(clauses=clauses, tail="")),
                [*params, *params, q.strip(), limit, offset],
            ).fetchall()
            return self._rows_to_threadrows(rows), int(rows[0]["total"]) if rows else 0

    def _participants_for(self, thread_ids: set[str]) -> dict[str, tuple[str, ...]]:
        """For each thread, the names for the inbox list's name column, deduped.

        Gmail reads the senders oldest-message-first, "me" for one of Scott's own addresses.
        Chat (Slack / Messages) names WHO the conversation is with, like Gmail: the other
        party — the DM contact or group members from each line's recipients, or the channel
        chip for a channel only Scott posted in — then "me" when Scott took part. So a thread
        whose one stored line is Scott's own still lists the contact, never a bare "me"
        (a2771). A list preview the open thread hides names nobody here either (a2820).
        The caller holds the lock."""
        if not thread_ids:
            return {}
        ids = sorted(thread_ids)
        placeholders = ",".join("?" for _ in ids)
        rows = self._conn.execute(
            "SELECT thread_id, source, account, from_name, from_address, to_line, chip,"  # noqa: S608 -- bound values
            " COALESCE(NULLIF(ts_utc, ''), received_at) AS ts, rowid"
            f" FROM messages WHERE thread_id IN ({placeholders}){_CHAT_PREVIEW_HIDDEN}"
            " ORDER BY ts ASC, rowid ASC",
            ids,
        ).fetchall()
        by_thread: dict[str, list[Any]] = {tid: [] for tid in ids}
        for row in rows:
            by_thread[str(row["thread_id"])].append(row)
        out: dict[str, tuple[str, ...]] = {}
        for tid in ids:
            tid_rows = by_thread[tid]
            # Messenger folds first names into full names and drops the conversation name (which the
            # generic name column would otherwise show, since the 'messenger:L…' row's sender IS it).
            if tid_rows and str(tid_rows[0]["source"]) == "messenger":
                out[tid] = _messenger_name_column(tid_rows)
            else:
                out[tid] = _name_column(tid_rows)
        return out

    def get_thread(self, thread_id: str, *, limit: int | None = None, before: str | None = None) -> ThreadDetail | None:
        """A thread's messages oldest-first, or None if it is not stored.

        ``limit`` caps the detail to the newest ``limit`` messages (the thread view's page); ``before``
        -- a cursor from a prior page's ``older_cursor`` -- pages further back, returning the newest
        ``limit`` messages strictly older than it. With ``limit`` None the whole thread loads (the
        unpaged callers: the sync feed's cold details, the MCP tool, draft prefill, summarisation).

        Either way the title, participants, summary and ``message_count`` are drawn from the whole
        thread -- computed from a light metadata query -- so a page still shows the root subject, every
        Slack participant, and a true count without loading every message body."""
        with self._lock:
            # Metadata across EVERY message (cheap columns only): the title, participants, summary and
            # total count never depend on which page is loaded, so they read the whole thread.
            meta_rows = self._conn.execute(_THREAD_META_SQL, (thread_id,)).fetchall()
            if not meta_rows:
                return None
            # e2ee is a conversation property, read over EVERY row for the thread -- including the messenger:L
            # summary row that _THREAD_META_SQL's preview-hidden filter drops, which is where an /e2ee/t/ chat
            # records its encryption when its bubbles predate the flag (a2795 live-QE #8). Unread is read the
            # same way, so it always agrees with the list row's.
            thread_e2ee, thread_unread = self._conn.execute(
                "SELECT MAX(e2ee), MAX(unread) FROM messages WHERE thread_id = ?", (thread_id,)
            ).fetchone()
            archived = bool(self._conn.execute(_ARCHIVED_THERE, (thread_id,)).fetchone()[0])
            page_rows, older_cursor = self._thread_page_rows(thread_id, limit, before)
        rows = meta_rows  # title/participants/summary/account all read the whole-thread metadata
        # Messenger: a conversation's list-summary row (message_id 'messenger:L…') is the inbox-list
        # preview and the membership anchor, never a message in the thread. When the thread has real
        # bubbles ('messenger:M…'), drop the summary from BOTH the cards and the metadata so it does not
        # double-render and does not leak the group name into the participants/title (a2795).
        if any(str(r["message_id"]).startswith("messenger:M") for r in rows):
            rows = [r for r in rows if not str(r["message_id"]).startswith("messenger:L")]
            page_rows = [r for r in page_rows if not str(r["message_id"]).startswith("messenger:L")]
        messages = [_row_to_stored_message(row) for row in page_rows]
        summary = next((r["summary"] for r in rows if r["summary"]), None)
        # Title, matching the list row (_THREAD_ROW_SELECT): Gmail and Slack CHANNELS use the root
        # (earliest, rows[0]); Slack DM / Group DM (chip not '#…') use the other party's latest line.
        latest = rows[-1]
        # Messages (SMS/RCS), Messenger and LinkedIn render exactly like a Slack DM/Group DM: no subject,
        # the other party's latest line as the title, DM-style header. A chat conversation's chip is never '#…'.
        is_dm_style = str(latest["source"]) in ("slack", "messages", "messenger", "linkedin") and not str(
            latest["chip"]
        ).startswith("#")
        if is_dm_style:
            title = next(
                (str(r["subject"]) for r in reversed(rows) if str(r["from_address"]) != "self"),
                str(latest["subject"]),
            )
        else:
            # Gmail: the thread's subject -- the root's, or the first message that carries one.
            title = next((str(r["subject"]) for r in rows if str(r["subject"]).strip()), str(rows[0]["subject"]))
        participants: tuple[str, ...] = ()
        chat_name = ""
        if str(latest["source"]) in ("slack", "messages", "messenger", "linkedin"):
            # Slack: the conversation (channel, or who the DM is with) then its line, so the header
            # says where this is, plus everyone who posted.
            # Dedupe on the normalised display name, not the exact string (a2886): the same contact
            # seen under two numbers/scrapes can spell the name with different spacing or case, which
            # listed a participant twice in a Group DM title.
            participants = tuple(
                dedupe_display_names(
                    name for r in rows for name in (["me"] if str(r["from_address"]) == "self" else sender_names(r))
                )
            )
            to_names = str(latest["to_line"]).split(",")
            others = [p for p in dedupe_display_names([*participants, *to_names]) if p != "me"]
            chip = str(latest["chip"])
            if chip == "DM" and others:
                chip = f"DM with {others[0]}"
            elif chip == "Group DM" and others:
                chip = f"Group DM: {', '.join(others)}"
            # LinkedIn's other chips ("InMail", "Other") name nobody, so there it is the people.
            named = chip.startswith(("#", "DM with ", "Group DM: "))
            chat_name = chip if named else ", ".join(others)
            line = (title.strip().splitlines() or [""])[0]
            if len(line) > _SLACK_TITLE_LINE_CHARS:
                line = line[:_SLACK_TITLE_LINE_CHARS].rstrip() + "…"
            title = " — ".join(part for part in (chip, line) if part)
        # Messenger override: the title is the conversation/header name carried on every bubble's to_line
        # (not the chip-folded member list or the latest message line), and the participants are the
        # distinct senders only -- deduped by identity and NEVER the group name itself (a2795).
        self_chat = False
        if str(latest["source"]) == "messenger":
            conv, participants = _messenger_title_and_participants(rows)
            if conv:
                title = conv
                chat_name = conv if conv != "me" else chat_name
            # Self-chat (his note-to-self): no non-self bubble AND at least one self-addressed bubble -- one
            # Scott sent to himself, whose recipient is forced to "me" at ingest (messages.py self_addressed).
            # That stored stamp, NOT a name match, is the signal: the live self-chat's rows carry no name equal
            # to his own (its to_line folds to "me"), so a name test misses it (a2795 M21/C05).
            has_other = any(
                str(r["from_address"]) != "self" and not str(r["message_id"]).startswith("messenger:L") for r in rows
            )
            self_addressed = any(
                str(r["from_address"]) == "self" and str(r["to_line"]).strip().casefold() == "me" for r in rows
            )
            self_chat = not has_other and self_addressed
        return ThreadDetail(
            thread_id=thread_id,
            source=rows[-1]["source"],
            subject=rows[-1]["subject"],
            title=title,
            account=rows[-1]["account"],
            summary=summary,
            messages=messages,
            participants=participants,
            message_count=len(rows),
            older_cursor=older_cursor,
            # Sticky e2ee for the toolbar's "Report spam" gate: read over EVERY row for the thread (see the
            # thread_e2ee query above), so an /e2ee/t/ chat whose bubbles predate the flag is still e2ee.
            e2ee=bool(thread_e2ee),
            archived=archived,
            self_chat=self_chat,
            unread=bool(thread_unread),
            chat_name=chat_name,
        )

    def _thread_page_rows(self, thread_id: str, limit: int | None, before: str | None) -> tuple[list[sqlite3.Row], str]:
        """The page of full message rows (oldest-first) plus the 'load older' cursor. Caller holds the
        lock. ``limit`` None loads the whole thread; otherwise the newest ``limit`` messages, strictly
        older than ``before`` when a cursor is given. The cursor is non-empty only when older messages
        remain beyond this page."""
        if limit is None:
            return self._conn.execute(_THREAD_PAGE_ALL_SQL, (thread_id,)).fetchall(), ""
        # One past the page tells us whether older messages remain. The newest page has no cursor; an
        # older page filters strictly before it (same timestamp breaks on rowid, matching the ordering).
        cap = max(1, limit)
        cursor = _decode_thread_cursor(before or "")
        if cursor is None:
            rows_desc = self._conn.execute(_THREAD_PAGE_NEWEST_SQL, (thread_id, cap + 1)).fetchall()
        else:
            cts, crow = cursor
            rows_desc = self._conn.execute(_THREAD_PAGE_BEFORE_SQL, (thread_id, cts, cts, crow, cap + 1)).fetchall()
        page = list(reversed(rows_desc[:cap]))  # oldest-first for rendering
        older_cursor = (
            _encode_thread_cursor(str(page[0]["timestamp"]), int(page[0]["rowid"]))
            if len(rows_desc) > cap and page
            else ""
        )
        return page, older_cursor
