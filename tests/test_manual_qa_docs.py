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

from bento import qa_scoreboard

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


def _run(folder, platform, statuses, build="abc1234", label=""):
    rows = "\n".join(f"| B{n} | {s} | note |" for n, s in enumerate(statuses, 1))
    name = f"{platform}-2030-01-02{'-' + label if label else ''}.md"
    (folder / name).write_text(f"- Bento: build {build}\n\n| Case | Result | Note |\n|---|---|---|\n{rows}\n")


def test_scoreboard_goal_needs_ten_of_ten_on_all_five_on_one_build(tmp_path):
    for p in qa_scoreboard.PLATFORMS:
        _run(tmp_path, p, ["pass"] * 10)
    assert qa_scoreboard.goal_met(qa_scoreboard.latest(tmp_path))
    _run(tmp_path, "slack", ["pass"] * 9 + ["blocked"], label="run2")
    runs = qa_scoreboard.latest(tmp_path)
    assert runs["slack"].passed == 9 and not qa_scoreboard.goal_met(runs)
    _run(tmp_path, "slack", ["pass"] * 10, build="def5678", label="run3")
    assert not qa_scoreboard.goal_met(qa_scoreboard.latest(tmp_path))  # a different build doesn't count
