# SPDX-License-Identifier: AGPL-3.0-or-later
import pytest

from bento.consensus import ConsensusClassifier
from bento.labels import Label
from bento.verdict import Verdict

from ._fakes import FixedClassifier, msg


class SeqClassifier:
    """Returns verdicts from a list in order of call (one per message is enough)."""

    def __init__(self, label: Label, confidence: float = 0.8) -> None:
        self.v = Verdict(label=label, confidence=confidence, reason="seq")

    def classify(self, message):  # noqa: ARG002
        return self.v


def test_requires_a_voter():
    with pytest.raises(ValueError, match="at least one voter"):
        ConsensusClassifier([])


def test_unanimous_applies():
    c = ConsensusClassifier([FixedClassifier(Label.READ, 0.9)] * 3)
    v = c.classify(msg("1"))
    assert v.label is Label.READ
    assert v.reason == "consensus-unanimous:3"
    assert v.confidence == pytest.approx(0.9)


def test_split_escalates_to_stronger_model():
    voters = [
        FixedClassifier(Label.ACTION),
        FixedClassifier(Label.ACTION),
        FixedClassifier(Label.READ),
    ]
    escalator = FixedClassifier(Label.READ, 0.95)
    c = ConsensusClassifier(voters, escalator=escalator)
    v = c.classify(msg("2"))
    # Even though the voters' majority was @Action, the escalator decides.
    assert v.label is Label.READ
    assert v.reason == "consensus-escalated"
    assert v.confidence == pytest.approx(0.95)


def test_split_without_escalator_takes_plurality():
    voters = [
        FixedClassifier(Label.ACTION),
        FixedClassifier(Label.ACTION),
        FixedClassifier(Label.READ),
    ]
    c = ConsensusClassifier(voters)
    v = c.classify(msg("3"))
    assert v.label is Label.ACTION
    assert v.reason == "consensus-plurality:2/3"


def test_dead_tie_breaks_toward_lower_label():
    voters = [
        FixedClassifier(Label.ACTION),
        FixedClassifier(Label.READ),
        FixedClassifier(Label.FYI),
    ]
    c = ConsensusClassifier(voters)
    v = c.classify(msg("4"))
    assert v.label is Label.FYI  # lowest of the three-way tie
