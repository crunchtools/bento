# Manual QA

A hand-run check of every Bento source driver against the real services, for each
**major or minor** version bump (0.3 → 0.4, 0.x → 1.0), against the build being
released. It doesn't run on patch releases and isn't a nightly job. The version
that counts is Bento's own, in `pyproject.toml`; the extension's version bumping
alone doesn't trigger a run.

**[FRAMEWORK.md](FRAMEWORK.md) is the single source** for the bar (10 Basic + 12
Enhanced cases), how a run is done, how it is recorded, and how it is scored. Read
it first.

The script is in FRAMEWORK.md, one copy for all five platforms (Gmail, Slack,
Google Messages, Messenger, LinkedIn). There are deliberately no per-platform
scripts: five copies drift.

Runs are recorded under [`runs/`](runs/), one file per platform per run
(`YYYY-MM-DD-<platform>.md`). The launch bar is Basic 10/10 on all five platforms;
Enhanced is measured, not required.

## Scoreboard

`python3 src/bento/qa_scoreboard.py` (from the repo root; standard library only, no install needed) shows where each platform stands against the 0.10.0 goal: a recorded 10/10 run of the script on all five platforms, on one build. It reads the newest file per platform in `runs/` and exits 0 only when the goal is met. `--open` lists every case not yet passing, with its note.

It also writes [`runs/SCOREBOARD.md`](runs/SCOREBOARD.md): one table of every platform by every case, each cell the result and the build it ran on. Run it after changing a run file, and commit both. A platform whose ten rows aren't all on one build shows `mixed` and doesn't count toward the goal.
