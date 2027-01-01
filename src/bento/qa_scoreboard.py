"""Basic QA scoreboard: where each platform stands against the 0.10.0 goal.

Scott's goal is a recorded 10/10 run of the single script
(FRAMEWORK.md, B1-B10) on every platform, all on the same build. This reads the
newest run file per platform in docs/manual-qa/runs/, prints one row per platform with each
case's result, writes the same board with every case's build to SCOREBOARD.md in that
folder, and exits 0 only when the goal is met.

    python3 src/bento/qa_scoreboard.py          # the board, from the repo root
    python3 src/bento/qa_scoreboard.py --open   # plus every case not yet passing

A run file is runs/<platform>-<date>-run<N>.md, in the one format FRAMEWORK.md sets under
"Recording a run": a ``- Build: <sha>`` header line, then one table with the columns
Case, Result, Build and Evidence. Only that table is read. A platform's build is shown when
its ten rows and its header all name the same one; otherwise it is ``mixed``, and the
platform doesn't count toward the goal. The newest file is the one with the latest date,
then the highest run number.
"""

from __future__ import annotations

import argparse
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

RUNS = Path("docs/manual-qa/runs")  # relative to the repo root, where the board is run
SCOREBOARD = "SCOREBOARD.md"
PLATFORMS = ("gmail", "slack", "messenger", "linkedin", "messages")
CASES = tuple(f"B{n}" for n in range(1, 11))
RESULTS = ("pass", "fail", "blocked", "pending")
COLUMNS = ["case", "result", "build", "evidence"]
HEADER_BUILD = re.compile(r"^- Build:(.*)$", re.MULTILINE)
SHA = re.compile(r"\b[0-9a-f]{7,40}\b")
NAME = re.compile(r"^(?P<platform>[a-z]+)-(?P<date>\d{4}-\d{2}-\d{2})(?:-(?P<label>.+))?\.md$")
UNKNOWN = "unknown"
MIXED = "mixed"


def read_build(text: str) -> str:
    """The commit a cell names; every commit, joined by +, when its steps ran on several."""
    return "+".join(dict.fromkeys(sha[:7] for sha in SHA.findall(text))) or UNKNOWN


@dataclass
class Row:
    result: str
    build: str
    evidence: str


@dataclass
class Run:
    platform: str
    path: Path
    header_build: str = UNKNOWN
    rows: dict[str, Row] = field(default_factory=dict)

    @property
    def passed(self) -> int:
        return sum(1 for row in self.rows.values() if row.result == "pass")

    @property
    def one_build(self) -> bool:
        return set(self.rows) == set(CASES) and self.build not in (UNKNOWN, MIXED)

    @property
    def build(self) -> str:
        builds = {row.build for row in self.rows.values()} | {self.header_build}
        if len(builds) > 1 or "+" in self.header_build:
            return MIXED
        return builds.pop()

    @property
    def counts(self) -> bool:
        """Whether this platform counts toward the goal: ten passes, all on one build."""
        return self.passed == len(CASES) and self.one_build

    def open_cases(self) -> list[str]:
        return [c for c in CASES if c not in self.rows or self.rows[c].result != "pass"]


def cells(line: str) -> list[str]:
    return [c.strip() for c in line.strip().removeprefix("|").removesuffix("|").split("|", len(COLUMNS) - 1)]


def parse(path: Path, platform: str) -> Run:
    text = path.read_text(encoding="utf-8")
    run = Run(platform, path)
    if m := HEADER_BUILD.search(text):
        run.header_build = read_build(m.group(1))
    in_table = False
    for line in text.splitlines():
        if not in_table:
            in_table = [c.lower() for c in cells(line)] == COLUMNS
            continue
        if not line.startswith("|"):
            break  # the case table is over; step tables further down are not results
        found = cells(line)
        if len(found) == len(COLUMNS) and found[0] in CASES:
            case, result, build, evidence = found
            run.rows.setdefault(case, Row(result if result in RESULTS else "?", read_build(build), evidence))
    return run


def latest(runs_dir: Path = RUNS) -> dict[str, Run]:
    found: dict[str, tuple[tuple[str, int, str], Path]] = {}
    for path in runs_dir.glob("*.md"):
        m = NAME.match(path.name)
        if not m or m.group("platform") not in PLATFORMS:
            continue
        number = re.fullmatch(r"run(\d+)", m.group("label") or "")
        key = (m.group("date"), int(number.group(1)) if number else 0, path.name)
        if m.group("platform") not in found or key > found[m.group("platform")][0]:
            found[m.group("platform")] = (key, path)
    return {p: parse(path, p) for p, (_, path) in found.items()}


def goal_met(runs: dict[str, Run]) -> bool:
    return (
        set(runs) == set(PLATFORMS)
        and all(r.counts for r in runs.values())
        and len({r.build for r in runs.values()}) == 1
    )


def summary(runs: dict[str, Run]) -> str:
    total = sum(r.passed for r in runs.values())
    counting = sum(1 for r in runs.values() if r.counts)
    return (
        f"Basic: {total}/{len(PLATFORMS) * len(CASES)} cases pass; "
        f"{counting}/{len(PLATFORMS)} platforms are 10/10 on one build. "
        + ("GOAL MET." if goal_met(runs) else "Goal: 10/10 on all five, one build.")
    )


def board(runs: dict[str, Run], show_open: bool = False) -> str:
    mark = {"pass": "✓", "fail": "✗", "blocked": "·", "pending": "…", "?": "?"}
    lines = [f"{'platform':<10} {'build':<8} " + " ".join(f"{c:>3}" for c in CASES) + "  score"]
    for p in PLATFORMS:
        r = runs.get(p)
        if r is None:
            lines.append(f"{p:<10} {'-':<8} " + " ".join(f"{'-':>3}" for _ in CASES) + "   0/10  no run")
            continue
        marks = " ".join(f"{mark[r.rows[c].result] if c in r.rows else '-':>3}" for c in CASES)
        lines.append(f"{p:<10} {r.build:<8} {marks}  {r.passed:>2}/10  {r.path.name}")
    lines.append(f"\n{summary(runs)}")
    lines.append("✓ pass  ✗ fail  · blocked  … pending  - no row in the run-file format")
    if show_open:
        lines += open_lines(runs)
    return "\n".join(lines)


def open_lines(runs: dict[str, Run]) -> list[str]:
    missing = Row("missing", UNKNOWN, "no row in the run-file format")
    lines = []
    for p in PLATFORMS:
        r = runs.get(p)
        if r is None:
            lines.append(f"  {p}: no run")
            continue
        for c in r.open_cases():
            row = r.rows.get(c, missing)
            lines.append(f"  {p} {c} {row.result}@{row.build}: {row.evidence}")
    return lines


def markdown(runs: dict[str, Run]) -> str:
    """The one table: every platform by every case, each cell result@build."""
    lines = [
        "# Basic QA scoreboard",
        "",
        "Written by `python3 src/bento/qa_scoreboard.py` from the newest run file per platform. Don't edit it by hand.",
        "",
        summary(runs),
        "",
        "| Platform | " + " | ".join(CASES) + " | Score | One build? |",
        "|---" * (len(CASES) + 3) + "|",
    ]
    for p in PLATFORMS:
        r = runs.get(p)
        if r is None:
            lines.append(f"| {p} | " + "- | " * len(CASES) + "0/10 | no run |")
            continue
        row = [f"{r.rows[c].result}@{r.rows[c].build}" if c in r.rows else "-" for c in CASES]
        one = f"yes, {r.build}" if r.one_build else f"no, {r.build}"
        lines.append(f"| [{p}]({r.path.name}) | " + " | ".join(row) + f" | {r.passed}/10 | {one} |")
    lines += [
        "",
        "Each cell is the result and the commit it ran on. Two commits joined by `+` mean the case's steps ran on "
        "both; `unknown` means the run file doesn't say. A platform counts toward the goal only at 10/10 with every "
        "row on one build.",
    ]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--open", action="store_true", help="list every case not yet passing, with its note")
    ap.add_argument("--runs", type=Path, default=RUNS, help="the runs folder (default: docs/manual-qa/runs)")
    args = ap.parse_args(argv)
    runs = latest(args.runs)
    print(board(runs, args.open))
    (args.runs / SCOREBOARD).write_text(markdown(runs), encoding="utf-8")
    return 0 if goal_met(runs) else 1


if __name__ == "__main__":
    sys.exit(main())
