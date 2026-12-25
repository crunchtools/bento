# Spec: Unified Gmail + Slack inbox

- **Spec ID:** `001-unified-inbox`
- **Status:** Draft
- **Owner:** Scott McCarty (product); Crunchtools (build)
- **Related:** `DESIGN.md` (Bento v2, the Gmail review-queue this grows from);
  [Crunchtools constitution](https://github.com/crunchtools/constitution/blob/main/constitution.md);
  the [Trentina operator model](https://github.com/crunchtools/trentina/blob/main/docs/operator.md)
  and [approvals](https://github.com/crunchtools/trentina/blob/main/docs/approvals.md)
  this borrows from.

> This is a specification: the **what and why**. It names behaviour, not classes
> or files. Where a decision is Scott's and not yet made, it is listed under
> **§9 Open questions** rather than guessed. Decisions already settled with Scott
> are written as settled and marked **[settled]**; proposals still needing his yes
> are marked **[proposal]**.

---

## 1. Summary

Bento today is a headless Gmail triage-and-drafting tool: rules settle the obvious
mail, a model drafts replies into real Gmail drafts, and code — never the model —
writes. This spec grows it into a **unified inbox for Gmail and Slack**: one place
that looks like a simple mail client, opens each item to a **summary** first, keeps
a **pre-filled reply you must press a button to send**, and lets you **archive or
delete**. Underneath, Bento keeps a local store of every message's raw source and
its summary, and exposes it over **MCP** so an agent reads Bento instead of hitting
Gmail and Slack directly — fewer tokens, one surface, one set of rules.

Two audiences, one product. A **person** triages their inbox in a browser. An
**agent** (Claude, Codex, or Bento's own workers) reads, summarises and drafts
through MCP. Bento is **agent-native**: it is installed, configured, tuned and
healed by an operator agent, while humans set policy rather than editing files —
and it stays just as easy for a person who runs no agent at all.

**The rule that breaks ties.** Always put the user's ease ahead of architectural
tidiness. When a choice trades simplicity for cleanliness, pick simplicity and say
so. [settled]

## 2. Users and goals

- **Primary user — the inbox owner.** A person who wants Gmail and Slack in one
  calm, mobile-friendly queue, with summaries instead of walls of text and drafts
  they approve. Scott first, but the product ships **open source on GitHub
  (`crunchtools/bento`), run locally on laptops by many Red Hatters and the wider
  open-source community**. The spec is written for a stranger installing it, not
  only for Scott. [settled]
- **Secondary user — the agent.** Claude/Codex and Bento's own model workers read
  the inbox, summaries and originals through MCP, and draft replies. An agent never
  sends.
- **Secondary user — the operator agent.** Installs, configures, tunes and heals a
  Bento instance through MCP admin tools; humans approve the dangerous few.

**Goals**

- One inbox over Gmail and Slack that reads like a simple mail client.
- Summaries first, so triage is fast and tokens are few.
- Drafts that are never sent without a human press.
- An MCP interface agents use *instead of* Gmail/Slack MCPs, to spend fewer tokens.
- Setup every human step of which is easy — ideally zero-click, driven by an agent.
- Runs on a laptop, for a stranger, as one container.

**Non-goals**

- Not a replacement for Gmail or Slack; they remain the systems of record and the
  fallback.
- Not a shared, multi-tenant SaaS. One person's instance, their own credentials,
  on their own machine. (Multiple *agents* may share one instance as tenants; that
  is §7, not multi-user hosting.)
- No autonomous sending, ever, without an explicit human action.

## 3. Scope — day 0 and day 1

The brief splits the work in two. **Day 0** is the agent-native foundation and the
easy install — the machinery and every human step around it. **Day 1** is the inbox
a person actually uses. This spec covers both; `plan.md`/`tasks.md` phase the build.

### Day 0 — the foundation, and every human step is easy

- **MCP is the native agent interface.** Everything an agent does to the inbox is
  an MCP tool; the person's web UI is a second face over the same core.
- **Browser extensions collect Gmail and Slack from the browser**, using the
  browser's own logged-in session. Chrome and Firefox. [settled]
- **PatternFly UI**, so it feels native to Fedora/RHEL users.
- **One container** holds the local service, the web UI, the MCP server, the
  SQLite store and the model workers. The extensions necessarily run in the
  browser; the container ships and serves what they need. [settled]
- **A local store (SQLite + FTS5)** keeps each message's raw source and its
  summary, so agents read Bento, not Gmail/Slack.
- **Install is easy, ideally zero-click**, and an agent can drive it (§6).
- **Operator/agent profiles** over MCP, so an agent runs the instance and a person
  sets policy (§7).

### Day 1 — the unified inbox

- A unified inbox that **looks like a simple mail client**: a list of **From** and
  **Subject**.
- Clicking an item shows a **summary by default** (single message or long thread);
  **one click flips to the original**, and back.
- A **reply box pre-filled with a draft**, **never sent unless the user presses a
  button**.
- **Delete** or **Archive**. On archive, Bento saves **only important memories**
  (§5.4), never mundane detail the store already has.
- **Settings** (§5.5): a cheap summariser model separate from the drafting model;
  a page that enables Gmail, Slack and future connectors.
- **Import and export** in standard formats (§8).

### Later (named, not built here)

- EnMaas (Red Hat's local model service) as a summariser option — a future GitHub
  issue, not the MVP (§5.5). [settled]
- Read-only JMAP/IMAP export surfaces (§8). [proposal]
- Pub/Sub push for Gmail, calendar context, analytics — carried over from
  `DESIGN.md §6` as out of scope here.

## 4. The inbox unit — mail and Slack, side by side

The inbox lists two kinds of item under one **From / Subject** shape.

- **Mail (Gmail).** The unit is a thread, as today. From is the correspondent;
  Subject is the mail subject.
- **Slack.** Slack has no subjects and no inbox. Bento's unit is a **conversation**
  — a thread, a DM for a day, or a span of channel chatter — and the model writes
  a **subject line** for it so it sits in the same list as mail. From is the person
  or channel. [settled]
- **Archive is the state Slack lacks.** Slack gives you no "done" queue; Bento's
  archive state is exactly that, applied uniformly to mail and Slack. [settled]

## 5. Behaviour

### 5.1 The queue

A single, mobile-first list, newest/most-urgent first, each row **From** and
**Subject** (model-written for Slack). The list is the same query model for mail
and Slack; filtering and label search carry over from `DESIGN.md §2` for Gmail and
degrade gracefully for Slack (no labels there).

### 5.2 Opening an item — summary first

- Opening an item shows a **summary by default**, whether it is a single message or
  a long thread.
- **One click flips to the original** (the full thread / the raw conversation), and
  **one click flips back**. The flip is instant because both the summary and the
  raw source are already in the local store (§5.6).
- The summary is produced by the **cheap summariser model** (§5.5), not the drafter.

### 5.3 Replying — a draft you must send by hand

- The reply box is **pre-filled with a draft** for items that warrant one. **Simple
  mail that needs no reply gets no draft** — the drafter is not run. [settled]
- A draft is **never sent automatically.** Sending is a human press, always
  (constitution **A2/A4**). For **Gmail**, the draft is also a real Gmail draft
  (as today), so it survives Bento being down. For **Slack**, "send" means **placing
  the draft in Slack's composer for the person to press Enter** — Bento does not
  post to Slack on its own. [settled]
- Drafts use **MCP memory for context** (the owner's voice, per-sender history,
  standing facts), as `DESIGN.md §3.4` describes.

### 5.4 Archiving — keep only what matters

On **archive**, Bento distils the item into memory, saving **only important
memories** and nothing mundane:

- **Keep:** facts, account changes, new policies, nuanced opinions, and the
  arguments for and against a position. [settled]
- **Drop:** anything the Bento MCP can already return by reading the stored item —
  the who/when/subject, routine logistics, pleasantries. Storing those twice wastes
  tokens and clutters recall. [settled]
- **Memories from Red Hat sources go to the work memory store, tagged `redhat`,
  never to a personal store.** [settled] This mirrors the fleet's split; a stranger's
  instance uses whatever single store they configure.

**Delete** removes the item without distilling it.

### 5.5 Settings

- **Two model roles, set separately.** A **summariser** (cheap) and a **drafter**
  (stronger). The MVP uses the owner's own **Vertex** for both roles, as
  `DESIGN.md §4.2`; the summariser defaults to a cheap model. [settled]
- **EnMaas** — Red Hat's local model service — is a **future** summariser option,
  tracked as its own GitHub issue, **not in the MVP**. [settled]
- **A connectors page** turns Gmail, Slack and future connectors on and off, and
  carries each connector's account(s).
- Settings are a **plain config file** a person can read, diff and keep in git; the
  operator agent edits it by tool, not by hand (§7).

### 5.6 The local store and the MCP surface

- Bento keeps a **local database (SQLite + FTS5)** holding, per item, **each
  message's raw source** and its **summary** (and the model-written Slack subject).
  **.eml (RFC 5322) is the base unit**: every message's raw source is stored as its
  .eml, with Slack conversations represented in the same model where they map, and
  in their native shape where they do not (§8). [settled]
- **Agents read Bento, not Gmail/Slack.** Bento's **MCP tools return summaries by
  default and the original on request**, so an agent spends few tokens by default
  and reaches for the raw source only when it needs it. [settled] This is the whole
  point of the store: an agent that would have paged a long Gmail thread or a noisy
  channel reads one summary instead.
- The existing **rules engine** and **single-writer applier** stay the core: rules
  and models produce data, the applier is the only writer, and the model holds no
  mailbox or Slack credential (constitution **A1/A2**, `README` "What's different
  here").

## 6. Installing the browser extensions

The extensions are the one part that cannot live in the container, because they run
in the browser. Everything they need is **shipped inside the container**; a user
never fetches an extension from anywhere else. Three ways to install, easiest first:

1. **RPM.** Fedora/RHEL users `dnf install` the extension package(s). [settled]
2. **Plain downloadable files.** The container serves the Chrome and Firefox
   extension packages for a user who wants to install them by hand. [settled]
3. **Handed to an agent over MCP, operator profile only.** Bento's MCP has a tool
   that gives an agent the correct Chrome or Firefox extension files for the user's
   browser, so an agent installs it with nothing downloaded from elsewhere. This
   tool lives in the **operator** profile, **not** the everyday agent profile that
   reads mail (§7). [settled]

The container carries everything needed for all three. Per-browser facts the agent
or the user must still deal with, some of them unverified (§9):

- **Firefox** installs an extension in release/beta builds only if it is
  **Mozilla-signed** (an AMO-signed XPI); an enterprise policy can force-install
  one from a location. The exact signing and self-distribution path is **unverified
  here** (§9 Q4).
- **Chrome** off-store installs are supported on **Linux**: a per-extension
  preferences JSON under `/opt/google/chrome/extensions/` or
  `/usr/share/google-chrome/extensions/` can point at a local CRX
  (`external_crx` + `external_version`) or a self-hosted `external_update_url`, and
  Linux installs this **without a prompt**. Windows/macOS off-store installs must
  come from the Chrome Web Store (local-CRX external installs were disabled in
  Chrome 33/44). Enterprise policy (`ExtensionInstallForcelist`) is the managed
  route. *Verified from Chrome for Developers, "Use alternative installation
  methods".* The hosted-update-manifest/CWS-listing trade-off for strangers on
  Windows/macOS is **open** (§9 Q5).

### 6.1 How an extension reaches the local service — no tokens in files

- The extension talks to **Gmail and Slack directly in the browser, using the
  browser's own logged-in session**, and passes **only message data** to the local
  Bento service. **No session token or cookie is ever pulled out of the browser
  into a file.** [settled] (constitution **P1/P5**: a credential that lands in a
  file is treated as disclosed.)
- The extension reaches the local service over **loopback to the single container**
  (leaning, given "one container"), or via a browser **native-messaging host**.
  Native messaging starts a host binary via stdio and is awkward across a container
  boundary (the host binary lives on the host, pointed at the container); loopback
  to the container's published port is simpler. The pick is a **plan** decision; the
  constraint — extension → local Bento over the loopback interface only, never the
  network — is settled here. (Native-messaging limits are verified: a content
  script cannot call it directly; the extension's service worker must, and must
  validate `sender.origin` before forwarding.)

## 7. Running Bento — agent-native, operator and tenant

Bento is **agent-native**, and borrows the shape proven in Trentina's operator
model (read `trentina/docs/operator.md`, `approvals.md`, `profiles.md` Roles). The
human-facing setup stays **equally easy for someone with no agent at all**.

### 7.1 Two profiles

- **`role: operator`** — an operator agent that **installs, configures, tunes and
  heals** the whole instance. Humans set policy; they do not edit files. [settled]
- **`role: agent`** (the default) — a **tenant**. It sees only **its own tools and
  its own slice**: which sources (Gmail, Slack) and which accounts it may read, its
  own inbox view, summaries and drafts. It sees nothing of its neighbours. [settled]
- **More than one operator may exist**; **one is named as the instance's own
  identity**. [settled]

### 7.2 Admin is MCP tools, no shell

The operator profile administers the instance entirely through MCP tools — **no
shell needed**: [settled]

- **Config read/write** of the plain settings file; **apply/reload**.
- **Stats and health**; **reconnect a connector** after it drops.
- **Hand over the browser extension files** (§6, way 3).

The everyday **agent** profile gets none of these — only inbox read, summaries and
drafts.

### 7.3 Config is a file, edited read-before-write

- The config stays a **plain file a person can read, diff and keep in git.**
  [settled]
- The operator edits it **by tool, read-before-write**: a write carries a required
  **`expect_hash`** of the version it was composed against, is **refused if a person
  edited the file in between**, and **each successful write returns the next hash**,
  so a run of edits needs one read at the start. [settled] (Borrowed from Trentina's
  `config_tool`.)

### 7.4 Propose, don't apply — the dangerous few

Some changes **widen access**, and the operator is a model, so the question is not
whether it *may* but whether it can be *talked into* it. For these, Bento **stages
the change and a person approves it** on an **`/approve` page, with a passkey**;
**narrowing applies at once**. **One approval per page, never bundled.** [settled]
The changes that must be proposed:

- **Who holds the operator role** (and which operator is the instance's identity).
- **Adding an account or a source.**
- **Letting a tenant read more** than it could.
- **Anything that would let Bento *send* rather than draft.**

Everything else — connectors' ordinary settings, thresholds, a tenant's existing
slice — the operator just does. Taking any grant **away** never asks. (Borrowed
from Trentina's approvals; the passkey means there is no secret on the instance to
steal, and an agent cannot approve its own proposal.)

### 7.5 Easy for a person with no agent

A person who runs no agent never touches any of §7.2–7.4 as an agent would. They
install from an RPM or a download (§6), open the PatternFly settings page, turn on
Gmail and Slack, and use the inbox. The operator model is how an agent *can* run
the instance, not a step a solo human must perform.

## 8. Import and export

**.eml (RFC 5322) is the base unit**, and Bento stores each message's raw source.
From that base, support **every format that makes sense, both directions.** [settled]

### 8.1 Export

- **Mail:** `.eml`, **mbox**, **Maildir**. [settled]
- **Slack:** **Slack's own export JSON**, **plus a human-readable form** (Markdown
  or HTML). [settled]

### 8.2 Import — bring old mail and Slack history

- **Mail:** **mbox** (this covers **Google Takeout**), **Maildir**, **`.eml`**.
  [settled]
- **Slack:** **Slack workspace export zips.** [settled]
- **State what each import can and cannot bring.** Note Slack's limits in the UI and
  docs: on most plans **members cannot export DMs** (and private channels), so a
  member's Slack export typically brings **public-channel history only**; full DM/
  private export is an admin/Enterprise capability. A Slack import must say plainly
  what it did and did not include. [settled]

### 8.3 Later

Read-only **JMAP** or **IMAP** export surfaces may follow. **POP3 is a protocol,
not a format, and is not an export target.** [proposal]

## 9. Open questions

A spec may ship with these open; a *plan* may not depend on one still being open.

1. **Red Hat security approval.** Must Red Hat security approve a tool that copies
   Red Hat mail and Slack to a local store on a laptop? *Who answers:* Scott / Red
   Hat security. *Blocks:* whether redhat.com accounts may be a shipped,
   supported source, versus a personal-accounts-only MVP. (The only open question
   carried over from the brief.)
2. **Gmail/Vertex access for a stranger.** `DESIGN.md §5` leaves open whether a
   typical Red Hatter can make their own OAuth client for redhat.com Gmail and
   whether they have a Vertex project with Claude. For the open-source audience
   (now settled as strangers, not just Scott), what is the default path for a user
   with neither — personal Gmail + Anthropic API key? *Who answers:* Scott. *Blocks:*
   the default connector and model config in the "easy install".
3. **Extension signing and store listings for strangers.** Shipping to strangers
   means Chrome Web Store / AMO listings or signed self-distribution, plus
   onboarding. Which does Scott want for v1 — listed on both stores, or
   self-distributed signed packages served from the container? *Who answers:* Scott.
   *Blocks:* §6 ways 1–2 for non-managed machines.
4. **Firefox signing/self-distribution path — verify.** Confirm the exact release-
   Firefox requirement (Mozilla-signed XPI) and the enterprise-policy install, and
   whether an unlisted signed XPI served from the container installs cleanly on a
   stock Fedora Firefox. *Status:* unverified (the authoritative page did not load
   during this spec). *Blocks:* §6 Firefox install.
5. **Chrome off-store on Windows/macOS.** Linux off-store install is verified; for
   strangers on Windows/macOS, local-CRX external install is disabled, so the choice
   is a hosted update manifest (enterprise-policy only) or a Chrome Web Store
   listing. Which does Scott want? *Who answers:* Scott. *Blocks:* §6 for non-Linux.
6. **Extension ↔ container transport.** Loopback-to-container vs native-messaging
   host (§6.1). A plan decision, but flagged here because native messaging across a
   container boundary may force a small host shim on the host. *Who answers:* the
   plan. *Blocks:* nothing in the spec.
7. **Which memory store a stranger uses.** The fleet splits work/personal with a
   `redhat` tag; a stranger has one store. Is the MVP's memory the local file store
   from `DESIGN.md §3.4`, with the work/personal split being Scott-specific config?
   *Who answers:* Scott. *Blocks:* §5.4 memory routing for non-fleet users.

## 10. Acceptance criteria

Testable against a built increment. Grouped by day.

**Day 0**

- [ ] Every inbox action an agent can take is available as an MCP tool, and the
      web UI calls the same core.
- [ ] A Chrome extension and a Firefox extension collect Gmail and Slack using the
      browser's own session, and no session token or cookie is written to any file.
- [ ] The web UI is built with PatternFly.
- [ ] The service, web UI, MCP server, SQLite store and model workers run from a
      single container image.
- [ ] The store holds each item's raw `.eml` source and its summary; a repeated
      read of an item makes no new model call.
- [ ] The extension files install three ways (RPM, download, operator-MCP), and the
      operator-MCP install tool is absent from the everyday agent profile.
- [ ] An operator profile can read and write the config over MCP with a required
      `expect_hash`; a write against a stale hash is refused.
- [ ] A change that widens access is staged for `/approve` and does not apply until
      a person approves with a passkey; a narrowing change applies at once.

**Day 1**

- [ ] The inbox lists mail and Slack items with From and Subject (model-written for
      Slack conversations).
- [ ] Opening any item shows a summary by default; one click shows the original and
      one click returns to the summary.
- [ ] An item that warrants a reply opens with a pre-filled draft; a simple item
      that needs none opens with no draft.
- [ ] No draft is ever sent without an explicit human action; a Slack "send" places
      the draft in Slack's composer rather than posting it.
- [ ] Archiving an item stores only distilled important memories and no detail the
      MCP can already return; deleting stores nothing. Red Hat-sourced memories are
      tagged `redhat` and routed to the work store.
- [ ] Settings expose a summariser model and a drafter model independently, and a
      connectors page toggles Gmail and Slack.
- [ ] Export produces `.eml`, mbox and Maildir for mail, and Slack JSON plus a
      human-readable form for Slack; import accepts mbox, Maildir, `.eml` and Slack
      export zips, and reports what each import did and did not bring.

## 11. Constraints from the constitution

Each line names what *this feature* must do to satisfy the principle; the principle
text itself lives in the
[Crunchtools constitution](https://github.com/crunchtools/constitution/blob/main/constitution.md)
and is not repeated (D3).

- **A1 / A2 / A4, K8** — the drafter and summariser hold no Gmail or Slack
  credential; only the single-writer applier does; the Slack "send" is a human
  Enter, not a Bento post (§5.3); the operator's widening changes wait for a
  passkey approval (§7.4).
- **A3** — the extension is the audited path to Gmail/Slack: it uses the browser's
  own session and hands Bento data, never a credential (§6.1).
- **P1 / P2 / P3 / P5** — no session token or cookie is ever written to a file
  (§6.1); the config file names connectors and accounts, not their secret values
  (§5.5, §7.3).
- **K3 / K6** — the inbox keeps `bento`'s existing exit codes and stdout/stderr
  split; the one container is the K6 image, rebuilt and signed by CI.
- **O1** — the settings file and all credentials stay on the host; the image is the
  same for every user (§5.5).
- **C7** — the queue, summary flip, draft gating, archive distillation and
  import/export are all testable with faked Gmail, Slack, model and store (§10).
- **D1 / D2 / D3** — the README gains the inbox and Spec Kit sections in this change;
  this spec is the "what's different", citing the fleet rules rather than copying
  them.
- **R1 / R2** — shipped under SemVer 2.0.0 with a `changelog.d/` fragment per
  change.

## 12. Out of scope / explicitly deferred

- **EnMaas summariser** — future issue, not MVP (§3, §5.5).
- **Read-only JMAP/IMAP export** — later (§8.3).
- **Autonomous sending** — never, by design (§2 non-goals).
- **Multi-user hosting** — one person per instance; multiple agents are tenants,
  not multiple humans (§2 non-goals).
- **Pub/Sub push, calendar context, analytics dashboards** — carried over as out of
  scope from `DESIGN.md §6`.
