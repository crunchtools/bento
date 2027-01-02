# SPDX-License-Identifier: AGPL-3.0-or-later
"""LabelsMixin: the label catalog and per-message/thread labels."""

from __future__ import annotations

import json
import sqlite3
from typing import TYPE_CHECKING

from ._constants import (
    _LABEL_BY_ID,
    _LABELS_ALL,
    _LABELS_FOR_MESSAGE,
    _LABELS_FOR_THREAD,
    _LABELS_FOR_THREADS,
    ACTION_LABEL_PATHS,
    CATEGORY_PATHS,
    CUSTOMER_LABEL_PREFIX,
    GMAIL_FOLDER_CHECK_MAX,
    GMAIL_FOLDER_LABELS,
    RESERVED_FOLDER_PATHS,
    RESERVED_LABEL_PATHS,
    UNSET,
    recent_ts,
)
from ._rows import LabelRow, SourceLabel, ThreadRow
from .intents import LABELLING, PLACING, read_began

if TYPE_CHECKING:
    from ._protocol import StoreProtocol

    _Base = StoreProtocol
else:
    _Base = object


class LabelsMixin(_Base):
    """The label catalog and per-message/thread labels, source labels, and reconciliation."""

    def _ensure_folder_labels(self) -> None:
        """Pre-register the reserved system-folder labels (Starred/Sent/...) and their gmail
        source mapping, so a swept row carrying one links to it. Idempotent: find_or_create is a
        no-op when the mapping already exists. These are excluded from the user label tree and
        picker; they back the per-account folders."""
        for path in (*RESERVED_FOLDER_PATHS, *CATEGORY_PATHS):
            self.find_or_create_source_label(SourceLabel(source="gmail", source_label_id=path, name=path, path=path))

    # ---- labels -------------------------------------------------------------

    def _row_to_label(self, row: sqlite3.Row) -> LabelRow:
        # local_only is only present on the labels_for_account query; absent elsewhere -> False.
        # (sqlite3.Row membership tests values, not columns, so check the column name list.)
        columns = row.keys()
        has_local_only = "local_only" in columns
        has_mirror_pending = "mirror_pending" in columns
        return LabelRow(
            id=int(row["id"]),
            name=str(row["name"]),
            parent_id=None if row["parent_id"] is None else int(row["parent_id"]),
            color=str(row["color"]),
            path=str(row["path"]),
            count=int(row["count"]),
            local_only=bool(row["local_only"]) if has_local_only else False,
            mirror_pending=bool(row["mirror_pending"]) if has_mirror_pending else False,
        )

    def _get_label(self, label_id: int) -> LabelRow | None:
        """One label with its count, or None. The caller already holds the lock."""
        row = self._conn.execute(_LABEL_BY_ID, (label_id,)).fetchone()
        return None if row is None else self._row_to_label(row)

    def _labels_query(self, query: str, params: tuple[object, ...] = ()) -> list[LabelRow]:
        """Run one of the _LABELS_* queries and build its LabelRows. Takes the lock."""
        with self._lock:
            rows = self._conn.execute(query, params).fetchall()
        return [self._row_to_label(row) for row in rows]

    def _insert_label(self, name: str, parent_id: int | None, color: str, path: str) -> int:
        """Insert one label row and return its new id. The caller holds the lock and has
        already resolved the path and checked for a duplicate."""
        cursor = self._conn.execute(
            "INSERT INTO labels (name, parent_id, color, path) VALUES (?,?,?,?)",
            (name, parent_id, color, path),
        )
        return int(cursor.lastrowid or 0)

    def list_labels(self) -> list[LabelRow]:
        """Every USER label, path-ordered, each with its direct message count. Reserved
        system-folder labels (Starred/Sent/...) are excluded -- they are folders, not labels."""
        return [label for label in self._labels_query(_LABELS_ALL) if label.path not in RESERVED_LABEL_PATHS]

    def label_id_by_path(self, path: str) -> int | None:
        """The id of the label with this exact path, or None. Used to resolve a reserved
        system-folder label (Starred/Sent/...) to query its threads."""
        with self._lock:
            row = self._conn.execute("SELECT id FROM labels WHERE path = ?", (path,)).fetchone()
        return None if row is None else int(row["id"])

    def threads_for_label_path(self, path: str, limit: int = 500) -> list[ThreadRow]:
        """Every conversation carrying the label at this exact path, across ALL accounts (Gmail and
        Slack), newest first — the cross-source label history. No sync-window filter: the full history,
        not just the recent window. Empty when the path is unknown."""
        label_id = self.label_id_by_path(path)
        if label_id is None:
            return []
        return self.list_threads(limit, label_id=label_id)

    def labels_for_account(self, address: str) -> list[LabelRow]:
        """The USER labels this account HAS, path-ordered, each with a conversation count scoped to
        that account (0 when the label carries no mail in the sync window). A label belongs to the
        account's tree if the full catalog sync mapped it to this account (so a Gmail label with no
        recent mail still appears) OR a message in this account carries it. Backs the per-account
        label tree. Reserved system-folder labels are excluded -- they surface as folders."""
        return [
            label
            for label in self._labels_query(
                """
                -- Counted once for every label. Counting inside the SELECT walked the whole account
                -- again for each label (5s on a 1,000-label account); CROSS JOIN keeps the order.
                WITH counts AS MATERIALIZED (
                    SELECT ml.label_id AS label_id, COUNT(DISTINCT m.thread_id) AS threads,
                           -- The badge counts unread conversations only, as Gmail's nav does (a2882).
                           COUNT(DISTINCT CASE WHEN m.unread = 1 THEN m.thread_id END) AS unread_threads
                      FROM message_labels ml CROSS JOIN messages m ON m.message_id = ml.message_id
                     WHERE m.account = ?
                     GROUP BY ml.label_id
                ),
                base AS MATERIALIZED (
                    SELECT id, path FROM labels
                    WHERE id IN (SELECT label_id FROM label_sources WHERE account = ?)
                       OR id IN (SELECT label_id FROM counts)
                )
                SELECT l.id, l.name, l.parent_id, l.color, l.path,
                       COALESCE((SELECT unread_threads FROM counts WHERE label_id = l.id), 0) AS count,
                       -- Bento-only here: no Gmail source for this account, so applying it never
                       -- mirrors to Gmail (matches the _queue_relabel_locked mirror criterion).
                       (NOT EXISTS (SELECT 1 FROM label_sources s
                                     WHERE s.label_id = l.id AND s.source = 'gmail' AND s.account = ?)) AS local_only,
                       -- Has a Gmail source for this account that Bento TRIED to resolve and couldn't
                       -- (empty label: no mail carries it, so the id can't be found by search).
                       -- Applying it stays Bento-local -- no mirror is queued -- until the id is known.
                       -- A never-tried label is not flagged: the extension resolves it live at apply time.
                       (EXISTS (SELECT 1 FROM label_sources s
                                 WHERE s.label_id = l.id AND s.source = 'gmail' AND s.account = ?
                                   AND s.gmail_label_id IS NULL AND s.gmail_id_tried_at != '')) AS mirror_pending
                FROM labels l
                WHERE l.id IN (SELECT id FROM base)
                   OR EXISTS (SELECT 1 FROM base b WHERE b.path LIKE l.path || '/%')
                ORDER BY l.path
                """,
                (address, address, address, address),
            )
            if label.path not in RESERVED_LABEL_PATHS
        ]

    def labels_in_use(self) -> list[LabelRow]:
        """The USER labels SHARED across 2+ accounts, path-ordered, each with a conversation count
        merged across accounts (labels are global, so a path is one id — Deutsche Bank's email and
        its Slack threads count together). Backs the unified LABELS section under All inboxes: a path
        appears only when at least two accounts HAVE it (Slack counts as an account), so a work-only
        label stays under the Red Hat account and never clutters the shared view. An account "has" a
        label if the catalog mapped it to that account (label_sources) OR a message in that account
        carries it. Reserved system-folder labels are excluded."""
        return [
            label
            for label in self._labels_query(
                """
                SELECT l.id, l.name, l.parent_id, l.color, l.path,
                       -- The badge counts unread conversations only, as Gmail's nav does (a2882).
                       (SELECT COUNT(DISTINCT m.thread_id)
                          FROM message_labels ml JOIN messages m ON m.message_id = ml.message_id
                         WHERE ml.label_id = l.id AND m.unread = 1) AS count
                FROM labels l
                WHERE (
                    SELECT COUNT(DISTINCT acct) FROM (
                        SELECT account AS acct FROM label_sources
                         WHERE label_id = l.id AND account <> ''
                        UNION
                        SELECT m.account AS acct FROM message_labels ml
                         JOIN messages m ON m.message_id = ml.message_id
                         WHERE ml.label_id = l.id AND m.account <> ''
                    )
                ) >= 2
                ORDER BY l.path
                """,
                (),
            )
            if label.path not in RESERVED_LABEL_PATHS
        ]

    def create_label(self, name: str, parent_id: int | None = None, color: str = "") -> LabelRow:
        """Create a label, computing its path from the parent. Raises ValueError on a blank
        name, an unknown parent, or a duplicate path (the route maps that to 400/409)."""
        clean = name.strip()
        if not clean:
            raise ValueError("label name is required")
        with self._tx():
            parent_path = ""
            if parent_id is not None:
                parent = self._conn.execute("SELECT path FROM labels WHERE id = ?", (parent_id,)).fetchone()
                if parent is None:
                    raise ValueError(f"no such parent label: {parent_id}")
                parent_path = str(parent["path"])
            path = f"{parent_path}/{clean}" if parent_path else clean
            if self._conn.execute("SELECT 1 FROM labels WHERE path = ?", (path,)).fetchone():
                raise ValueError(f"label already exists: {path}")
            label_id = self._insert_label(clean, parent_id, color, path)
        return LabelRow(id=label_id, name=clean, parent_id=parent_id, color=color, path=path, count=0)

    def update_label(
        self,
        label_id: int,
        name: object = UNSET,
        color: object = UNSET,
        parent_id: object = UNSET,
    ) -> LabelRow | None:
        """Rename, recolour, or move a label. A move or rename recomputes this label's path
        and every descendant's. Returns the updated label, or None if it does not exist.
        Raises ValueError on a blank name, a bad move (cycle/unknown parent), or a path that
        would collide with another label."""
        with self._tx():
            existing = self._conn.execute(
                "SELECT id, name, parent_id, color, path FROM labels WHERE id = ?", (label_id,)
            ).fetchone()
            if existing is None:
                return None
            old_path = str(existing["path"])
            new_name = str(existing["name"]) if name is UNSET else str(name).strip()
            if not new_name:
                raise ValueError("label name is required")
            new_color = existing["color"] if color is UNSET else color
            new_parent = existing["parent_id"] if parent_id is UNSET else parent_id
            new_path = self._resolve_move_path(label_id, new_name, new_parent, old_path)
            if (
                new_path != old_path
                and self._conn.execute(
                    "SELECT 1 FROM labels WHERE path = ? AND id != ?", (new_path, label_id)
                ).fetchone()
            ):
                raise ValueError(f"label already exists: {new_path}")
            self._conn.execute(
                "UPDATE labels SET name = ?, color = ?, parent_id = ?, path = ? WHERE id = ?",
                (new_name, new_color, new_parent, new_path, label_id),
            )
            if new_path != old_path:
                # Swap the old path prefix for the new one on every descendant in one pass.
                self._conn.execute(
                    "UPDATE labels SET path = ? || substr(path, ?) WHERE path LIKE ?",
                    (new_path, len(old_path) + 1, f"{old_path}/%"),
                )
            return self._get_label(label_id)

    def _resolve_move_path(self, label_id: int, new_name: str, new_parent: object, old_path: str) -> str:
        """The path a label would take under ``new_parent``, guarding against a move that
        would make a label its own ancestor. The caller holds the lock."""
        if new_parent is None:
            return new_name
        if new_parent == label_id:
            raise ValueError("a label cannot be its own parent")
        parent = self._conn.execute("SELECT path FROM labels WHERE id = ?", (new_parent,)).fetchone()
        if parent is None:
            raise ValueError(f"no such parent label: {new_parent}")
        parent_path = str(parent["path"])
        if parent_path == old_path or parent_path.startswith(f"{old_path}/"):
            raise ValueError("cannot move a label under its own descendant")
        return f"{parent_path}/{new_name}"

    def delete_label(self, label_id: int) -> bool:
        """Delete a label and all its descendants, with their message_labels and
        label_sources rows. Returns False if the label does not exist."""
        with self._tx():
            row = self._conn.execute("SELECT path FROM labels WHERE id = ?", (label_id,)).fetchone()
            if row is None:
                return False
            path = str(row["path"])
            rows = self._conn.execute(
                "SELECT id FROM labels WHERE id = ? OR path LIKE ?", (label_id, f"{path}/%")
            ).fetchall()
            keys = [(int(r["id"]),) for r in rows]
            # One parameterised delete per id (via executemany) keeps the SQL static -- no
            # formatted "IN (...)" list, so nothing is interpolated into the statement.
            self._conn.because("label deleted")
            self._conn.executemany("DELETE FROM message_labels WHERE label_id = ?", keys)
            self._conn.executemany("DELETE FROM label_sources WHERE label_id = ?", keys)
            self._conn.executemany("DELETE FROM labels WHERE id = ?", keys)
        return True

    def _apply_message_labels_locked(
        self, msg: sqlite3.Row, message_id: str, add_ids: list[int], remove_ids: list[int], *, restore: bool = False
    ) -> tuple[int | None, int | None]:
        """Apply one message's add/remove (the core of set_message_labels), inside the caller's
        transaction and after it has taken the history mark. Runs Scott's customer-label @-strip and
        queues the Gmail relabel/delabel mirrors -- both merge per thread, so a per-message loop over
        a whole thread folds into ONE relabel and ONE delabel action. Returns the ids of those
        actions (None when nothing was queued), so the caller settles the history cause once. ``restore``
        is an Undo putting labels back as they were, so nothing is stripped. The caller owns locking and the
        per-message label read-back."""
        self._conn.because("label edit")
        removed_ids = [
            label_id
            for label_id in remove_ids
            if self._conn.execute(
                "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                (message_id, label_id),
            ).rowcount
        ]
        customer_applied = False
        added_ids: list[int] = []
        for label_id in add_ids:
            # Only add a label that actually exists, so a bad id never orphans a row.
            if self._conn.execute(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id) SELECT ?, id FROM labels WHERE id = ?",
                (message_id, label_id),
            ).rowcount:
                added_ids.append(label_id)
            row = self._conn.execute("SELECT path FROM labels WHERE id = ?", (label_id,)).fetchone()
            if row is not None and str(row["path"]).startswith(CUSTOMER_LABEL_PREFIX):
                customer_applied = True
        delabel: int | None = None
        # Scott's rule (mirrors inbox-tagger): applying a customer label clears the four triage
        # action labels -- the thread is now filed under a customer, out of the triage flow.
        if customer_applied and not restore:
            self._conn.because("label strip")
            removed_here: list[str] = []
            for path in ACTION_LABEL_PATHS:
                lid = self._label_id_locked(path)
                if lid is None:
                    continue
                had = self._conn.execute(
                    "SELECT 1 FROM message_labels WHERE message_id = ? AND label_id = ?",
                    (message_id, lid),
                ).fetchone()
                if had is not None:
                    self._conn.execute(
                        "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                        (message_id, lid),
                    )
                    removed_here.append(path)
            # Mirror the strip into Gmail via a thread-level delabel action (deduped/merged across
            # the per-message loop). Gmail only; Slack has no Gmail labels to strip.
            if removed_here and str(msg["source"]) == "gmail":
                delabel = self._queue_delabel_locked(
                    str(msg["thread_id"]), str(msg["account"]), [(message_id, removed_here)]
                )
        relabel = self._queue_relabel_locked(msg, [(message_id, added_ids, removed_ids)])
        return relabel, delabel

    def set_message_labels(self, message_id: str, add_ids: list[int], remove_ids: list[int]) -> list[int] | None:
        """Apply a manual label change to one message (Bento-only; no source writeback).
        Returns the message's label ids afterwards, or None if the message is unknown.

        Item 6: filing a Gmail message under a customer label clears the four @-triage labels in
        Bento (Scott's rule) AND queues a Gmail-side strip of exactly the ones that were present,
        through the rollback-capable action queue. User-initiated only -- it rides this manual apply.

        For a Gmail message, the labels this call actually added or removed are also mirrored to
        Gmail through a thread-level 'relabel' action (see _queue_relabel_locked)."""
        with self._tx():
            msg = self._conn.execute(
                "SELECT thread_id, account, source FROM messages WHERE message_id = ?",
                (message_id,),
            ).fetchone()
            if msg is None:
                return None
            mark = self._history_mark_locked()
            relabel, delabel = self._apply_message_labels_locked(msg, message_id, add_ids, remove_ids)
            self._settle_cause_locked(mark, "label strip", delabel)
            self._settle_cause_locked(mark, "label edit", relabel)
            rows = self._conn.execute(
                "SELECT label_id FROM message_labels WHERE message_id = ? ORDER BY label_id",
                (message_id,),
            ).fetchall()
        return [int(r["label_id"]) for r in rows]

    def set_thread_labels(
        self, thread_id: str, add_ids: list[int], remove_ids: list[int], *, restore: bool = False
    ) -> dict[str, list[int]] | None:
        """Apply a manual label change to EVERY message of a thread in ONE transaction -- the
        thread-level form of set_message_labels. The label picker calls this once per thread instead
        of POSTing once per message, so tagging a 1,000-message conversation is a single request, not
        a thousand. Returns ``{message_id: [label_ids]}`` for every message in the thread afterwards,
        or None if the thread has no messages (an unknown thread).

        The per-message rules are unchanged, now applied with SET-BASED SQL instead of a per-message
        loop: each add/remove is one statement over EVERY message id at once (a long conversation was
        thousands of queries under the transaction + write lock), the label paths and triage-label ids
        are resolved once for the thread, and the merged relabel/delabel mirrors are queued once from
        the collected per-message changes -- the same single action of each the old loop produced.
        Filing under a customer label still clears each message's four @-triage labels, and a Gmail
        message's net change still mirrors to Gmail. ``restore`` (Undo) skips the clearing: the thread
        gets back exactly the labels it had."""
        with self._tx():
            return self._set_thread_labels_locked(thread_id, add_ids, remove_ids, restore=restore)

    def set_thread_labels_batch(
        self, items: list[tuple[str, list[int], list[int]]], *, restore: bool = False
    ) -> list[tuple[str, dict[str, list[int]] | None]]:
        """Apply several threads' label changes in ONE transaction -- the batched form of
        set_thread_labels. The Move-to Undo restores every moved conversation's labels at once; carrying
        them in one request that the server applies in one transaction means a reload firing on the heels
        of the Undo cannot sever some of the per-conversation restores partway (the bug this replaces:
        eight separate keepalive POSTs, of which only the first few reached the server before unload).
        Each item is ``(thread_id, add_ids, remove_ids)``; ``restore`` applies to all. The per-conversation
        result -- the same ``{message_id: [label_ids]}`` or None as set_thread_labels -- is kept and
        returned in item order, so a thread that turns out unknown is reported without failing the rest."""
        results: list[tuple[str, dict[str, list[int]] | None]] = []
        with self._tx():
            for thread_id, add_ids, remove_ids in items:
                results.append(
                    (thread_id, self._set_thread_labels_locked(thread_id, add_ids, remove_ids, restore=restore))
                )
        return results

    def _set_thread_labels_locked(
        self, thread_id: str, add_ids: list[int], remove_ids: list[int], *, restore: bool
    ) -> dict[str, list[int]] | None:
        """The body of set_thread_labels with the caller already holding the write lock, so a batch of
        threads (set_thread_labels_batch) can share one transaction. Per-message rules and return value
        are exactly set_thread_labels'; see its docstring."""
        rows = self._conn.execute(
            "SELECT message_id, thread_id, account, source FROM messages WHERE thread_id = ? ORDER BY message_id",
            (thread_id,),
        ).fetchall()
        if not rows:
            return None
        mark = self._history_mark_locked()
        message_ids = [str(msg["message_id"]) for msg in rows]
        ids_json = json.dumps(message_ids)
        # Apply the thread's removes, adds and (when a customer label lands) the triage strip with one
        # set-based statement per label, each collecting which messages it actually changed so the Gmail
        # mirror carries the same per-message attribution the old per-message loop recorded.
        self._conn.because("label edit")
        removed_by_message = self._apply_removes_locked(ids_json, remove_ids)
        added_by_message, customer_applied = self._apply_adds_locked(ids_json, add_ids)
        stripped_by_message = self._strip_triage_labels_locked(ids_json) if customer_applied and not restore else {}
        # Queue ONE relabel and ONE delabel for the thread from the collected changes. Only Gmail
        # messages mirror (Slack has no Gmail labels); the delabel strip mirror is Gmail-only too.
        relabel: int | None = None
        delabel: int | None = None
        gmail_rows = [msg for msg in rows if str(msg["source"]) == "gmail"]
        if gmail_rows:
            gmail_ids = {str(msg["message_id"]) for msg in gmail_rows}
            account = str(gmail_rows[0]["account"])
            delabel = self._queue_delabel_locked(
                thread_id,
                account,
                [(mid, stripped_by_message.get(mid, [])) for mid in message_ids if mid in gmail_ids],
            )
            relabel = self._queue_relabel_locked(
                gmail_rows[0],
                [
                    (mid, added_by_message.get(mid, []), removed_by_message.get(mid, []))
                    for mid in message_ids
                    if mid in gmail_ids
                ],
            )
        self._settle_cause_locked(mark, "label strip", delabel)
        self._settle_cause_locked(mark, "label edit", relabel)
        # Read every message's labels in one batch (the shared placeholder-list helper binds each
        # id as a parameter, so nothing is interpolated into the SQL).
        label_rows = self._rows_by_thread_ids(
            "SELECT message_id, label_id FROM message_labels WHERE message_id IN ({ids}) ORDER BY message_id, label_id",
            message_ids,
        )
        out: dict[str, list[int]] = {mid: [] for mid in message_ids}
        for row in label_rows:
            out[str(row["message_id"])].append(int(row["label_id"]))
        return out

    def _apply_removes_locked(self, ids_json: str, remove_ids: list[int]) -> dict[str, list[int]]:
        """Remove each label in ``remove_ids`` from every message id in the ``ids_json`` JSON array with one
        set-based DELETE per label. Returns ``{message_id: [label_ids removed]}`` for the messages that had
        them, for the Gmail mirror's per-message attribution. Caller holds the lock and has set the cause."""
        removed: dict[str, list[int]] = {}
        for label_id in remove_ids:
            present = [
                str(row["message_id"])
                for row in self._conn.execute(
                    "SELECT message_id FROM message_labels WHERE label_id = ?"
                    " AND message_id IN (SELECT value FROM json_each(?))",
                    (label_id, ids_json),
                )
            ]
            if not present:
                continue
            self._conn.execute(
                "DELETE FROM message_labels WHERE label_id = ? AND message_id IN (SELECT value FROM json_each(?))",
                (label_id, ids_json),
            )
            for mid in present:
                removed.setdefault(mid, []).append(label_id)
        return removed

    def _apply_adds_locked(self, ids_json: str, add_ids: list[int]) -> tuple[dict[str, list[int]], bool]:
        """Add each existing label in ``add_ids`` to every message id in the ``ids_json`` JSON array that lacks
        it, with one set-based INSERT per label. Returns ``({message_id: [label_ids added]}, customer_applied)``
        -- ``customer_applied`` is True when any added label is a customer label. Caller holds the lock."""
        added: dict[str, list[int]] = {}
        customer_applied = False
        for label_id in add_ids:
            # Only add a label that actually exists, so a bad id never orphans a row.
            label = self._conn.execute("SELECT path FROM labels WHERE id = ?", (label_id,)).fetchone()
            if label is None:
                continue
            if str(label["path"]).startswith(CUSTOMER_LABEL_PREFIX):
                customer_applied = True
            absent = [
                str(row["message_id"])
                for row in self._conn.execute(
                    "SELECT value AS message_id FROM json_each(?)"
                    " WHERE value NOT IN (SELECT message_id FROM message_labels WHERE label_id = ?)",
                    (ids_json, label_id),
                )
            ]
            if not absent:
                continue
            self._conn.execute(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id) SELECT value, ? FROM json_each(?)",
                (label_id, ids_json),
            )
            for mid in absent:
                added.setdefault(mid, []).append(label_id)
        return added, customer_applied

    def _strip_triage_labels_locked(self, ids_json: str) -> dict[str, list[str]]:
        """Clear the four @-triage action labels from every message id in the ``ids_json`` JSON array that
        carries them -- Scott's rule that a customer label files the thread out of the triage flow. Returns
        ``{message_id: [paths stripped]}`` for the Gmail delabel mirror. Caller holds the lock."""
        self._conn.because("label strip")
        stripped: dict[str, list[str]] = {}
        for path in ACTION_LABEL_PATHS:
            lid = self._label_id_locked(path)
            if lid is None:
                continue
            present = [
                str(row["message_id"])
                for row in self._conn.execute(
                    "SELECT message_id FROM message_labels WHERE label_id = ?"
                    " AND message_id IN (SELECT value FROM json_each(?))",
                    (lid, ids_json),
                )
            ]
            if not present:
                continue
            self._conn.execute(
                "DELETE FROM message_labels WHERE label_id = ? AND message_id IN (SELECT value FROM json_each(?))",
                (lid, ids_json),
            )
            for mid in present:
                stripped.setdefault(mid, []).append(path)
        return stripped

    def labels_for_message(self, message_id: str) -> list[LabelRow]:
        """The labels carried by one message, path-ordered (for the detail chips)."""
        return self._labels_query(_LABELS_FOR_MESSAGE, (message_id,))

    def labels_for_thread(self, thread_id: str) -> list[LabelRow]:
        """The union of labels across a thread's messages, path-ordered (for the row and
        detail chips)."""
        return self._labels_query(_LABELS_FOR_THREAD, (thread_id,))

    def _rows_by_thread_ids(self, sql_with_ids: str, thread_ids: list[str] | set[str]) -> list[sqlite3.Row]:
        """Run a batch SELECT whose WHERE carries ``thread_id IN ({ids})``, binding every id as a
        parameter. ``sql_with_ids`` holds one ``{ids}`` field for the placeholder list; the ids are
        deduped (order kept) and an empty set returns []. The caller owns locking."""
        ids = list(dict.fromkeys(thread_ids))
        if not ids:
            return []
        placeholders = ",".join("?" for _ in ids)
        return self._conn.execute(sql_with_ids.format(ids=placeholders), tuple(ids)).fetchall()

    def labels_for_threads(self, thread_ids: list[str]) -> dict[str, list[LabelRow]]:
        """The batch form of ``labels_for_thread``: every thread's labels in ONE query, as a
        ``{thread_id: [LabelRow]}`` map, so a list page prefetches once instead of a per-row
        fan-out. A thread with no labels is absent from the map (callers default to []). Each
        list matches what ``labels_for_thread`` would return for that id (same columns, same
        path order)."""
        with self._lock:
            rows = self._rows_by_thread_ids(_LABELS_FOR_THREADS, thread_ids)
        out: dict[str, list[LabelRow]] = {}
        for row in rows:
            out.setdefault(str(row["thread_id"]), []).append(self._row_to_label(row))
        return out

    def find_or_create_source_label(self, spec: SourceLabel, account: str = "") -> LabelRow:
        """Resolve a source system's label to a Bento label. If the source label is already
        mapped for this account, return that Bento label; otherwise find-or-create a Bento label
        by path (creating ancestor labels per path segment, nesting preserved), record the mapping
        under ``account``, and return it. ``account`` scopes the mapping so a full catalog sync can
        reconcile one Gmail account's labels without touching another's."""
        with self._tx():
            mapped = self._conn.execute(
                "SELECT label_id FROM label_sources WHERE source = ? AND account = ? AND source_label_id = ?",
                (spec.source, account, spec.source_label_id),
            ).fetchone()
            if mapped is not None:
                existing = self._get_label(int(mapped["label_id"]))
                if existing is not None:
                    return existing
            leaf_id = self._find_or_create_path(spec.path, spec.name, spec.color)
            # OR REPLACE heals a mapping whose Bento label was deleted out from under it.
            self._conn.execute(
                "INSERT OR REPLACE INTO label_sources (label_id, source, account, source_label_id) VALUES (?,?,?,?)",
                (leaf_id, spec.source, account, spec.source_label_id),
            )
            resolved = self._get_label(leaf_id)
        if resolved is None:  # unreachable: we just created or found it
            raise RuntimeError("label vanished during find_or_create_source_label")
        return resolved

    #: Pruning is ENABLED. The #settings/labels margin-stack scrape now lands the full nested set
    #: reliably (1,014 of ~1,015 for the Red Hat account, verified), so reconcile may again drop labels
    #: a complete catalog no longer lists (a Gmail delete, or the old side of a rename). The >1/3 safety
    #: valve in reconcile_label_catalog stays as a backstop: a scrape that ever comes back short skips
    #: the prune rather than deleting a third of the tree. It was briefly OFF while the scrape was only
    #: partial (an early version saw ~40%), which had deleted real labels.
    _LABEL_PRUNE_ENABLED = True

    def reconcile_label_catalog(self, source: str, account: str, specs: list[SourceLabel]) -> None:
        """Merge ``specs`` (the labels a catalog scrape found for this account) into Bento, creating
        any that are missing so a label with no recent mail still appears. Pruning of labels the
        scrape did NOT return is gated behind ``_LABEL_PRUNE_ENABLED`` and currently OFF: a virtualized
        settings table yields a partial scrape, and a partial "complete" set must never delete. So this
        is additive-only today -- renames leave the old path until pruning is safe to turn back on."""
        keep_ids = set()
        for spec in specs:
            keep_ids.add(spec.source_label_id)
            self.find_or_create_source_label(spec, account)
        if not self._LABEL_PRUNE_ENABLED:
            return
        with self._tx():
            stale = self._conn.execute(
                "SELECT source_label_id, label_id FROM label_sources WHERE source = ? AND account = ?",
                (source, account),
            ).fetchall()
            # Safety valve: a scrape that renders only part of the tree would present a short catalog
            # and wrongly prune the rest. Real deletes trickle, so if this catalog would drop more than
            # a third of the account's mapped labels (floored so a small account can still clear a few),
            # treat it as suspect: keep the creations, skip the pruning.
            to_prune = [r for r in stale if str(r["source_label_id"]) not in keep_ids]
            if stale and len(to_prune) > max(5, len(stale) // 3):
                return
            orphan_label_ids: list[int] = []
            for row in stale:
                if str(row["source_label_id"]) in keep_ids:
                    continue
                self._conn.execute(
                    "DELETE FROM label_sources WHERE source = ? AND account = ? AND source_label_id = ?",
                    (source, account, str(row["source_label_id"])),
                )
                orphan_label_ids.append(int(row["label_id"]))
            for label_id in orphan_label_ids:
                self._delete_label_if_orphan(label_id)

    def _delete_label_if_orphan(self, label_id: int) -> None:
        """Delete this label, then walk up its ancestors, deleting each one that is now empty:
        no child label, no remaining source mapping, no message carries it, and it is not a
        reserved system-folder/category label. The caller holds the lock and commits."""
        current: int | None = label_id
        while current is not None:
            row = self._conn.execute("SELECT parent_id, path FROM labels WHERE id = ?", (current,)).fetchone()
            if row is None:
                return
            parent_id = None if row["parent_id"] is None else int(row["parent_id"])
            if str(row["path"]) in RESERVED_LABEL_PATHS:
                return
            # Referenced if it has a child label, a source mapping, or any tagged message. Short-circuit
            # OR so a cheap hit skips the rest; a referenced label is kept, an orphan is deleted.
            referenced = (
                self._conn.execute("SELECT 1 FROM labels WHERE parent_id = ? LIMIT 1", (current,)).fetchone()
                or self._conn.execute("SELECT 1 FROM label_sources WHERE label_id = ? LIMIT 1", (current,)).fetchone()
                or self._conn.execute("SELECT 1 FROM message_labels WHERE label_id = ? LIMIT 1", (current,)).fetchone()
            )
            if referenced:
                return
            self._conn.execute("DELETE FROM labels WHERE id = ?", (current,))
            current = parent_id

    def _find_or_create_path(self, path: str, name: str, color: str) -> int:
        """Ensure every label along ``path`` exists, nesting preserved, and return the leaf
        id. Only the leaf takes ``color``; ancestors created on the way are left uncoloured.
        The caller holds the lock."""
        segments = [segment.strip() for segment in path.split("/") if segment.strip()]
        if not segments:
            clean = name.strip()
            if not clean:
                raise ValueError("a source label needs a name or path")
            segments = [clean]
        parent_id: int | None = None
        leaf_id = 0
        accumulated = ""
        for index, segment in enumerate(segments):
            accumulated = segment if not accumulated else f"{accumulated}/{segment}"
            row = self._conn.execute("SELECT id FROM labels WHERE path = ?", (accumulated,)).fetchone()
            if row is not None:
                leaf_id = int(row["id"])
            else:
                leaf_color = color if index == len(segments) - 1 else ""
                leaf_id = self._insert_label(segment, parent_id, leaf_color, accumulated)
            parent_id = leaf_id
        return leaf_id

    def sync_message_source_labels(
        self, message_id: str, source: str, source_label_ids: list[str], observed_at: str | None = None
    ) -> None:
        """Set the SOURCE-derived labels for one message: replace only the message's labels
        that are linked to THIS source, leaving manual Bento labels and other sources'
        labels untouched. An empty ``source_label_ids`` clears this source's labels.

        RESERVED labels (the system folders and the inbox categories) are NEVER touched here: they are
        not drawn as row chips, so a chip-based replace would wrongly drop them. They are owned by their
        own authoritative sweeps (category-truth and the folder sweep). Without this guard the All-Mail
        label sweep -- which scrapes rows whose chips omit the category -- would wipe category links.

        A thread with a label change of Bento's own that this read, begun at ``observed_at``, can't have taken in is
        left alone (a2821; see ``intents``)."""
        reserved = tuple(RESERVED_LABEL_PATHS)
        reserved_ph = ",".join("?" for _ in reserved)
        with self._tx():
            have = {
                int(row["label_id"])
                for row in self._conn.execute(
                    "SELECT label_id FROM message_labels WHERE message_id = ? AND label_id IN"  # noqa: S608 — only ? placeholders are interpolated; values are bound params
                    " (SELECT label_id FROM label_sources WHERE source = ?)"
                    f" AND label_id NOT IN (SELECT id FROM labels WHERE path IN ({reserved_ph}))",
                    (message_id, source, *reserved),
                )
            }
            # label_sources is keyed (source, account, source_label_id): the SAME source id maps
            # to a different Bento label per account, so scope the SELECT to the message's OWN
            # account (from the messages table) or a message in account A picks up account B's label.
            want = {
                int(row["label_id"])
                for source_label_id in source_label_ids
                for row in self._conn.execute(
                    "SELECT label_id FROM label_sources WHERE source = ? AND source_label_id = ?"  # noqa: S608 — only ? placeholders are interpolated; values are bound params
                    " AND account = (SELECT account FROM messages WHERE message_id = ?)"
                    f" AND label_id NOT IN (SELECT id FROM labels WHERE path IN ({reserved_ph}))",
                    (source, source_label_id, message_id, *reserved),
                )
            }
            began = read_began(observed_at)
            if want == have:
                self._confirm_labels_locked(began, {message_id})
                return  # every read lands here for a label nobody touched: write nothing, log nothing
            row = self._conn.execute("SELECT thread_id FROM messages WHERE message_id = ?", (message_id,)).fetchone()
            if row is not None and self._thread_held_locked(str(row["thread_id"]), began, *LABELLING):
                return
            self._conn.because("ingest")
            self._conn.executemany(
                "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?",
                [(message_id, label_id) for label_id in have - want],
            )
            self._conn.executemany(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)",
                [(message_id, label_id) for label_id in want - have],
            )

    def set_gmail_folders(
        self, account: str, folders: dict[str, list[str]], floor: str | None = None, observed_at: str | None = None
    ) -> tuple[int, list[str]]:
        """Put ``account``'s mail in the Spam, Trash and Sent folders Gmail has it in. ``folders`` maps a
        Gmail message id (hex) to the folders its own labels put it in, for every message a full read
        saw. Only those messages change: one Gmail didn't show proves nothing, since it may have been
        purged. An early extension filed rows by the page address, which moves before the list redraws,
        so each folder got the previous one's mail (drafts under Spam, spam under Trash) and nothing
        ever put it right (a2821).

        A thread Scott moved in Bento is skipped until Gmail confirms it (see ``intents``): a read begun at
        ``observed_at`` that has it in Trash or Spam confirms a delete or a spam report. Mail from the account's own
        address stays in Sent (see label_own_mail_sent). Returns how many labels changed, and up to
        GMAIL_FOLDER_CHECK_MAX message ids filed as Sent but written by someone else that this read didn't cover, to
        look up. Only ones newer than ``floor``, the sync window: the read lists all sent mail in it, so each is
        settled by one lookup, while older mail from another of Scott's addresses would be asked about forever."""
        with self._tx():
            label_ids = {path: self._label_id_locked(path) for path in GMAIL_FOLDER_LABELS}
            stored = self._conn.execute(
                "SELECT message_id, thread_id, LOWER(from_address) = LOWER(account) AS own,"  # noqa: S608 -- recent_ts() is a fixed column/prefix fragment; every value is bound as a ? parameter
                f" {recent_ts()} >= ? AS in_window FROM messages"
                " WHERE account = ? AND source = 'gmail'",
                (floor or "", account),
            ).fetchall()
            began = read_began(observed_at)
            for path, action in (("Trash", "trash"), ("Spam", "spam")):
                shown = {str(r["thread_id"]) for r in stored if path in folders.get(str(r["message_id"])[6:], ())}
                self._confirm_locked(began, (action,), shown)
            busy = self._held_locked(began, *PLACING)
            changed = 0
            to_check: list[str] = []
            for path, label_id in label_ids.items():
                if label_id is None:
                    continue
                filed = {
                    str(row["message_id"])
                    for row in self._conn.execute(
                        "SELECT message_id FROM message_labels WHERE label_id = ?", (label_id,)
                    )
                }
                for row in stored:
                    message_id = str(row["message_id"])
                    seen = folders.get(message_id.removeprefix("gmail:"))
                    kept_sent = path == "Sent" and bool(row["own"])
                    if seen is None:
                        if path == "Sent" and message_id in filed and row["in_window"] and not kept_sent:
                            to_check.append(message_id.removeprefix("gmail:"))
                        continue
                    if str(row["thread_id"]) in busy or (path in seen) == (message_id in filed):
                        continue
                    self._conn.because("folder read")
                    if path in seen:
                        self._conn.execute(
                            "INSERT INTO message_labels (message_id, label_id) VALUES (?, ?)", (message_id, label_id)
                        )
                    elif kept_sent:
                        continue
                    else:
                        self._conn.execute(
                            "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?", (message_id, label_id)
                        )
                    changed += 1
        return changed, to_check[:GMAIL_FOLDER_CHECK_MAX]

    @staticmethod
    def _source_id_behind(thread_id: str, source: str) -> str | None:
        """The source's own id behind a Bento thread id (``gmail:<id>`` -> ``<id>``), or None for a
        thread of another source or a derived one the extension cannot locate at the source. Shared by
        the Gmail and Messages locators: an action only mirrors to a real, source-locatable thread."""
        prefix = source + ":"
        if thread_id.startswith(prefix) and not thread_id.startswith(prefix + "derived:"):
            return thread_id[len(prefix) :] or None
        return None

    @classmethod
    def _gmail_thread_id(cls, thread_id: str) -> str | None:
        """The real Gmail thread id behind a Bento thread id, or None for a derived or
        non-Gmail thread the extension cannot locate in Gmail."""
        return cls._source_id_behind(thread_id, "gmail")

    @classmethod
    def _messages_thread_id(cls, thread_id: str) -> str | None:
        """The Google Messages conversation id behind a Bento thread id, or None for a non-Messages
        thread. The extension locates the conversation by this id in the open Messages tab to mirror
        an archive/read back (Messages step 3). A derived id (never minted for Messages) is excluded."""
        return cls._source_id_behind(thread_id, "messages")

    @classmethod
    def _messenger_thread_id(cls, thread_id: str) -> str | None:
        """The Facebook Messenger conversation id behind a Bento thread id, or None for a non-Messenger
        thread. The extension locates the conversation by this id (its /t/<id> or /e2ee/t/<id> row) in the
        open Messenger tab to mirror an archive/mark-unread back. A derived id is excluded."""
        return cls._source_id_behind(thread_id, "messenger")

    @classmethod
    def _linkedin_thread_id(cls, thread_id: str) -> str | None:
        """The LinkedIn conversation id behind a Bento thread id (``linkedin:<id>`` -> ``<id>``), or None
        for a non-LinkedIn or derived thread. The extension locates the conversation by this id in the open
        LinkedIn tab to mirror an archive/read/mute/delete back (a2820)."""
        return cls._source_id_behind(thread_id, "linkedin")

    @classmethod
    def _slack_conversation_id(cls, thread_id: str) -> str | None:
        """The Slack conversation id behind a DM or group DM's Bento thread id, or None for anything else.
        A channel thread is keyed by its root ts (it holds a "."), and Slack keeps read state for a whole
        channel, not for one of its threads, so there is nothing there to mark."""
        conv = cls._source_id_behind(thread_id, "slack")
        return conv if conv and "." not in conv else None
