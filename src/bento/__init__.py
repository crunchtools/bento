# SPDX-License-Identifier: AGPL-3.0-or-later
"""Bento -- rules-first, model-fallback inbox triage.

Mise en place for a mailbox: pre-sort the inbox so it opens to populated action
panes. A deterministic rule engine settles the obvious mail for free; only the
ambiguous human mail reaches a decorrelated model consensus; and code -- never the
model -- holds the only write pen (constitution A1/A2).
"""

from __future__ import annotations

from .config import Config
from .consensus import Classifier, ConsensusClassifier
from .labels import LABEL_NAMES, Label
from .message import Message
from .metrics import RunSummary
from .pipeline import MailReader, Pipeline, Plan
from .predraft import DraftOptions, DraftRun, ReplyDecision, needs_reply
from .rules import RuleEngine
from .threads import LabelOp
from .verdict import SEND_TO_JUDGMENT, Verdict

__all__ = [
    "LABEL_NAMES",
    "SEND_TO_JUDGMENT",
    "Classifier",
    "Config",
    "ConsensusClassifier",
    "DraftOptions",
    "DraftRun",
    "Label",
    "LabelOp",
    "MailReader",
    "Message",
    "Pipeline",
    "Plan",
    "ReplyDecision",
    "RuleEngine",
    "RunSummary",
    "Verdict",
    "needs_reply",
]

__version__ = "0.2.1"
