# SPDX-License-Identifier: AGPL-3.0-or-later
from bento.labels import Label
from bento.threads import ThreadIndex, clear_archived

from ._fakes import msg


def _labeled(id, thread, label):
    return msg(id, thread=thread, labels=frozenset({label}))


def test_build_and_current_label():
    idx = ThreadIndex.build([_labeled("a", "t1", Label.READ), _labeled("b", "t1", Label.ACTION)])
    assert idx.current_label("t1") is Label.ACTION
    assert idx.current_label("missing") is None


def test_reconcile_collapses_to_highest():
    idx = ThreadIndex.build([_labeled("a", "t1", Label.READ), _labeled("b", "t1", Label.FYI)])
    ops = idx.reconcile()
    # Both losers removed, winner (READ) added where needed.
    assert idx.current_label("t1") is Label.READ
    assert idx.thread_labels["t1"] == {Label.READ}
    # The FYI message gets READ added and FYI removed.
    changed = {o.message_id: o for o in ops}
    assert Label.READ in changed["b"].add
    assert Label.FYI in changed["b"].remove


def test_place_new_thread():
    idx = ThreadIndex.build([])
    ops = idx.place(msg("n1", thread="tN"), Label.READ)
    assert [o.reason for o in ops] == ["new-thread"]
    assert idx.current_label("tN") is Label.READ


def test_place_lower_candidate_does_not_demote():
    idx = ThreadIndex.build([_labeled("a", "t1", Label.ACTION)])
    ops = idx.place(msg("n", thread="t1"), Label.READ)
    assert idx.current_label("t1") is Label.ACTION
    assert ops[0].reason == "no-demote-on-judgment"
    assert Label.ACTION in ops[0].add


def test_place_higher_candidate_escalates_whole_thread():
    idx = ThreadIndex.build([_labeled("a", "t1", Label.READ), _labeled("b", "t1", Label.READ)])
    ops = idx.place(msg("n", thread="t1"), Label.ACTION)
    assert idx.current_label("t1") is Label.ACTION
    # Old READ messages get ACTION added and READ removed; new message gets ACTION.
    reasons = {o.reason for o in ops}
    assert "escalate-new" in reasons
    assert "escalate-thread" in reasons
    for o in ops:
        if o.reason == "escalate-thread":
            assert Label.READ in o.remove and Label.ACTION in o.add


def test_correct_is_the_only_demotion():
    idx = ThreadIndex.build([_labeled("a", "t1", Label.ACTION)])
    ops = idx.correct("t1", Label.READ)
    assert idx.current_label("t1") is Label.READ
    assert ops and all(Label.ACTION in o.remove for o in ops)


def test_correct_refuses_to_raise():
    idx = ThreadIndex.build([_labeled("a", "t1", Label.READ)])
    assert idx.correct("t1", Label.ACTION) == []


def test_clear_archived_strips_all_action_labels():
    archived = [
        msg("x", in_inbox=False, labels=frozenset({Label.ACTION})),
        msg("y", in_inbox=False, labels=frozenset()),
    ]
    ops = clear_archived(archived)
    assert len(ops) == 1
    assert ops[0].message_id == "x"
    assert Label.ACTION in ops[0].remove
