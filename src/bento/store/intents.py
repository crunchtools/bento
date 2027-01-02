# SPDX-License-Identifier: AGPL-3.0-or-later
"""IntentsMixin: when what a site showed may change what Scott did in Bento (a2985).

One rule for every source and every field. What Scott presses holds here until the site, in a read that began after
the change landed there, shows the same, or until the action fails. So a read that began before the change landed never
counts, and one that began after but still shows the old state is the site lagging behind itself. Past
``INTENT_BACKSTOP`` the site wins all the same, and the log says so.

This took the place of a ten-minute window after each action: too long for a page that had caught up, and too short, or
not asked at all, for one that hadn't.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Iterable
from datetime import UTC, datetime
from typing import TYPE_CHECKING, NamedTuple

from bento.sources import SOURCES

from ._constants import (
    _ACTIONS_STANDING,
    _INTENTS_CONFIRMED,
    _PUT_AWAY_THERE,
    _THREAD_ACTIONS_STANDING,
    INTENT_BACKSTOP,
    UNSTAMPED_READ_AGE,
)

if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object

log = logging.getLogger("bento.store")

#: The actions that decide where a conversation is, whether it is read, and its labels.
PLACING = ("archive", "unarchive", "trash", "delete", "spam")
REMOVING = ("archive", "trash", "delete", "spam")
MARKING = ("read", "unread")
LABELLING = ("relabel", "delabel")
#: The chats whose list has one line for each conversation, stored under an "L" id. It says whether the chat is read.
LINE_SOURCES = ("messages", "messenger", "linkedin")


class Intent(NamedTuple):
    """The latest thing Scott did about one matter on a conversation."""

    action: str
    #: Whether it still outranks the read it was asked about.
    holds: bool
    #: Whether a read of the site has shown it.
    seen: bool = False
    #: Whether it landed at the site after that read began, so what the read listed then is no longer so.
    overtook: bool = False


def site_can_confirm(action: str, thread_id: str) -> bool:
    """Whether a read of the site can show this action. One that can't be seen there (a star, a mute, or an archive
    at a source whose inbox read is a search, not its list: Slack) has nothing to wait for once it has landed."""
    source = SOURCES.get(thread_id.split(":", 1)[0])
    if action in REMOVING and source is not None and source.archive_is_local:
        return source.placement.dom_list
    return action in (*PLACING, *MARKING, *LABELLING, "react")


def read_began(observed_at: str | None) -> str:
    """When a read of a site began, in the form the store's times have, so the two compare as text. A read that doesn't
    say (a tab from before the extension reloaded) counts as an old one, and one from the future as from now."""
    now = datetime.now(UTC)
    began = now - UNSTAMPED_READ_AGE
    if observed_at:
        try:
            said = datetime.fromisoformat(observed_at)
        except ValueError:
            said = began
        began = min(now, said if said.tzinfo else said.replace(tzinfo=UTC))
    return began.astimezone(UTC).isoformat(timespec="microseconds")


class IntentsMixin(_Base):
    """What Scott did that a site hasn't confirmed yet."""

    def _intents_locked(self, began: str, actions: Iterable[str], thread_id: str = "") -> dict[str, Intent]:
        """The latest of these ``actions`` on each conversation with one that may outrank a read that began at
        ``began`` (see ``read_began``), and every read mark on a Messages or Messenger chat, since one that stayed in
        Bento outranks that site, which never hears of it, until it shows the same. A label change doesn't replace the
        one before it, as it may be about other labels, so there any that holds does. ``thread_id`` asks about that
        one alone. The caller holds the lock."""
        verbs = list(actions)
        self._let_go_of_old_intents_locked(verbs)
        asked = (json.dumps(verbs), began)
        rows = (
            self._conn.execute(_THREAD_ACTIONS_STANDING, (*asked, thread_id))
            if thread_id
            else self._conn.execute(_ACTIONS_STANDING, asked)
        )
        latest: dict[str, Intent] = {}
        for row in rows:
            tid, action = str(row["thread_id"]), str(row["action"])
            held_by_another = action in LABELLING and tid in latest and latest[tid].holds
            holds = bool(row["holds"]) or held_by_another
            latest[tid] = Intent(action, holds, bool(row["seen"]), bool(row["overtook"]))
        return latest

    def _held_locked(self, began: str, *actions: str) -> dict[str, str]:
        """The conversations where one of these ``actions`` outranks a read that began at ``began``, each with that
        action. Everything that stores what a site showed asks here first. The caller holds the lock."""
        return {tid: intent.action for tid, intent in self._intents_locked(began, actions).items() if intent.holds}

    def _thread_held_locked(self, thread_id: str, began: str, *actions: str) -> bool:
        """Whether ``_held_locked`` would name this one conversation, without going through the others: for what is
        asked row by row. The caller holds the lock."""
        intent = self._intents_locked(began, actions, thread_id).get(thread_id)
        return intent is not None and intent.holds

    def _confirm_locked(self, began: str, actions: Iterable[str], thread_ids: Iterable[str]) -> None:
        """Settle these ``actions`` on these conversations, where a read that began at ``began`` shows what they did.
        From here on the site has its say again. Only the latest word on a matter can be confirmed: an archive isn't
        by a list read after Scott moved the chat back. The caller holds the lock."""
        verbs = list(actions)
        matter = next((m for m in (PLACING, MARKING) if verbs[0] in m), ())
        self._conn.execute(
            _INTENTS_CONFIRMED,
            {
                "now": datetime.now(UTC).isoformat(),
                "began": began,
                "actions": json.dumps(verbs),
                "matter": json.dumps(matter),
                "threads": json.dumps(sorted(set(thread_ids))),
            },
        )

    def _put_away_there_locked(self, began: str, source: str) -> set[str]:
        """The conversations of ``source`` he last archived or deleted, where the site did so too and that was settled
        before a read that began at ``began``: one it lists was moved back there. Not one put away in Bento alone,
        which the site lists all along. The caller holds the lock."""
        asked = (f"{source}:%", json.dumps(REMOVING), began, json.dumps(PLACING))
        return {str(row["thread_id"]) for row in self._conn.execute(_PUT_AWAY_THERE, asked)}

    def _put_away_since_locked(self, began: str, source: str) -> set[str]:
        """The conversations of ``source`` he last archived or deleted, where that landed after a read that began at
        ``began``. A message that came between his press and the landing went away with the chat. The read still lists
        it, newer than the archive, and that is no news of the chat (a3014). The caller holds the lock."""
        moves = self._intents_locked(began, PLACING)
        return {
            tid
            for tid, move in moves.items()
            if tid.startswith(f"{source}:") and move.action in REMOVING and move.overtook
        }

    def _confirm_ids_locked(self, began: str, action_ids: Iterable[int]) -> None:
        """Settle those of these actions that landed before ``began``. The caller holds the lock."""
        self._conn.execute(
            "UPDATE actions SET settled_at = ? WHERE id IN (SELECT value FROM json_each(?)) AND state = 'done'"
            " AND settled_at = '' AND landed_at != '' AND landed_at < ?",
            (datetime.now(UTC).isoformat(), json.dumps(sorted(action_ids)), began),
        )

    def _confirm_labels_locked(self, began: str, agreeing: set[str]) -> None:
        """Settle the label changes all of whose messages are among ``agreeing``, those a read that began at ``began``
        showed with just the labels they have in Bento. The caller holds the lock."""
        landed = self._conn.execute(
            "SELECT id, undo FROM actions WHERE state = 'done' AND settled_at = '' AND landed_at != ''"
            " AND action IN (SELECT value FROM json_each(?))",
            (json.dumps(LABELLING),),
        ).fetchall()
        confirmed = []
        for row in landed:
            undo = json.loads(row["undo"] or "{}")
            kinds = (undo.get(kind) or {} for kind in ("added_labels", "removed_labels", "removed_action_labels"))
            if agreeing.issuperset(mid for paths in kinds for mids in paths.values() for mid in mids):
                confirmed.append(int(row["id"]))
        self._confirm_ids_locked(began, confirmed)

    def lines_not_taken(self, thread_ids: Iterable[str], observed_at: str | None) -> set[str]:
        """Those of these chats whose list line, in a read begun at ``observed_at``, Bento set aside: a read mark of
        Scott's still waits to be confirmed or landed since, or a later read has been stored."""
        began, asked = read_began(observed_at), set(thread_ids)
        with self._lock:
            rows = self._conn.execute(
                "SELECT DISTINCT thread_id FROM actions WHERE thread_id IN (SELECT value FROM json_each(?))"
                " AND action IN ('read', 'unread') AND (state IN ('queued', 'sent')"
                " OR (state = 'done' AND landed_at != '' AND (settled_at = '' OR landed_at >= ?)))",
                (json.dumps(sorted(asked)), began),
            ).fetchall()
            passed = {tid for tid in asked if observed_at and began < self._line_read.get(tid, "")}
        return {str(row["thread_id"]) for row in rows} | passed

    def _let_go_of_old_intents_locked(self, actions: Iterable[str]) -> None:
        """Settle, and log, each of these ``actions`` that landed ``INTENT_BACKSTOP`` ago and that no read has
        confirmed since: the site keeps showing something else, so from here on it wins. Settled as of when it landed,
        which says no read ever showed it. The caller holds the lock."""
        now = datetime.now(UTC)
        given_up = self._conn.execute(
            "UPDATE actions SET settled_at = landed_at WHERE state = 'done' AND settled_at = '' AND landed_at != ''"
            " AND landed_at < ? AND action IN (SELECT value FROM json_each(?)) RETURNING id, action, thread_id",
            (
                (now - INTENT_BACKSTOP).isoformat(timespec="microseconds"),
                json.dumps(list(actions)),
            ),
        ).fetchall()
        for row in given_up:
            source = str(row["thread_id"]).split(":", 1)[0]
            log.warning("action %s (%s on %s) was never confirmed: the site wins", row["id"], row["action"], source)
