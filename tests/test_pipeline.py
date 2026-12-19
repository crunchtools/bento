# SPDX-License-Identifier: AGPL-3.0-or-later
from bento.applier import Applier
from bento.consensus import ConsensusClassifier
from bento.labels import Label
from bento.pipeline import Pipeline
from bento.rules import RuleEngine

from ._fakes import OWNER, FakeReader, FakeWriter, FixedClassifier, msg

RULES = RuleEngine.from_raw(
    [
        {"name": "newsletter", "when": {"has_list_unsubscribe_no_list_id": True}, "then": "@FYI"},
        {"name": "list", "when": {"is_list_mail": True}, "then": "@Read"},
    ]
)


def _pipeline() -> Pipeline:
    consensus = ConsensusClassifier([FixedClassifier(Label.ACTION, 0.9)])
    return Pipeline(RULES, consensus, OWNER)


def test_full_pass_counts_and_writes():
    labeled = [
        # t1: a thread that drifted into two labels -> reconcile to ACTION, stays
        # (owner is direct To:, so correction leaves it).
        msg("a1", thread="t1", to=(OWNER,), labels=frozenset({Label.ACTION})),
        msg("a2", thread="t1", to=(OWNER,), labels=frozenset({Label.READ})),
        # t2: @Action but owner is only CC'd -> header-proven demotion to @Read.
        msg(
            "b1",
            thread="t2",
            to=("other@example.com",),
            cc=(OWNER,),
            sender="human@example.org",
            labels=frozenset({Label.ACTION}),
        ),
    ]
    archived = [msg("z1", in_inbox=False, labels=frozenset({Label.ACTION}))]
    untriaged = [
        msg("u1", thread="tN1", list_unsub=True),  # newsletter -> rule @FYI
        msg("u2", thread="tN2", to=(OWNER,), sender="human@example.org", subject="a question"),
        # reply landing on the (now @Read) t2, needing a response -> escalate.
        msg("u3", thread="t2", to=(OWNER,), sender="human@example.org", subject="re: a question"),
    ]
    reader = FakeReader(labeled=labeled, archived=archived, untriaged=untriaged)

    plan = _pipeline().plan(reader)
    s = plan.summary

    assert s.reconciled == 1
    assert s.corrected == 1
    assert s.cleared == 1
    assert s.escalated == 1
    assert s.model_calls == 2  # u2 and u3; u1 settled by a rule
    assert s.tagged[Label.FYI] == 1
    assert s.tagged[Label.ACTION] == 2
    assert s.total_tagged == 3

    writer = FakeWriter()
    Applier(writer).apply(plan.ops)
    assert writer.applied  # something was written


def test_summary_line_renders():
    reader = FakeReader(untriaged=[msg("u1", list_unsub=True)])
    s = _pipeline().plan(reader).summary
    line = s.format_line()
    assert line.startswith("bento: 1 tagged")
    assert "@FYI" in line
    assert "0 errors" in line
