# SPDX-License-Identifier: AGPL-3.0-or-later
"""The one-line run summary Bento emits for the fleet log.

The scheduler and the Nagios check key on this line, so it is stdout and nothing
else. It mirrors the summary the original inbox-tagger skill printed, so existing
dashboards keep working.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field

from .labels import LABEL_NAMES, Label


@dataclass
class RunSummary:
    """Tallies for one triage pass: labels applied and the bookkeeping counts behind them."""

    tagged: Counter[Label] = field(default_factory=Counter)
    reconciled: int = 0
    corrected: int = 0
    escalated: int = 0
    cleared: int = 0
    model_calls: int = 0
    errors: int = 0

    @property
    def total_tagged(self) -> int:
        """The total number of messages tagged across all labels this run."""
        return sum(self.tagged.values())

    def format_line(self) -> str:
        """Render the single-line run summary the scheduler and Nagios key on."""
        parts = ", ".join(
            f"{count} {LABEL_NAMES[label]}"
            for label in sorted(self.tagged, reverse=True)
            for count in (self.tagged[label],)
            if count
        )
        breakdown = f" ({parts})" if parts else ""
        return (
            f"bento: {self.total_tagged} tagged{breakdown} | "
            f"{self.reconciled} reconciled, {self.corrected} corrected, "
            f"{self.escalated} escalated, {self.cleared} cleared | "
            f"{self.model_calls} model-calls | {self.errors} errors"
        )
