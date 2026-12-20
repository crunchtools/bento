# SPDX-License-Identifier: AGPL-3.0-or-later
"""The pipeline -- wires the layers into one idempotent triage pass.

    fetch  ->  reconcile  ->  correct  ->  clear archived  ->  classify untriaged
             (deterministic bookkeeping)                      (rules, then the gate,
                                                               then model consensus)

It produces a ``Plan`` (the label operations plus the run summary) separately from
applying it, so the whole pass is testable against in-memory fakes with no live
calls. ``run`` is the thin wrapper that hands the plan to the applier.

Mail is read through the ``MailReader`` protocol -- the live implementation reads
only headers through the Trentina gateway; the model never gets a write credential,
so the reader the model uses and the writer the applier uses are different objects.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol

from .applier import Applier, resolve_candidate
from .consensus import ConsensusClassifier
from .gate import recipient_ceiling
from .labels import Label
from .message import Message
from .metrics import RunSummary
from .rules import RuleEngine
from .threads import LabelOp, ThreadIndex, clear_archived
from .verdict import SEND_TO_JUDGMENT


class MailReader(Protocol):
    """Reads the three message sets a run needs. Headers only; never the body."""

    def labeled_inbox(self) -> list[Message]:
        """Inbox messages that already carry an action label."""
        ...

    def archived_labeled(self) -> list[Message]:
        """Archived (out-of-inbox) messages that still carry an action label."""
        ...

    def untriaged_inbox(self) -> list[Message]:
        """Inbox messages that carry no action label yet."""
        ...


@dataclass
class Plan:
    """A computed triage pass: the label operations to apply plus the run summary."""

    ops: list[LabelOp]
    summary: RunSummary


class Pipeline:
    """The label-triage pass: decide each inbox thread's label, model-free where the
    rules settle it and by model consensus otherwise, and emit the label operations.

    ``plan`` computes the operations without touching the mailbox; ``run`` applies
    them through the writer and returns the summary.
    """

    def __init__(
        self,
        rules: RuleEngine,
        consensus: ConsensusClassifier,
        owner_address: str,
        *,
        action_confidence_floor: float = 0.0,
    ) -> None:
        """Wire the deterministic rules, the model-consensus classifier and the mailbox
        owner. ``action_confidence_floor`` lowers an ``@Action`` below that consensus
        confidence to ``@Read`` (the costly error is a false ``@Action``); 0 trusts the
        consensus outright.
        """
        self._rules = rules
        self._consensus = consensus
        self._owner = owner_address.lower()
        self._floor = action_confidence_floor

    def plan(self, reader: MailReader) -> Plan:
        """Compute the label operations for the inbox without applying them, returning a
        ``Plan`` of the operations and a run summary. Read-only: the mailbox is untouched.
        """
        summary = RunSummary()
        ops: list[LabelOp] = []

        labeled = reader.labeled_inbox()
        index = ThreadIndex.build(labeled)
        by_id = {m.id: m for m in labeled}

        # 1. Reconcile threads that already disagree.
        summary.reconciled = sum(1 for labels in index.thread_labels.values() if len(labels) > 1)
        ops += index.reconcile()

        # 2. Correct header-proven mislabels (the one allowed demotion).
        ops += self._correct(index, by_id, summary)

        # 3. Clear inbox-only action labels off archived mail.
        clear_ops = clear_archived(reader.archived_labeled())
        summary.cleared = len(clear_ops)
        ops += clear_ops

        # 4. Classify untriaged inbox mail, resolving each against its thread.
        for msg in reader.untriaged_inbox():
            candidate = self._classify(msg, summary)
            placed = index.place(msg, candidate)
            if any(op.reason.startswith("escalate") for op in placed):
                summary.escalated += 1
            summary.tagged[index.current_label(msg.thread_id) or candidate] += 1
            ops += placed

        return Plan(ops=ops, summary=summary)

    def run(self, reader: MailReader, applier: Applier) -> RunSummary:
        """Compute the plan and apply it through ``applier``, returning the run summary."""
        plan = self.plan(reader)
        applier.apply(plan.ops)
        return plan.summary

    def _classify(self, msg: Message, summary: RunSummary) -> Label:
        outcome = self._rules.classify(msg)
        # Deterministic settlement is trusted and certain -- not gated, not floored.
        if isinstance(outcome.result, Label):
            return outcome.result
        # No rule, or a rule that explicitly defers: the model votes, code decides,
        # and the gate/floor lower (never raise) the result.
        verdict = self._consensus.classify(msg)
        summary.model_calls += 1
        return resolve_candidate(verdict, msg, self._owner, action_confidence_floor=self._floor)

    def _correct(
        self, index: ThreadIndex, by_id: dict[str, Message], summary: RunSummary
    ) -> list[LabelOp]:
        ops: list[LabelOp] = []
        for thread_id in list(index.thread_labels):
            current = index.current_label(thread_id)
            if current not in (Label.ACTION, Label.WAITING):
                continue
            msgs = [
                by_id[mid]
                for ids in index.thread_msgs[thread_id].values()
                for mid in ids
                if mid in by_id
            ]
            if not msgs:
                continue
            proven = self._proven_ceiling(msgs)
            if proven < current:
                corrected = index.correct(thread_id, proven)
                if corrected:
                    summary.corrected += 1
                    ops += corrected
        return ops

    def _proven_ceiling(self, msgs: list[Message]) -> Label:
        """The highest label the headers *prove* a thread may hold.

        Best case over the thread's messages: if any is a direct To: of the owner
        and not list mail the thread may be @Action; otherwise the gate caps it at
        @Read. A deterministic FYI rule (list/bulk/auto) lowers it further.
        """
        ceiling = max(recipient_ceiling(m, self._owner) for m in msgs)
        for m in msgs:
            result = self._rules.classify(m).result
            if isinstance(result, Label) and result < ceiling:
                ceiling = result
            elif result == SEND_TO_JUDGMENT:
                # A deferred message is not a deterministic proof of anything; it
                # cannot drive a demotion. Leave the ceiling where the gate set it.
                continue
        return ceiling
