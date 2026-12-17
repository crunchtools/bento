# SPDX-License-Identifier: AGPL-3.0-or-later
"""In-memory test doubles. No live services (constitution C7)."""

from __future__ import annotations

from bento.labels import Label
from bento.message import Message
from bento.threads import LabelOp
from bento.verdict import Verdict

OWNER = "owner@example.com"


def msg(
    id: str,
    *,
    thread: str | None = None,
    sender: str = "someone@example.com",
    to: tuple[str, ...] = (OWNER,),
    cc: tuple[str, ...] = (),
    subject: str = "hi",
    list_id: str | None = None,
    precedence: str | None = None,
    list_unsub: bool = False,
    in_inbox: bool = True,
    labels: frozenset[Label] = frozenset(),
) -> Message:
    return Message(
        id=id,
        thread_id=thread or id,
        sender=sender,
        to=to,
        cc=cc,
        subject=subject,
        list_id=list_id,
        precedence=precedence,
        has_list_unsubscribe=list_unsub,
        in_inbox=in_inbox,
        labels=labels,
    )


class FixedClassifier:
    """Always returns the same verdict -- a single deterministic 'vote'."""

    def __init__(self, label: Label, confidence: float = 0.9) -> None:
        self._v = Verdict(label=label, confidence=confidence, reason="fake")

    def classify(self, message: Message) -> Verdict:  # noqa: ARG002
        return self._v


class FakeReader:
    def __init__(
        self,
        labeled: list[Message] | None = None,
        archived: list[Message] | None = None,
        untriaged: list[Message] | None = None,
    ) -> None:
        self._labeled = labeled or []
        self._archived = archived or []
        self._untriaged = untriaged or []

    def labeled_inbox(self) -> list[Message]:
        return self._labeled

    def archived_labeled(self) -> list[Message]:
        return self._archived

    def untriaged_inbox(self) -> list[Message]:
        return self._untriaged


class FakeWriter:
    """Records applied ops instead of mutating a mailbox."""

    def __init__(self) -> None:
        self.applied: list[LabelOp] = []

    def apply(self, ops: list[LabelOp]) -> int:
        self.applied += ops
        return len(ops)
