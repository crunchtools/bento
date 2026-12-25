# Bento

**Bento pre-sorts a Gmail inbox so it opens to populated action panes and every
message is one tap from archived.** It is *mise en place* for mail: a cheap,
deterministic rule engine settles the obvious messages, only genuinely ambiguous
human mail reaches a model, and code — never the model — applies the labels.

It replaces a single long `claude -p` pass (which held the write credential and
ran as one monolith) with a layered pipeline that is faster, cheaper, auditable,
and compliant with the Crunchtools constitution's agent rules.

## How it works

```
fetch headers ─▶ reconcile ─▶ correct ─▶ clear archived ─▶ classify untriaged
               └──────── deterministic bookkeeping ───────┘   │
                                                              ▼
                                   rule engine ─▶ recipient gate ─▶ model consensus
                                   (settles ~80%)   (caps @Action)   (the residue only)
                                                              │
                                                              ▼
                                                    applier holds the write pen
```

1. **Deterministic rules first.** Auto-notices, newsletters, list traffic,
   calendar noise, moderation requests — classified from headers by an ordered
   rule file, no model call. (`rules.py`)
2. **The recipient gate.** `@Action` requires the owner to be a direct `To:`
   recipient. CC'd or list mail is capped at `@Read` in code, before any model
   sees it — removing the biggest source of false `@Action`. (`gate.py`)
3. **Model consensus on the residue.** The ambiguous human mail gets a handful of
   *decorrelated* votes (varied temperature / mixed models); code tallies them.
   A genuine split escalates that one message to a stronger model. (`consensus.py`)
4. **Thread discipline.** One action label per conversation, a precedence ladder
   (`@Action > @Waiting > @Read > @FYI`), escalation up the ladder on judgment,
   demotion only when headers *prove* it. (`threads.py`)
5. **The applier is the only writer.** It validates every verdict against the
   closed label set and the gate, then writes. Rules and models produce *data*;
   they hold no credential. (`applier.py`)

## What's different here

- **The model holds no write credential** (constitution A1/A2). The classifier
  returns a `Verdict` (data); the `Applier` is the only thing that mutates the
  mailbox, and it re-checks every verdict against the gate before doing so.
- **The repo names nothing private** (P2/P3). The real sender/customer rules for a
  live mailbox are host config; this repo ships only the fictional
  `examples/rules.example.yaml`.
- **Idempotent by design.** Classification is driven off *untriaged* mail and a
  thread index, so re-runs converge and a crash mid-pass never manufactures drift.
- **One summary line to stdout** (K3), consumed by the fleet scheduler and the
  Nagios check; diagnostics go to stderr.

## Pre-drafting into Gmail (`bento draft`)

The second thing Bento does is write reply **drafts**. For each inbox thread that
is genuinely awaiting the owner's reply, a headless Claude agent summarises the
thread and drafts a reply in the owner's voice, and the draft is placed in the
right Gmail thread as a native Gmail draft — ready to edit and send (or bin) from
the Gmail app. **Nothing is ever sent**; sending stays a human action.

```
search inbox ─▶ group into threads ─▶ needs a reply? ─▶ draft ─▶ write Gmail draft
                                       (rules + gate)     (agent)   (+ Bento/Drafted)
```

- **Which threads get a draft is deterministic.** The same rules and recipient gate
  that drive triage decide it: a reply is drafted only when the latest message is
  not the owner's, no rule settles it below `@Action`, and the owner is a direct
  recipient. The model is asked only to write, never to decide, and holds no
  mailbox credential (constitution A2).
- **Dry-run by default.** `bento draft` logs the drafts it *would* write and touches
  nothing. `--write` turns on real writing. This is the safe proving ground before
  the first write.
- **Idempotent.** A drafted thread is labelled `Bento/Drafted` and excluded from the
  next run, so re-runs converge and never write a second draft for the same message.
  A new reply in the thread is a new message and gets a fresh draft.
- **Model backend.** The owner's own Vertex project via Application Default
  Credentials (no API key), or the Anthropic API with a key — interchangeable in
  config. The Gmail connection is an MCP gateway that already holds the credentials.

```bash
# dry run: log what it would draft, write nothing
bento draft --config /etc/bento/bento.toml

# real run, on a timer (the headless Phase-1 loop)
bento draft --config /etc/bento/bento.toml --write --loop --interval 900
```

The mailbox address, model id, gateway URL, the gateway token *file*, and rules file
all come from config and the environment, never the image (O1); the token itself is
read from that file, never from the TOML or an env value (P1). The shipped
`bento.toml` carries only safe defaults and names nothing private.

By default the pass logs only non-content metadata — thread id, the skip/draft
reason, and counts (K8). The full would-draft preview (subject, sender, summary and
the reply body) is mailbox content, so it is shown only with `-v`/`--verbose`, for an
operator proving the tool against a real inbox.

### Exit codes (K3)

Every `bento` command uses the same exit codes, so a scheduler and the Nagios check
can key on them:

| Code | Meaning |
|------|---------|
| `0`  | success — the pass completed with no errors |
| `1`  | the pass completed but one or more threads errored (e.g. a gateway write failed); drafting continued past them |
| `2`  | the command could not run — a configuration or gateway-connection failure, or a not-yet-wired command |

In `--loop` mode the process keeps running across passes and only a signal stops it.

## Running the triage pass (`bento run`)

Bento runs as a container image (`quay.io/crunchtools/bento`) on a **fleet
scheduler** with a Nagios health check — never a private per-host timer, which is
what let its predecessor fail silently for weeks (constitution O5). The live
`MailReader`/`LabelWriter` and the model voters are built against the Trentina
gateway in `bento.gateway`; the mailbox address, rules, and spend cap come from
host config, not the image (O1).

Before auto-apply is enabled, `bento measure` scores the classifier against a
sample of already-triaged mail and reports its false-negative rate on `@Action`
— the only error that costs the user — so the decision to trust it is made from
data (C2/G2), not assertion.

## Specs (spec-driven development)

Larger features are specified before they are built, with
[Spec Kit](https://github.com/github/spec-kit). Each feature gets a directory under
`specs/<NNN>-<slug>/`: `spec.md` (the what and why), then `plan.md` and `tasks.md`
as it moves to the how. Templates live in `.specify/templates/`, and the Claude
commands in `.specify/commands/` (`specify`, `plan`, `tasks`, `conventions`) drive
the flow — copy or symlink them into `.claude/commands/` to use them as
`/specify`, `/plan` and `/tasks`. Bento carries no
constitution of its own — `.specify/memory/conventions.md` points at the
[Crunchtools constitution](https://github.com/crunchtools/constitution) and records
only Bento's spec-workflow conventions (it is not named `constitution.md`, which the
fleet reserves). The first spec,
`specs/001-unified-inbox/spec.md`, grows Bento into a unified Gmail + Slack inbox.

## Development

```bash
uv venv && uv pip install -e '.[dev]'
uv run pytest         # the whole core is tested with no live calls (C7)
uv run ruff check .
uv run mypy
```

The deterministic triage layers (`labels`, `message`, `gate`, `threads`,
`consensus`, `applier`, `pipeline`) are pure logic, fully unit-tested against
in-memory fakes with no live calls. The pre-drafter reaches outside through three
thin dependencies — `httpx` (the MCP gateway client), `pyyaml` (the rules loader),
and `anthropic[vertex]` (the drafter) — and its tests fake every one of them.

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE).
