# SPDX-License-Identifier: AGPL-3.0-or-later
"""Guards on the manual-QA docs (docs/manual-qa/).

Manual QA is one script for every platform: ten Basic cases (B1-B10) and twelve
Enhanced cases (E1-E12) in FRAMEWORK.md, with per-platform text only in its Platform
facts table. Per-platform copies drifted and narrowed the cases (Scott, 2027-01-01), so
these tests fail if one comes back, if an id is dropped, duplicated or renumbered, or
if the framework pointer is lost.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

QA = Path(__file__).resolve().parent.parent / "docs" / "manual-qa"
FRAMEWORK = QA / "FRAMEWORK.md"
README = QA / "README.md"
CONVENTIONS = Path(__file__).resolve().parent.parent / ".specify" / "memory" / "conventions.md"

PLATFORMS = ["gmail", "slack", "messages", "messenger", "linkedin"]
BASIC = [f"B{i}" for i in range(1, 11)]
ENHANCED = [f"E{i}" for i in range(1, 13)]
EXPECTED = BASIC + ENHANCED

_SCRIPT_CASE = re.compile(r"^\*\*([BE]\d+):", re.MULTILINE)


def test_the_script_has_exactly_the_cases_once():
    ids = _SCRIPT_CASE.findall(FRAMEWORK.read_text(encoding="utf-8"))
    assert ids == EXPECTED, f"FRAMEWORK.md's script must carry exactly B1-B10 then E1-E12 once each; got {ids}"


@pytest.mark.parametrize("platform", PLATFORMS)
def test_no_per_platform_script_copy(platform: str):
    assert not (QA / f"{platform}.md").exists(), (
        f"{platform}.md is a per-platform copy of the script; put the fact in Platform facts"
    )


def test_framework_is_the_single_source():
    text = FRAMEWORK.read_text(encoding="utf-8")
    for cid in EXPECTED:
        assert re.search(rf"\b{cid}\b", text), f"FRAMEWORK.md never names {cid}"
    assert "10 of 10" in text, "FRAMEWORK.md must state the Basic 10/10 bar"


def test_readme_points_at_the_framework():
    assert "FRAMEWORK.md" in README.read_text(encoding="utf-8")


def test_conventions_points_at_the_framework():
    text = CONVENTIONS.read_text(encoding="utf-8")
    assert "## Manual QA: Basic and Enhanced" in text
    assert "docs/manual-qa/FRAMEWORK.md" in text
