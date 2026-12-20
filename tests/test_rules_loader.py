# SPDX-License-Identifier: AGPL-3.0-or-later
from pathlib import Path

import pytest

from bento.labels import Label
from bento.rules import load_rules_file

from ._fakes import msg


def test_load_rules_file_classifies(tmp_path):
    f = tmp_path / "rules.yaml"
    f.write_text(
        "rules:\n"
        "  - name: vendor\n"
        "    when:\n"
        "      sender_domain: vendor.example.com\n"
        '    then: "@FYI"\n'
    )
    engine = load_rules_file(f)
    outcome = engine.classify(msg("m1", sender="billing@vendor.example.com"))
    assert outcome.result is Label.FYI
    assert outcome.rule_name == "vendor"


def test_load_example_rules_file():
    example = Path(__file__).resolve().parent.parent / "examples" / "rules.example.yaml"
    engine = load_rules_file(example)
    # The example routes bulk list traffic to @Read.
    outcome = engine.classify(msg("m1", sender="list@example.com", precedence="list"))
    assert outcome.result is Label.READ


def test_load_rules_file_rejects_non_list(tmp_path):
    f = tmp_path / "bad.yaml"
    f.write_text("rules: not-a-list\n")
    with pytest.raises(ValueError, match="rules"):
        load_rules_file(f)
