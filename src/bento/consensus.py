# SPDX-License-Identifier: AGPL-3.0-or-later
"""Model consensus -- the fallback layer, for human mail the rules don't settle.

Only the residue reaches a model: mail addressed to a person that no deterministic
rule classified. Each vote is an independent classification; **code**, here, tallies
them into one verdict (constitution A1 -- a model may judge, but code turns the
answer into the decision). The votes must be *decorrelated* to be worth counting:
run them at a spread of temperatures, or across different models. Three identical
calls agree trivially and tell you nothing.

Voting resolves as:

- **Unanimous** -> apply, high confidence.
- **Split** (any disagreement) -> hand that one message to a stronger ``escalator``
  model, whose vote decides. A 2-1 split is a real signal the mail is borderline,
  and the cheap voters should not get the final say on it.
- **Split with no escalator configured** -> take the plurality; on a dead tie,
  take the *lower* label, because inventing @Action on a tie is the costly error.

The caller still measures the end-to-end false-negative rate on real triaged mail
before trusting auto-apply (constitution C2/G2); this module only makes the tally
deterministic and the confidence meaningful.
"""

from __future__ import annotations

from collections import Counter
from statistics import mean
from typing import Protocol

from .labels import Label
from .message import Message
from .verdict import Verdict


class Classifier(Protocol):
    """Anything that can propose a label for a message (a model vote, a fake)."""

    def classify(self, message: Message) -> Verdict:
        """Return this voter's proposed label and confidence for ``message``."""
        ...


class ConsensusClassifier:
    """Tallies decorrelated voters into one verdict, escalating genuine splits."""

    def __init__(
        self,
        voters: list[Classifier],
        escalator: Classifier | None = None,
    ) -> None:
        if not voters:
            raise ValueError("consensus needs at least one voter")
        self._voters = voters
        self._escalator = escalator

    def classify(self, message: Message) -> Verdict:
        """Tally the voters into one verdict: unanimous applies, a split escalates or
        falls back to plurality (lower label on a tie)."""
        votes = [voter.classify(message) for voter in self._voters]
        counts = Counter(vote.label for vote in votes)
        top_label, top_count = counts.most_common(1)[0]

        if top_count == len(votes):
            agreeing = [v.confidence for v in votes]
            return Verdict(
                label=top_label,
                confidence=mean(agreeing),
                reason=f"consensus-unanimous:{len(votes)}",
            )

        # Not unanimous: a real split. Prefer a stronger model's call.
        if self._escalator is not None:
            decided = self._escalator.classify(message)
            return Verdict(
                label=decided.label,
                confidence=decided.confidence,
                reason="consensus-escalated",
            )

        # No escalator: plurality, breaking a dead tie toward the lower label.
        winner = _plurality(counts)
        agreeing = [v.confidence for v in votes if v.label == winner]
        return Verdict(
            label=winner,
            confidence=(top_count / len(votes)) * mean(agreeing),
            reason=f"consensus-plurality:{top_count}/{len(votes)}",
        )


def _plurality(counts: Counter[Label]) -> Label:
    """Highest-count label; on a tie, the lowest label on the ladder."""
    best = max(counts.values())
    tied = [label for label, count in counts.items() if count == best]
    return min(tied)
