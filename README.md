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

## Running it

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

## Development

```bash
uv venv && uv pip install -e '.[dev]'
uv run pytest         # the whole core is tested with no live calls (C7)
uv run ruff check .
uv run mypy
```

The deterministic core (`labels`, `message`, `rules`, `gate`, `threads`,
`consensus`, `applier`, `pipeline`) has no external dependencies and is fully
unit-tested against in-memory fakes.

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE).
