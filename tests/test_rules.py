# SPDX-License-Identifier: AGPL-3.0-or-later
import pytest

from bento.labels import Label
from bento.rules import RuleEngine, parse_rules
from bento.verdict import SEND_TO_JUDGMENT

from ._fakes import msg

RAW = [
    {
        "name": "jira-direct-notification",
        "when": {
            "sender_equals": "jira@example.net",
            "subject_prefix": ["mentioned you", "assigned"],
        },
        "then": SEND_TO_JUDGMENT,
    },
    {
        "name": "jira-fyi",
        "when": {"sender_equals": "jira@example.net"},
        "then": "@FYI",
    },
    {
        "name": "calendar-noise",
        "when": {"subject_prefix": ["canceled:", "accepted:", "declined:"]},
        "then": "@FYI",
    },
    {
        "name": "newsletters",
        "when": {"has_list_unsubscribe_no_list_id": True},
        "then": "@FYI",
    },
    {
        "name": "moderation",
        "when": {"sender_glob": "*+msgappr@*"},
        "then": "@Action",
    },
    {
        "name": "list-traffic",
        "when": {"is_list_mail": True},
        "then": "@Read",
    },
]


@pytest.fixture
def engine() -> RuleEngine:
    return RuleEngine.from_raw(RAW)


def test_specific_row_wins_over_general(engine):
    # The direct-notification row precedes the catch-all jira row, so it defers.
    out = engine.classify(msg("1", sender="jira@example.net", subject="assigned BENTO-1 to you"))
    assert out.result == SEND_TO_JUDGMENT
    assert out.rule_name == "jira-direct-notification"


def test_general_jira_is_fyi(engine):
    out = engine.classify(msg("2", sender="jira@example.net", subject="status changed"))
    assert out.result is Label.FYI
    assert out.rule_name == "jira-fyi"


def test_calendar_prefix_case_insensitive(engine):
    out = engine.classify(msg("3", subject="Canceled: Weekly sync"))
    assert out.result is Label.FYI


def test_newsletter_signal(engine):
    out = engine.classify(msg("4", list_unsub=True))
    assert out.result is Label.FYI


def test_newsletter_signal_not_fired_when_list_id_present(engine):
    # A List-Id means it is list traffic, not a bulk newsletter -> @Read row.
    out = engine.classify(msg("5", list_unsub=True, list_id="rhel-devel.example.com"))
    assert out.result is Label.READ


def test_moderation_glob(engine):
    out = engine.classify(msg("6", sender="ubi+msgappr@example.com"))
    assert out.result is Label.ACTION


def test_no_match_returns_none(engine):
    out = engine.classify(msg("7", sender="human@example.org", subject="quick question"))
    assert out.result is None
    assert out.rule_name is None


def test_domain_suffix_match():
    eng = RuleEngine.from_raw(
        [{"name": "vendor", "when": {"sender_domain": "fidelity.com"}, "then": "@FYI"}]
    )
    assert eng.classify(msg("a", sender="x@mail.fidelity.com")).result is Label.FYI
    assert eng.classify(msg("b", sender="x@notfidelity.com")).result is None


def test_empty_when_is_rejected():
    with pytest.raises(ValueError, match="no predicates"):
        parse_rules([{"name": "bad", "when": {}, "then": "@FYI"}])


def test_unknown_predicate_is_rejected():
    with pytest.raises(ValueError, match="unknown predicates"):
        parse_rules([{"name": "bad", "when": {"sender_is": "x"}, "then": "@FYI"}])


def test_unknown_label_is_rejected():
    with pytest.raises(ValueError, match="unknown 'then'"):
        parse_rules([{"name": "bad", "when": {"is_list_mail": True}, "then": "@Nope"}])
