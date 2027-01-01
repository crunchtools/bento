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


def _run(folder, platform, statuses, *, builds=("abc1234",) * 10, label="run1", header="abc1234"):
    rows = "\n".join(f"| B{n} | {s} | {b} | note |" for n, (s, b) in enumerate(zip(statuses, builds, strict=True), 1))
    (folder / f"{platform}-2030-01-02-{label}.md").write_text(
        f"- Build: {header}\n- Extension: 0.9.0\n- Run by: a seat\n- Date: 2030-01-02\n\n"
        f"| Case | Result | Build | Evidence |\n|---|---|---|---|\n{rows}\n\n"
        "## Steps\n\n| Step | Result | What was seen |\n|---|---|---|\n| B1 | fail | a step row, not a result |\n"
    )


def _all_pass(folder):
    for p in qa_scoreboard.PLATFORMS:
        _run(folder, p, ["pass"] * 10)


def test_scoreboard_goal_needs_ten_of_ten_on_all_five_on_one_build(tmp_path):
    _all_pass(tmp_path)
    assert qa_scoreboard.goal_met(qa_scoreboard.latest(tmp_path))
    _run(tmp_path, "slack", ["pass"] * 9 + ["blocked"], label="run2")
    runs = qa_scoreboard.latest(tmp_path)
    assert runs["slack"].passed == 9 and not qa_scoreboard.goal_met(runs)
    _run(tmp_path, "slack", ["pass"] * 10, builds=["def5678"] * 10, header="def5678", label="run10")
    runs = qa_scoreboard.latest(tmp_path)
    assert runs["slack"].counts and not qa_scoreboard.goal_met(runs)  # a different build doesn't count


@pytest.mark.parametrize(
    ("builds", "header", "shown"),
    [
        (["abc1234"] * 9 + ["def5678"], "abc1234", "mixed"),  # one row on another build
        (["abc1234"] * 9 + ["abc1234, def5678"], "abc1234", "mixed"),  # one row's steps on two builds
        (["abc1234"] * 9 + ["unknown"], "abc1234", "mixed"),  # one row that doesn't say
        (["abc1234"] * 10, "def5678", "mixed"),  # the header names another build
        (["unknown"] * 10, "unknown", "unknown"),
    ],
)
def test_ten_passes_not_on_one_build_do_not_count(tmp_path, builds, header, shown):
    _all_pass(tmp_path)
    _run(tmp_path, "gmail", ["pass"] * 10, builds=builds, header=header, label="run2")
    runs = qa_scoreboard.latest(tmp_path)
    assert runs["gmail"].passed == 10 and runs["gmail"].build == shown
    assert not runs["gmail"].counts and not qa_scoreboard.goal_met(runs)


def test_a_file_in_another_shape_scores_nothing(tmp_path):
    (tmp_path / "gmail-2030-01-02-run1.md").write_text(
        "| Case | Result | Evidence |\n|---|---|---|\n| B1 | pass | x |\n"
    )
    run = qa_scoreboard.latest(tmp_path)["gmail"]
    assert run.passed == 0 and run.build == "unknown"


def test_the_script_writes_the_one_table(tmp_path):
    _run(tmp_path, "gmail", ["pass"] * 9 + ["pending"], builds=["abc1234"] * 9 + ["unknown"])
    assert qa_scoreboard.main(["--runs", str(tmp_path)]) == 1
    text = (tmp_path / "SCOREBOARD.md").read_text(encoding="utf-8")
    row = next(line for line in text.splitlines() if line.startswith("| [gmail]"))
    assert row.count("pass@abc1234") == 9 and "| pending@unknown | 9/10 | no, mixed |" in row
    assert "| slack | " in text and "no run" in text


# The runs recorded on 2027-01-01, converted to the format: every row is read, and its build is the file's own.
@pytest.mark.parametrize(
    ("name", "build", "passed"),
    [
        ("gmail-2027-01-01-run4", "mixed", 10),
        ("slack-2027-01-01-run4", "mixed", 10),
        ("messenger-2027-01-01-run4", "mixed", 10),
        ("linkedin-2027-01-01-run4", "mixed", 6),
        ("messages-2027-01-01-run2", "90a28f3", 9),
    ],
)
def test_the_first_runs_in_the_format(name, build, passed):
    run = qa_scoreboard.parse(QA / "runs" / f"{name}.md", name.split("-")[0])
    assert list(run.rows) == BASIC and all(r.result in qa_scoreboard.RESULTS for r in run.rows.values())
    assert (run.build, run.passed, run.counts) == (build, passed, False)
