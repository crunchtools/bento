# SPDX-License-Identifier: AGPL-3.0-or-later
"""What a classifier returns, and what the deterministic layer decides.

A classifier -- deterministic rule or model vote -- returns a ``Verdict``: a
label, a confidence in [0, 1], and a short machine-reason naming what decided it.
A verdict is *data*. It carries no authority: only the applier, after validating
it against the closed label set and the recipient gate, turns it into a write.
This is the constitution's A1/A2 line drawn in the type system -- the thing that
produces verdicts (including the model) never holds the write pen.
"""

from __future__ import annotations

from dataclasses import dataclass

from .labels import Label

# A sentinel a deterministic rule returns to mean "I do not settle this; send it
# to model judgment." Distinct from returning a Label (settled) or None (no rule
# matched at all).
SEND_TO_JUDGMENT = "send-to-judgment"


@dataclass(frozen=True)
class Verdict:
    """A proposed label with its confidence and the reason that produced it."""

    label: Label
    confidence: float
    reason: str

    def __post_init__(self) -> None:
        if not 0.0 <= self.confidence <= 1.0:
            raise ValueError(f"confidence out of range: {self.confidence}")
