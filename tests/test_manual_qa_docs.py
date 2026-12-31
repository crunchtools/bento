# SPDX-License-Identifier: AGPL-3.0-or-later
"""Guards on the manual-QA docs (docs/manual-qa/).

Manual QA is defined by one framework: ten Basic cases (B1-B10) and eleven Enhanced
cases (E1-E11) that run identically on every platform. Each platform file holds only
that platform's click-and-see scripts for exactly those twenty-one cases. The bar and
the scoring live in FRAMEWORK.md, and the Spec-Kit conventions point at it. These
tests fail if a platform file drifts out of the shared set, if an id is dropped,
duplicated or renumbered, or if the framework pointer is lost.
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
ENHANCED = [f"E{i}" for i in range(1, 12)]
EXPECTED = BASIC + ENHANCED

_CASE = re.compile(r"^### ([BE]\d+):", re.MULTILINE)


@pytest.mark.parametrize("platform", PLATFORMS)
def test_platform_file_has_exactly_the_shared_cases(platform: str):
    ids = _CASE.findall((QA / f"{platform}.md").read_text(encoding="utf-8"))
    assert ids == EXPECTED, f"{platform}.md must carry exactly B1-B10 then E1-E11 and no others; got {ids}"


def test_every_platform_runs_the_same_cases():
    sets = {p: _CASE.findall((QA / f"{p}.md").read_text(encoding="utf-8")) for p in PLATFORMS}
    assert len({tuple(v) for v in sets.values()}) == 1, f"the case sets differ across platforms: {sets}"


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
