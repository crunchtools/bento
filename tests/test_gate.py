# SPDX-License-Identifier: AGPL-3.0-or-later
from bento.gate import clamp, recipient_ceiling
from bento.labels import Label

from ._fakes import OWNER, msg


def test_direct_to_allows_action():
    assert recipient_ceiling(msg("1", to=(OWNER,)), OWNER) is Label.ACTION


def test_cc_only_caps_at_read():
    assert recipient_ceiling(msg("2", to=("other@example.com",), cc=(OWNER,)), OWNER) is Label.READ


def test_list_mail_caps_at_read_even_if_direct():
    m = msg("3", to=(OWNER,), list_id="rhel-devel.example.com")
    assert recipient_ceiling(m, OWNER) is Label.READ


def test_bulk_precedence_caps_at_read():
    assert recipient_ceiling(msg("4", to=(OWNER,), precedence="bulk"), OWNER) is Label.READ


def test_clamp_lowers_only():
    assert clamp(Label.ACTION, Label.READ) is Label.READ
    assert clamp(Label.FYI, Label.READ) is Label.FYI
    assert clamp(Label.READ, Label.ACTION) is Label.READ
