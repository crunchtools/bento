"""Basic QA scoreboard: where each platform stands against the 0.10.0 goal.

Scott's goal is a recorded 10/10 run of the single script
(FRAMEWORK.md, B1-B10) on every platform, all on the same build. This reads the
newest run file per platform in docs/manual-qa/runs/, prints one row per platform with each
case's result, and exits 0 only when the goal is met.

    python3 src/bento/qa_scoreboard.py          # the board, from the repo root
    python3 src/bento/qa_scoreboard.py --open   # plus every case not yet passing

A run file is runs/<platform>-<date>[-<label>].md. Its case table has one row
per case, ``| B<n> | pass/fail/blocked | note |``, and its header names the
build as ``build <sha>`` or ``commit <sha>``. Later files win: files are ordered by date, then by
modification time.
"""

from __future__ import annotations

import argparse
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

RUNS = Path("docs/manual-qa/runs")  # relative to the repo root, where the board is run
PLATFORMS = ("gmail", "slack", "messenger", "linkedin", "messages")
CASES = tuple(f"B{n}" for n in range(1, 11))
ROW = re.compile(r"^\|\s*\**(B(?:10|[1-9]))\**\s*\|\s*\**([A-Za-z]+)", re.MULTILINE)
BUILD = re.compile(r"\b(?:build|commit)\s+([0-9a-f]{7,40})\b", re.IGNORECASE)
NAME = re.compile(r"^(?P<platform>[a-z]+)-(?P<date>\d{4}-\d{2}-\d{2})(?:-(?P<label>.+))?\.md$")


@dataclass
class Run:
    platform: str
    path: Path
    build: str = ""
    results: dict[str, str] = field(default_factory=dict)
    notes: dict[str, str] = field(default_factory=dict)

    @property
    def passed(self) -> int:
        return sum(1 for c in CASES if self.results.get(c) == "pass")

    def open_cases(self) -> list[str]:
        return [c for c in CASES if self.results.get(c) != "pass"]


def parse(path: Path, platform: str) -> Run:
    text = path.read_text(encoding="utf-8")
    run = Run(platform, path)
    if m := BUILD.search(text):
        run.build = m.group(1)[:7]
    for m in ROW.finditer(text):
        case, status = m.group(1), m.group(2).lower()
        if case in run.results:  # the case summary comes first; step rows below it repeat the id
            continue
        run.results[case] = status if status in ("pass", "fail", "blocked") else "?"
        line = text[m.start() : text.find("\n", m.start())]
        run.notes[case] = line.rstrip("| ").split("|")[-1].strip()
    return run


def latest(runs_dir: Path = RUNS) -> dict[str, Run]:
    found: dict[str, tuple[tuple[str, float], Path]] = {}
    for path in runs_dir.glob("*.md"):
        m = NAME.match(path.name)
        if not m or m.group("platform") not in PLATFORMS:
            continue
        key = (m.group("date"), path.stat().st_mtime)
        if m.group("platform") not in found or key > found[m.group("platform")][0]:
            found[m.group("platform")] = (key, path)
    return {p: parse(path, p) for p, (_, path) in found.items()}


def goal_met(runs: dict[str, Run]) -> bool:
    if set(runs) != set(PLATFORMS):
        return False
    builds = {r.build for r in runs.values()}
    return all(r.passed == len(CASES) for r in runs.values()) and len(builds) == 1 and "" not in builds


def board(runs: dict[str, Run], show_open: bool = False) -> str:
    mark = {"pass": "✓", "fail": "✗", "blocked": "·", "?": "?"}
    lines = [f"{'platform':<10} {'build':<8} " + " ".join(f"{c:>3}" for c in CASES) + "  score"]
    for p in PLATFORMS:
        r = runs.get(p)
        if r is None:
            lines.append(f"{p:<10} {'-':<8} " + " ".join(f"{'-':>3}" for _ in CASES) + "   0/10  no run")
            continue
        cells = " ".join(f"{mark.get(r.results.get(c, ''), '-'):>3}" for c in CASES)
        lines.append(f"{p:<10} {r.build or '?':<8} {cells}  {r.passed:>2}/10  {r.path.name}")
    total = sum(r.passed for r in runs.values())
    lines.append(
        f"\nBasic: {total}/{len(PLATFORMS) * len(CASES)} cases pass. "
        + ("GOAL MET." if goal_met(runs) else "Goal: 10/10 on all five, one build.")
    )
    lines.append("✓ pass  ✗ fail  · blocked")
    if show_open:
        for p in PLATFORMS:
            r = runs.get(p)
            for c in r.open_cases() if r else CASES:
                note = r.notes.get(c, "not run") if r else "no run"
                status = r.results.get(c, "missing") if r else "missing"
                lines.append(f"  {p} {c} {status}: {note}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--open", action="store_true", help="list every case not yet passing, with its note")
    ap.add_argument("--runs", type=Path, default=RUNS, help="the runs folder (default: docs/manual-qa/runs)")
    args = ap.parse_args(argv)
    runs = latest(args.runs)
    print(board(runs, args.open))
    return 0 if goal_met(runs) else 1


if __name__ == "__main__":
    sys.exit(main())
