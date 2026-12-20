# SPDX-License-Identifier: AGPL-3.0-or-later
"""The applier -- the only thing that holds the write pen.

Everything upstream produces *data*: rules and model votes propose labels, the
thread layer plans label operations. Nothing upstream writes. This module validates
that data and executes it, which is where the constitution's A2 line is enforced in
practice: a model's verdict becomes a write only after code has checked it against
the closed label set and the recipient gate, and a model that returns ``@Action``
for a CC'd message simply has its verdict lowered here.

The actual Gmail mutation is behind the ``LabelWriter`` protocol so the live,
gateway-backed writer and an in-memory fake are interchangeable, and tests never
touch a live service (constitution C7).
"""

from __future__ import annotations

from typing import Protocol

from .gate import clamp, recipient_ceiling
from .labels import ACTION_LABELS, Label
from .message import Message
from .threads import LabelOp
from .verdict import Verdict


class LabelWriter(Protocol):
    """Applies label operations to the mailbox. The implementation resolves the
    ``Label`` enum to the account's Gmail label IDs by name at runtime."""

    def apply(self, ops: list[LabelOp]) -> int:
        """Execute the label operations against the mailbox and return the count applied."""
        ...


def resolve_candidate(
    verdict: Verdict,
    message: Message,
    owner_address: str,
    *,
    action_confidence_floor: float = 0.0,
) -> Label:
    """Turn a (trusted-as-data) verdict into the label code is willing to apply.

    Two deterministic guards, both lowering only:

    1. **Recipient gate** -- clamp to what the headers permit (@Action needs a
       direct To:). A model cannot escalate past this no matter how sure it is.
    2. **Confidence floor** -- if an @Action verdict is below the floor, drop it to
       @Read. The costly error is a false @Action, so uncertainty leans down. The
       floor defaults to 0 (trust the consensus); raise it from measured data.
    """
    if verdict.label not in ACTION_LABELS:  # defensive; enum makes this unreachable
        raise ValueError(f"verdict carries a non-action label: {verdict.label!r}")

    candidate = clamp(verdict.label, recipient_ceiling(message, owner_address))

    if candidate is Label.ACTION and verdict.confidence < action_confidence_floor:
        return Label.READ
    return candidate


class Applier:
    """Validates nothing further than ``resolve_candidate`` already did and writes."""

    def __init__(self, writer: LabelWriter) -> None:
        self._writer = writer

    def apply(self, ops: list[LabelOp]) -> int:
        """Drop no-op operations and write the rest, returning the number applied."""
        real = [op for op in ops if not op.is_noop()]
        if not real:
            return 0
        return self._writer.apply(real)
