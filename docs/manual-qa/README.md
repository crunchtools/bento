# Manual QA

A hand-run check of every Bento source driver against the real services, for each
**major or minor** version bump (0.3 → 0.4, 0.x → 1.0), against the build being
released. It doesn't run on patch releases and isn't a nightly job. The version
that counts is Bento's own, in `pyproject.toml`; the extension's version bumping
alone doesn't trigger a run.

**[FRAMEWORK.md](FRAMEWORK.md) is the single source** for the bar (10 Basic + 9
Enhanced cases), how a run is done, how it is recorded, and how it is scored. Read
it first.

Each platform file holds only that platform's click-and-see scripts for those
cases:

| Platform | Scripts |
|---|---|
| Gmail | [gmail.md](gmail.md) |
| Slack | [slack.md](slack.md) |
| Google Messages | [messages.md](messages.md) |
| Messenger | [messenger.md](messenger.md) |
| LinkedIn | [linkedin.md](linkedin.md) |

Runs are recorded under [`runs/`](runs/), one file per platform per run
(`YYYY-MM-DD-<platform>.md`). The launch bar is Basic 10/10 on all five platforms;
Enhanced is measured, not required.
