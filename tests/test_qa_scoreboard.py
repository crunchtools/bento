# SPDX-License-Identifier: AGPL-3.0-or-later
"""Unit tests for the Basic QA scoreboard (src/bento/qa_scoreboard.py).

The scoreboard reads the newest run file per platform from docs/manual-qa/runs/, scores
each platform against the 0.10.0 goal (a 10/10 run on one build), writes SCOREBOARD.md,
and exits 0 only when every platform is 10/10 on the same single build. These tests drive
the real public API (read_build, parse, Run, latest, goal_met, main) off run files built
in tmp_path, and assert the behaviour the code actually implements.
"""

from __future__ import annotations

from pathlib import Path

from bento.qa_scoreboard import (
    CASES,
    MIXED,
    SCOREBOARD,
    UNKNOWN,
    Row,
    Run,
    goal_met,
    latest,
    main,
    parse,
    read_build,
)

SHA_A = "abc1234"
SHA_B = "def5678"


def write_run(
    runs_dir: Path,
    name: str,
    *,
    header_build: str | None = SHA_A,
    rows=None,
    trailing: str = "",
) -> Path:
    """Write a run file in the FRAMEWORK.md format and return its path.

    ``header_build=None`` omits the ``- Build:`` header line entirely. ``rows`` is a list of
    (case, result, build, evidence) tuples; ``trailing`` is appended after the case table.
    """
    lines: list[str] = []
    if header_build is not None:
        lines.append(f"- Build: {header_build}")
    lines += ["", "| Case | Result | Build | Evidence |", "|---|---|---|---|"]
    for case, result, build, evidence in rows or []:
        lines.append(f"| {case} | {result} | {build} | {evidence} |")
    if trailing:
        lines += ["", trailing]
    path = runs_dir / name
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def passing_rows(sha: str = SHA_A):
    return [(c, "pass", sha, f"evidence for {c}") for c in CASES]


def write_passing_platform(runs_dir: Path, platform: str, sha: str = SHA_A) -> Path:
    return write_run(
        runs_dir,
        f"{platform}-2027-01-01-run1.md",
        header_build=sha,
        rows=passing_rows(sha),
    )


# --- read_build --------------------------------------------------------------


def test_read_build_truncates_sha_to_seven():
    assert read_build("ran on abcdef1234567890 today") == "abcdef1"


def test_read_build_joins_distinct_shas_with_plus_in_order():
    assert read_build(f"{SHA_A} then {SHA_B}") == f"{SHA_A}+{SHA_B}"


def test_read_build_dedups_repeats_preserving_order():
    assert read_build(f"{SHA_A} {SHA_B} {SHA_A}") == f"{SHA_A}+{SHA_B}"


def test_read_build_without_sha_is_unknown():
    assert read_build("see the recording, no commit noted") == UNKNOWN


# --- parse: valid table ------------------------------------------------------


def test_parse_valid_table_is_fully_passing_on_one_build(tmp_path):
    path = write_run(tmp_path, "gmail-2027-01-01-run1.md", rows=passing_rows(SHA_A))
    run = parse(path, "gmail")
    assert run.platform == "gmail"
    assert run.header_build == SHA_A
    assert set(run.rows) == set(CASES)
    assert run.passed == len(CASES)
    assert run.build == SHA_A
    assert run.one_build is True
    assert run.counts is True
    assert run.open_cases() == []


def test_parse_stops_at_step_tables_after_the_case_table(tmp_path):
    # A second table below the case table must not be read as more results.
    extra = f"| Case | Result | Build | Evidence |\n|---|---|---|---|\n| B1 | fail | {SHA_B} | later |"
    path = write_run(tmp_path, "gmail-2027-01-01-run1.md", rows=passing_rows(SHA_A), trailing=extra)
    run = parse(path, "gmail")
    assert run.rows["B1"].result == "pass"
    assert run.rows["B1"].build == SHA_A


# --- parse: malformed / missing / duplicate rows -----------------------------


def test_parse_unknown_result_becomes_question_mark(tmp_path):
    rows = [("B1", "wat", SHA_A, "bogus"), *passing_rows(SHA_A)[1:]]
    path = write_run(tmp_path, "gmail-2027-01-01-run1.md", rows=rows)
    run = parse(path, "gmail")
    assert run.rows["B1"].result == "?"
    # "?" is not a pass, so the platform no longer counts.
    assert run.passed == len(CASES) - 1
    assert run.counts is False


def test_parse_missing_rows_are_open_and_block_one_build(tmp_path):
    rows = passing_rows(SHA_A)[:5]  # only B1..B5
    path = write_run(tmp_path, "gmail-2027-01-01-run1.md", rows=rows)
    run = parse(path, "gmail")
    assert run.passed == 5
    assert set(run.rows) == {f"B{i}" for i in range(1, 6)}
    assert run.open_cases() == [f"B{i}" for i in range(6, 11)]
    assert run.one_build is False  # rows != the full CASES set
    assert run.counts is False


def test_parse_duplicate_case_keeps_the_first_row(tmp_path):
    rows = [("B1", "pass", SHA_A, "first"), ("B1", "fail", SHA_B, "second"), *passing_rows(SHA_A)[1:]]
    path = write_run(tmp_path, "gmail-2027-01-01-run1.md", rows=rows)
    run = parse(path, "gmail")
    assert run.rows["B1"].result == "pass"
    assert run.rows["B1"].build == SHA_A
    assert run.rows["B1"].evidence == "first"


# --- parse: header build / mixed / unknown builds ----------------------------


def test_absent_header_build_makes_consistent_rows_mixed(tmp_path):
    # With no "- Build:" line the header is UNKNOWN, which joins the row builds; so even a
    # fully-consistent set of rows reads as MIXED and does not count.
    path = write_run(tmp_path, "gmail-2027-01-01-run1.md", header_build=None, rows=passing_rows(SHA_A))
    run = parse(path, "gmail")
    assert run.header_build == UNKNOWN
    assert run.build == MIXED
    assert run.one_build is False
    assert run.counts is False


def test_rows_on_different_builds_are_mixed(tmp_path):
    rows = [("B1", "pass", SHA_A, "a"), ("B2", "pass", SHA_B, "b"), *passing_rows(SHA_A)[2:]]
    path = write_run(tmp_path, "gmail-2027-01-01-run1.md", header_build=SHA_A, rows=rows)
    run = parse(path, "gmail")
    assert run.build == MIXED
    assert run.counts is False


def test_header_naming_two_builds_is_mixed(tmp_path):
    # A header that itself names two commits ("+") is MIXED regardless of the rows.
    path = write_run(
        tmp_path,
        "gmail-2027-01-01-run1.md",
        header_build=f"{SHA_A} {SHA_B}",
        rows=passing_rows(SHA_A),
    )
    run = parse(path, "gmail")
    assert run.header_build == f"{SHA_A}+{SHA_B}"
    assert run.build == MIXED
    assert run.counts is False


def test_row_build_without_sha_reads_unknown(tmp_path):
    rows = [("B1", "pass", "TBD", "no commit"), *passing_rows(SHA_A)[1:]]
    path = write_run(tmp_path, "gmail-2027-01-01-run1.md", rows=rows)
    run = parse(path, "gmail")
    assert run.rows["B1"].build == UNKNOWN
    assert run.build == MIXED  # {unknown, abc1234} -> more than one build


# --- latest-run selection ----------------------------------------------------


def test_latest_prefers_the_newer_date(tmp_path):
    write_run(tmp_path, "gmail-2027-01-01-run9.md", rows=passing_rows(SHA_A))
    write_run(tmp_path, "gmail-2027-01-02-run1.md", rows=[("B1", "fail", SHA_B, "newer")])
    runs = latest(tmp_path)
    assert set(runs) == {"gmail"}
    assert runs["gmail"].path.name == "gmail-2027-01-02-run1.md"


def test_latest_prefers_the_higher_run_number_on_one_date(tmp_path):
    write_run(tmp_path, "gmail-2027-01-01-run1.md", rows=passing_rows(SHA_A))
    write_run(tmp_path, "gmail-2027-01-01-run2.md", rows=[("B1", "fail", SHA_B, "newer")])
    runs = latest(tmp_path)
    assert runs["gmail"].path.name == "gmail-2027-01-01-run2.md"


def test_latest_ignores_unknown_platforms_and_scoreboard(tmp_path):
    write_passing_platform(tmp_path, "gmail")
    write_run(tmp_path, "foobar-2027-01-01-run1.md", rows=passing_rows(SHA_A))
    (tmp_path / SCOREBOARD).write_text("# stale\n", encoding="utf-8")
    runs = latest(tmp_path)
    assert set(runs) == {"gmail"}


def test_latest_run_numbered_file_beats_a_plain_dated_file(tmp_path):
    # A file with no run label scores run-number 0, so any run<N> on the same date wins.
    write_run(tmp_path, "gmail-2027-01-01.md", rows=[("B1", "fail", SHA_B, "plain")])
    write_run(tmp_path, "gmail-2027-01-01-run1.md", rows=passing_rows(SHA_A))
    runs = latest(tmp_path)
    assert runs["gmail"].path.name == "gmail-2027-01-01-run1.md"


# --- goal_met ----------------------------------------------------------------


def test_goal_met_when_all_five_are_ten_of_ten_on_one_build(tmp_path):
    for platform in ("gmail", "slack", "messenger", "linkedin", "messages"):
        write_passing_platform(tmp_path, platform, SHA_A)
    assert goal_met(latest(tmp_path)) is True


def test_goal_unmet_when_one_platform_is_on_a_different_build(tmp_path):
    for platform in ("gmail", "slack", "messenger", "linkedin"):
        write_passing_platform(tmp_path, platform, SHA_A)
    write_passing_platform(tmp_path, "messages", SHA_B)  # all 10/10, but a second build
    assert goal_met(latest(tmp_path)) is False


def test_goal_unmet_when_a_platform_is_absent(tmp_path):
    for platform in ("gmail", "slack", "messenger", "linkedin"):
        write_passing_platform(tmp_path, platform, SHA_A)
    assert goal_met(latest(tmp_path)) is False


# --- CLI entrypoint: output file + exit status -------------------------------


def test_main_met_goal_writes_scoreboard_and_exits_zero(tmp_path):
    for platform in ("gmail", "slack", "messenger", "linkedin", "messages"):
        write_passing_platform(tmp_path, platform, SHA_A)
    status = main(["--runs", str(tmp_path)])
    assert status == 0
    written = (tmp_path / SCOREBOARD).read_text(encoding="utf-8")
    assert written.startswith("# Basic QA scoreboard")
    assert "GOAL MET." in written


def test_main_unmet_goal_writes_scoreboard_and_exits_one(tmp_path):
    write_passing_platform(tmp_path, "gmail", SHA_A)  # only one platform present
    status = main(["--runs", str(tmp_path)])
    assert status == 1
    written = (tmp_path / SCOREBOARD).read_text(encoding="utf-8")
    assert written.startswith("# Basic QA scoreboard")
    assert "Goal: 10/10 on all five, one build." in written
    assert "GOAL MET." not in written


def test_main_open_flag_lists_unpassed_cases(tmp_path, capsys):
    write_run(tmp_path, "gmail-2027-01-01-run1.md", rows=passing_rows(SHA_A)[:5])
    status = main(["--runs", str(tmp_path), "--open"])
    assert status == 1
    out = capsys.readouterr().out
    assert "gmail B6" in out  # an open case is listed with the --open flag


# --- small dataclass sanity --------------------------------------------------


def test_run_build_single_when_header_and_rows_agree():
    run = Run(platform="gmail", path=Path("x.md"), header_build=SHA_A)
    run.rows = {c: Row("pass", SHA_A, "e") for c in CASES}
    assert run.build == SHA_A
    assert run.one_build is True
    assert run.counts is True
