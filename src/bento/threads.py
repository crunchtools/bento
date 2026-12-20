# SPDX-License-Identifier: AGPL-3.0-or-later
"""Thread discipline -- one action label per conversation, enforced in code.

Gmail renders a conversation with the *union* of its messages' labels, so a thread
whose messages disagree shows two chips and lands in two panes. The action layer is
a one-bucket-per-thread signal, so Bento keeps every message of a thread at the same
single label. All of that is deterministic bookkeeping -- no model -- and lives here.

Four operations, all returning ``LabelOp`` lists the applier will execute:

- ``reconcile``  -- a thread already carrying two labels collapses to the top one.
- ``place``      -- a newly classified message joins its thread, escalating the whole
                    thread *up* the ladder if its candidate outranks the thread, and
                    never demoting it on judgment.
- ``correct``    -- a deterministic, header-proven demotion (the one allowed demotion).
- ``clear_archived`` -- action labels are inbox-only; strip them from archived mail.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, field

from .labels import ACTION_LABELS, Label, highest
from .message import Message


@dataclass(frozen=True)
class LabelOp:
    """A label change on one message. ``add`` and ``remove`` are disjoint."""

    message_id: str
    add: frozenset[Label] = frozenset()
    remove: frozenset[Label] = frozenset()
    reason: str = ""

    def is_noop(self) -> bool:
        """True when the op adds and removes nothing, so the applier can skip it."""
        return not self.add and not self.remove


@dataclass
class ThreadIndex:
    """Which action labels sit on which messages of which threads, right now."""

    # thread_id -> set of action labels present anywhere in the thread
    thread_labels: dict[str, set[Label]] = field(default_factory=dict)
    # thread_id -> label -> set of message ids carrying it
    thread_msgs: dict[str, dict[Label, set[str]]] = field(default_factory=dict)

    @classmethod
    def build(cls, labeled_messages: Iterable[Message]) -> ThreadIndex:
        """Build the index from the in-inbox messages that carry action labels."""
        index = cls()
        for msg in labeled_messages:
            for label in msg.labels & ACTION_LABELS:
                index.thread_labels.setdefault(msg.thread_id, set()).add(label)
                index.thread_msgs.setdefault(msg.thread_id, {}).setdefault(label, set()).add(msg.id)
        return index

    def current_label(self, thread_id: str) -> Label | None:
        """The thread's highest current action label, or None if it carries none."""
        return highest(self.thread_labels.get(thread_id, set()))

    def reconcile(self) -> list[LabelOp]:
        """Collapse every multi-label thread to its highest label."""
        ops: list[LabelOp] = []
        for thread_id, labels in self.thread_labels.items():
            if len(labels) <= 1:
                continue
            winner = highest(labels)
            if winner is None:  # unreachable: len(labels) > 1
                continue
            for loser in sorted(labels - {winner}, reverse=True):
                for msg_id in sorted(self.thread_msgs[thread_id].get(loser, set())):
                    ops.append(
                        LabelOp(
                            message_id=msg_id,
                            add=frozenset({winner}),
                            remove=frozenset({loser}),
                            reason="reconcile",
                        )
                    )
            self._collapse(thread_id, winner)
        return ops

    def place(self, message: Message, candidate: Label) -> list[LabelOp]:
        """Resolve a freshly classified message against its thread (escalate only)."""
        thread_id = message.thread_id
        current = self.current_label(thread_id)

        if current is None:
            self.thread_labels[thread_id] = {candidate}
            self.thread_msgs.setdefault(thread_id, {}).setdefault(candidate, set()).add(message.id)
            return [
                LabelOp(message.id, add=frozenset({candidate}), reason="new-thread"),
            ]

        if candidate <= current:
            # Thread's class stands. Just keep the new message consistent with it.
            self.thread_msgs[thread_id].setdefault(current, set()).add(message.id)
            if candidate == current:
                return [LabelOp(message.id, add=frozenset({current}), reason="thread-consistent")]
            return [LabelOp(message.id, add=frozenset({current}), reason="no-demote-on-judgment")]

        # Escalation: the whole thread moves up to the candidate.
        ops: list[LabelOp] = [
            LabelOp(message.id, add=frozenset({candidate}), reason="escalate-new"),
        ]
        for msg_id in sorted(self.thread_msgs[thread_id].get(current, set())):
            ops.append(
                LabelOp(
                    msg_id,
                    add=frozenset({candidate}),
                    remove=frozenset({current}),
                    reason="escalate-thread",
                )
            )
        self._collapse(thread_id, candidate)
        self.thread_msgs[thread_id][candidate].add(message.id)
        return ops

    def correct(self, thread_id: str, proven: Label) -> list[LabelOp]:
        """The one allowed demotion: a header-proven drop to a lower label.

        Caller guarantees ``proven`` is below the thread's current label and is
        established by deterministic header rules, never by model judgment.
        """
        current = self.current_label(thread_id)
        if current is None or proven >= current:
            return []
        ops: list[LabelOp] = []
        for msg_id in sorted(self.thread_msgs[thread_id].get(current, set())):
            ops.append(
                LabelOp(
                    msg_id,
                    add=frozenset({proven}),
                    remove=frozenset({current}),
                    reason="correct-deterministic",
                )
            )
        self._collapse(thread_id, proven)
        return ops

    def _collapse(self, thread_id: str, winner: Label) -> None:
        """Rewrite the index so the thread carries exactly ``winner``."""
        all_msgs: set[str] = set()
        for ids in self.thread_msgs.get(thread_id, {}).values():
            all_msgs |= ids
        self.thread_labels[thread_id] = {winner}
        self.thread_msgs[thread_id] = {winner: all_msgs}


def clear_archived(archived: Iterable[Message]) -> list[LabelOp]:
    """Strip every action label from mail that has left the inbox.

    Action labels are an inbox-only signal; once a message is archived its label
    is a ghost that still renders on the conversation. Removing a label a message
    does not carry is a no-op, so this is safe to run every time.
    """
    ops: list[LabelOp] = []
    for msg in archived:
        present = msg.labels & ACTION_LABELS
        if present:
            ops.append(
                LabelOp(msg.id, remove=frozenset(present), reason="clear-archived"),
            )
    return ops
