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

## The unified inbox (`bento serve`)

`bento serve` is the unified inbox (`specs/001-unified-inbox`): one container that holds
the inbox web UI, the message store, the extension it hands out, and the MCP server an
agent reads — all on one port over the standard library, so the distroless image carries
no web framework.

```bash
# one command; the published port is scoped to host loopback, the store kept on a volume,
# with a restart policy and a memory ceiling so it behaves as a managed service
podman run -d --name bento --restart=unless-stopped --memory=512m \
  -p 127.0.0.1:8765:8765 -v bento-data:/data \
  quay.io/crunchtools/bento
# then open http://127.0.0.1:8765/
```

- **A PatternFly inbox** at `/`, a phone-first From/Subject list over a local
  **SQLite (+FTS5)** store, each row marked by its source (Gmail, Slack, Messages or Messenger). Each
  message's raw source is kept as its canonical **`.eml`** — the base unit the spec names —
  so a re-read makes no model call.
- **A browser extension collects Gmail, Slack, Messages and Messenger in the browser**,
  automatically. Download it from `/extension/`, load it unpacked, and open Gmail, Slack,
  [Google Messages for web](https://messages.google.com/web) and/or
  [Messenger](https://www.messenger.com/). It reads the tabs you already
  have open using your browser's own session and posts only the message fields to
  `127.0.0.1:8765`; **no session cookie or token is ever pulled into a file** (constitution
  A3/P1, spec §6.1). The server composes the stored `.eml` from them. **Messages is read,
  triage and reply**: your SMS/RCS conversations come into Bento one card per contact or group, photos in
  a text show inline in the reader, and archiving or read-marking a text can mirror back into
  the Messages web client (a setting, off by default) through the tab you already have open.
  While you aren't using that tab, Bento opens your conversations in it one at a time to collect their
  history, but never one with unread texts. Turning the Google Messages account off in Settings stops it.
  Write a text in the box under its conversation and press Send: Bento puts it in that same tab, only after the
  page proves the right conversation is open, and brings the tab forward for you to press Send there, which Google
  Messages only accepts from a person. Bento calls it sent once it shows up in the conversation. A text that
  didn't go says why, with Retry, Edit and Dismiss. Bento never opens or reloads that tab (it has one web session); text
  and phone numbers never reach a log, and text summaries use the personal model only. See
  `specs/002-google-messages/`. **Messenger is read-only**: your conversations come into Bento
  one card per contact or group, sent and received lines both show, and deleting or archiving a
  conversation drops it from Bento — but Bento never sends, never marks read, and never drives
  your Messenger account, and chats use the personal model only.
- **Sync is automatic and three-layered.** The extension sends new mail the moment it
  appears on the page, re-checks every few minutes as a fallback, and — so a phone with no
  extension can still pull — the web client's **Refresh** asks the container for a sync,
  which wakes the extension over an open channel and waits briefly for the result. The UI
  says "Updated just now" or "No browser connected — last synced HH:MM", so you always know
  whether the latest actually arrived.
- **An MCP server** at `POST /mcp` (Streamable-HTTP JSON-RPC). Its read-only
  `list_threads` and `get_thread` tools let an agent read Bento instead of paging Gmail,
  Slack or Messages; `get_thread` returns captured text by default and the raw `.eml` on `raw=true`.
- **Many tabs at once.** In the container, Apache answers the browser and passes each request to Bento, which
  listens only inside the container. Over HTTPS the browser uses **HTTP/2**, so every open tab shares one
  connection; over plain HTTP a browser stops at six connections to one address, across all its tabs. Give the
  container a certificate to turn HTTPS on: `BENTO_TLS_CERT` and `BENTO_TLS_KEY` name the two files, and it
  answers on port 8443 (`BENTO_TLS_PORT`) as well as 8765 (`BENTO_PORT`). See `container/`.
- **Configuration stays on the host** (O1): the store lives in the `/data` volume, and
  `--host`/`--port`/`--db` (or `[server]` in `bento.toml`, or `$BENTO_*`) tune it. A
  direct `bento serve` binds **loopback**; the image sets `BENTO_HOST=0.0.0.0` so the
  container is reachable through its published port, which the example above scopes to
  `127.0.0.1`. In the container Apache holds the address, so set it with `BENTO_HOST` and
  `BENTO_PORT`: `--host` and `--port` are refused there, and `[server]` `host` and `port`
  are ignored. There is no authentication — keep the port local.

**Persistence and backup.** The store is the single SQLite file under `/data`. The run
line above mounts a named volume (`-v bento-data:/data`) so your inbox survives restarts;
omit it (or use `--rm` with an anonymous volume) only for a throwaway run. Back up the
store from the host — the image is distroless, so there is no in-container shell:

```bash
podman cp bento:/data/bento.db bento-backup.db   # or: podman volume export bento-data
```

Restore with `podman cp bento-backup.db bento:/data/bento.db` (or `podman volume import`)
before the server opens the store. Everything in the store was collected from Gmail,
Slack and Messages and can also simply be re-scraped.

**What happened to a message.** Bento logs every change to a message's place in the inbox, read mark, labels,
reactions, subject, sender, time and text, and every message it removes, with the old value and what caused it: an
action, a read of the inbox, a rollback. An edit made by hand with `sqlite3` is logged too, with no cause (a
hand-typed `INSERT OR REPLACE` is the one thing that slips past). Every try of an action is kept with its outcome
and, for Gmail, the label ids each message had before and after. It runs beside the live server:

```bash
podman exec bento bento history gmail:18c2f0a1b2c3d4e5     # a thread or message id: actions, tries and changes
podman exec -it bento bento history --restore 4211         # put the old value of change 4211 back; asks first
```

A restore changes one value in Bento only, never Gmail, and is logged itself. Subjects, senders, text and reactions
show as lengths, not words. Rows are kept 180 days, and the copies of replaced or removed message text 60. The command
returns 1 when there was nothing to show or nothing was changed.

This slice collects Gmail, Slack and Messages, summarises threads, and drafts replies you
review before anything is sent; Firefox support and RPM packaging are later phases
of the spec.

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
