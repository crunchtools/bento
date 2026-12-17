# SPDX-License-Identifier: AGPL-3.0-or-later
from bento.applier import Applier, resolve_candidate
from bento.labels import Label
from bento.threads import LabelOp
from bento.verdict import Verdict

from ._fakes import OWNER, FakeWriter, msg


def test_gate_lowers_model_overreach():
    # Model says @Action, but owner is only CC'd -> code lowers it to @Read.
    v = Verdict(Label.ACTION, 0.99, "model")
    cc_only = msg("1", to=("other@example.com",), cc=(OWNER,))
    assert resolve_candidate(v, cc_only, OWNER) is Label.READ


def test_action_survives_when_direct_and_confident():
    v = Verdict(Label.ACTION, 0.9, "model")
    assert resolve_candidate(v, msg("2", to=(OWNER,)), OWNER) is Label.ACTION


def test_confidence_floor_demotes_shaky_action():
    v = Verdict(Label.ACTION, 0.5, "model")
    direct = msg("3", to=(OWNER,))
    assert resolve_candidate(v, direct, OWNER, action_confidence_floor=0.8) is Label.READ
    # Below floor only affects @Action; a confident-enough one stays.
    confident = Verdict(Label.ACTION, 0.9, "m")
    assert resolve_candidate(confident, direct, OWNER, action_confidence_floor=0.8) is Label.ACTION


def test_applier_skips_noops_and_writes_rest():
    writer = FakeWriter()
    applier = Applier(writer)
    ops = [
        LabelOp("a", add=frozenset({Label.READ})),
        LabelOp("b"),  # noop
    ]
    n = applier.apply(ops)
    assert n == 1
    assert [o.message_id for o in writer.applied] == ["a"]
