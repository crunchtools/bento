# SPDX-License-Identifier: AGPL-3.0-or-later
"""The four action labels and the precedence ladder.

Bento keeps exactly one action label per thread. When a thread's class is
contested -- by reconciliation, a new reply, or a classifier verdict -- the
winner is the highest rung reached, never the newest classification. Escalation
up the ladder is allowed on judgment; demotion down it is only ever allowed when
a deterministic rule *proves* it (see ``threads`` and ``applier``).
"""

from __future__ import annotations

from collections.abc import Iterable
from enum import Enum


class Label(Enum):
    """An action label, ordered by its rung on the precedence ladder.

    The integer value *is* the rung: higher wins. Do not reorder without
    updating every comparison; the ordering is load-bearing.
    """

    FYI = 0
    READ = 1
    WAITING = 2
    ACTION = 3

    @property
    def rung(self) -> int:
        """This label's rung on the precedence ladder; higher wins."""
        return self.value

    def __lt__(self, other: object) -> bool:
        if not isinstance(other, Label):
            return NotImplemented
        return self.rung < other.rung

    def __le__(self, other: object) -> bool:
        if not isinstance(other, Label):
            return NotImplemented
        return self.rung <= other.rung


# The Gmail label *names* Bento manages. The numeric Gmail IDs (Label_965 ...)
# are resolved at runtime by name against the live mailbox -- never hardcoded,
# because they differ per account and the public repo names nothing private.
LABEL_NAMES: dict[Label, str] = {
    Label.ACTION: "@Action",
    Label.WAITING: "@Waiting",
    Label.READ: "@Read",
    Label.FYI: "@FYI",
}

NAME_TO_LABEL: dict[str, Label] = {name: label for label, name in LABEL_NAMES.items()}

# The complete, closed set of action labels. The applier validates every
# classifier verdict against this set: a model can never invent a label.
ACTION_LABELS: frozenset[Label] = frozenset(Label)


def highest(labels: Iterable[object]) -> Label | None:
    """Return the top-ranked label in an iterable, or None if empty."""
    found = [label for label in labels if isinstance(label, Label)]
    return max(found, default=None)
