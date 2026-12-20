# SPDX-License-Identifier: AGPL-3.0-or-later
from bento.labels import Label, highest


def test_ladder_order():
    assert Label.ACTION > Label.WAITING > Label.READ > Label.FYI
    assert Label.READ <= Label.READ
    assert not (Label.FYI > Label.READ)


def test_highest_picks_top_rung():
    assert highest({Label.FYI, Label.ACTION, Label.READ}) is Label.ACTION
    assert highest(set()) is None
    assert highest([Label.FYI]) is Label.FYI
