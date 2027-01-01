# Bento v2 — Design

A self-hosted AI email assistant any Red Hatter can run with podman.

**Status:** design only (Ashigaru a2604). No code in this document is copied from
any third party. Inbox Zero is analysed for ideas only; see §1 for the licensing
boundary.

**One-line product shape:** Bento is a *review queue on top of Gmail*, not a
replacement mail client. Rules triage the inbox; a headless Claude agent running
on the user's own Vertex project drafts replies into real Gmail drafts; a
mobile-friendly web page lets the user approve, edit, redo, archive or snooze
one thread at a time. Gmail stays the source of truth and the fallback.

**Target user:** an individual Red Hatter who can run `podman`. Setup is one
short config file plus one `podman` command. No shared service, no multi-tenant
backend, no database to administer.

**Non-goals.** Not a mail client — Gmail (web + app) stays the primary surface.
Not multi-tenant or a SaaS — one user, one container, their own credentials. No
autonomous sending in the early phases: a human approves every outbound mail
until Scott explicitly turns that off.

---

## 1. Inbox Zero teardown

_Source read via raw.githubusercontent / GitHub API only. Inbox Zero is
AGPL-3.0 **plus** commercial add-on terms (no monetizing; enterprise license at
≥5 users). Bento is plain AGPL-3.0-or-later and single-user, so we take **ideas
and architecture patterns only** — no code, prompts, or assets. That keeps us
clear of both the AGPL copyleft on their code and the extra commercial terms._

Inbox Zero is really two products: an **AI assistant** that works a connected
Gmail/Outlook account in the background, and a **full email client**
(web/Electron/iOS/Android). Only the assistant is relevant to Bento.

### 1.1 Feature inventory

| Feature | What it does / UX |
|---|---|
| **AI rules ("plain English")** | User writes rules as natural-language instructions ("if it's a newsletter, label and archive"). An LLM picks the matching rule(s) per incoming email and runs the rule's actions. Single- or multi-rule matching; each rule is a name + instructions string. |
| **AI assistant / pre-drafts** | Auto-writes reply drafts in the user's tone for mail that needs a response; the draft sits in the mailbox ready to edit/send. |
| **Reply Zero** | Tracks threads awaiting *your* reply vs. awaiting *their* reply so nothing is dropped — labels + a tracker, not a separate inbox. |
| **Bulk Unsubscriber** | Lists senders you never open, one-click unsubscribe + bulk archive, per-sender engagement stats. |
| **Bulk Archiver** | Mass-archive old mail to clear backlog. |
| **Cold Email Blocker** | Auto-detects and blocks/labels unsolicited cold outreach. |
| **Email Analytics** | Volume/trends/sender stats over time. |
| **Meeting Briefs / Smart Filing** | Pre-meeting briefing from mail + calendar; auto-save attachments to Drive/OneDrive. |
| **Slack & Telegram** | Chat with the assistant to triage from those apps. |
| **Assistant chat** | In-app conversational agent with inbox/calendar/bulk tools and a confirmation step for destructive actions. |
| **Knowledge base + learned writing style** | Per-account knowledge entries (RAG), a learned writing style, and per-sender reply examples feed the drafter. |
| **Auto-execute vs review** | Rules run automatically or queue for approval; drafts are gated by a **confidence threshold** before being surfaced. |

### 1.2 Architecture (verified from source unless marked inferred)

- **Stack:** Next.js (App Router) + TypeScript, Prisma ORM, Turborepo monorepo,
  **Postgres + Redis/Upstash**, Docker Compose + a CLI setup wizard for
  self-hosting.
- **LLM layer** (`apps/web/utils/llms/model.ts`): built on the **Vercel AI SDK**,
  provider-agnostic across OpenAI/Azure/Anthropic/Bedrock/Gemini/**Google
  Vertex**/Groq/Ollama/etc. Models chosen by **role** (`default`/`economy`/`chat`/
  `nano`/`draft`), each role a comma-separated env list forming a **fallback
  chain**; a user API key overrides the default. Vertex reads
  `GOOGLE_VERTEX_PROJECT/LOCATION` + optional service-account key — **confirms
  Vertex-with-ADC is already a solved, first-class path** (for Gemini via
  `@ai-sdk/google-vertex`; Claude-on-Vertex needs the Anthropic-Vertex binding).
- **Gmail connection** (`api/google/webhook`, `api/google/watch`): **push, not
  polling** — registers a Gmail `users.watch` against a **GCP Pub/Sub** topic;
  Google POSTs a history-id on every change; handler acks and processes the delta
  async. Requires a **public HTTPS endpoint + a Pub/Sub topic** — the single
  biggest self-hosting burden.
- **Rule engine** (`utils/ai/choose-rule/…`): an LLM structured-output call
  selects rule(s); prompt is cached and hardened as untrusted, and fed
  **classification feedback** (past manual label add/removes per sender) as hints.
- **Draft pipeline** (`utils/reply-tracker/generate-draft.ts`): skips if no reply
  needed; else assembles in parallel knowledge-base RAG, per-sender reply
  memories + examples + learned style, calendar/booking context, **MCP external
  tools**, attachments — then drafts with a **confidence score**; low-confidence
  drafts are cached but suppressed.
- **Auth:** per-account OAuth (Google/Microsoft), multi-account by design
  (inferred from scoping + schema).

### 1.3 Take / Adapt / Skip

| Idea | Verdict | Reason for Bento |
|---|---|---|
| Rules as plain-English, LLM-selected | **TAKE** | Exactly Bento's triage layer; low config. |
| Classification feedback (past manual actions as hints) | **TAKE** | Same loop as Bento's corrections → memory. |
| Confidence-gated drafts | **TAKE** | Lets Phase 1 pre-draft silently and surface only good ones — ideal for a Gmail-drafts-first MVP. |
| Draft context = knowledge + per-sender examples + learned voice | **TAKE** | This *is* Bento's summarise→research→draft, grounded in the user's voice. |
| MCP servers as optional draft context | **TAKE** | Direct precedent for the brief's Jira/Slack ask (§4.3). |
| Provider-agnostic LLM layer, role-based lists + fallback | **ADAPT** | Keep the role/fallback *idea*; Bento needs only Vertex-ADC (default) + Anthropic-key (fallback), not a 13-provider matrix. |
| Reply Zero (awaiting-you / awaiting-them) | **ADAPT** | Implement as Gmail labels + queue states (`@Action`/`@Waiting`), not a bespoke tracker. |
| Pub/Sub push watch | **ADAPT → SKIP for v1** | Push needs a public HTTPS endpoint + Pub/Sub topic per friend — too heavy for "podman run on a laptop." Bento **polls** the Gmail History API on a timer; Pub/Sub stays an advanced option. |
| Bulk unsubscriber / cold-email blocker / analytics / digest | **ADAPT (later)** | Useful but orthogonal to the review-queue core; a daily digest card fits later, analytics dashboards don't earn their keep for one user. |
| Meeting briefs / recorders / smart filing | **SKIP (v1)** | Heavy calendar/recorder surface; out of scope. |
| Full email client; Slack/Telegram bots | **SKIP** | Bento is a review queue *on top of* Gmail, with Gmail as the fallback; the mobile web card covers "on the go." |
| Postgres + Redis + Upstash + CLI wizard | **SKIP** | Over-built for one user — Bento uses SQLite/files in a single container, no external datastores. |

---

## 2. Gmail label search — the problem, and making it first-class in Bento

Scott's complaint is that he can't reliably search his mail *by label* in Gmail.
His labels are the worst case for Gmail's search: single action labels with a
**leading `@`** (`@Action`, `@Waiting`, `@Read`, `@FYI`) plus customer-reference
labels. Here is exactly why each case breaks, then how Bento makes label search
first-class so none of it matters.

### 2.1 Why label search is broken in Gmail

**Special characters and the leading `@`.** The `label:` operator matches a label
by its name (`label:friends`), and that is the whole problem for `@Action`. Two
documented rules collide with his scheme: a label name with spaces must be written
hyphens-for-spaces or wrapped in quotes (`label:"my label"`), and Gmail's search
tokenizer treats `@` as an address/word separator, not a literal — so
`label:@Action` does not parse as "the label named @Action". Quoting
(`label:"@Action"`) is the documented escape for awkward names, but the
`@`-specific behaviour is inconsistent across Gmail's web and mobile parsers and
isn't crisply specified officially — which is precisely why it feels broken: there
is no reliable string to type. Source (operators + quoting):
https://support.google.com/mail/answer/7190 (leading-`@` fragility is widely
reported, not officially documented — treat as observed).

**Nested labels.** Gmail sub-labels are written `Parent/Child`, and `label:Parent`
does **not** include a parent's children — you must name the child's full path, and
the `/` plus any spaces have to be hyphenated/quoted, which is easy to get wrong.
A tidy nested taxonomy becomes hard to query by hand. Source:
https://support.google.com/mail/answer/7190 (parent-excludes-children and the
exact path-token form are documented thinly; treat the precise token as observed
behaviour).

**The mobile app.** The Gmail iOS/Android app shares the same search *backend*, so
`label:` operators work **if typed correctly** — but there is no label-filter
builder or chip picker in the search UI, and typing `label:"@Action"` on a phone
keyboard is painful. In practice you reach a label on mobile via the hamburger
menu, which gives the label view but not a *combined* query (label + text, or two
labels). Source: https://support.google.com/mail/answer/7190 (the missing mobile
filter UI is a product-UX observation, not a documented limitation).

**Combining labels with text and each other.** Terms AND by default; OR via `OR`
or `{ }`, exclusion via `-` (`-label:@Action`), phrases via `" "`, grouping via
`( )`. So `label:@Action invoice`, `label:x OR label:y`, and `label:x -label:y`
are all expressible — *if* every `label:` token parses, which for `@`-prefixed and
nested names is the shaky part above. One more documented trap: negative operators
act per-message but results are per-conversation, so `-label:@Action` can still
surface a thread if any one message in it lacks the label. Source:
https://support.google.com/mail/answer/7190 (operator table + the negative-
operator/conversation caveat).

**Root cause.** All of it is *name-string parsing*. Gmail only lets you search
labels by typing their display name into a text grammar built for prose, and
`@Action` and `Parent/Child` are hostile to that grammar.

### 2.2 Label search in Bento

Bento sidesteps the parser entirely by searching on **label IDs**, and never makes
the user type a label name.

- **Resolve names to IDs, once.** On startup and on change, Bento calls Gmail's
  `users.labels.list`, which returns every label's stable `id` with its `name` and
  `type`. Bento keeps a name↔ID map. The display name can be `@Action` or
  `Parent/Child` — the ID is opaque and parser-proof. Source:
  https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.labels/list
- **Filter by `labelIds`, not `label:` text.** `users.messages.list` (and
  `threads.list`) take a `labelIds[]` parameter: *only return messages whose labels
  match **all** specified IDs.* That is exact, AND-combined, special-character-proof
  label filtering with no name parsing — the direct fix for `@Action`. Source:
  https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list
- **Mix label IDs with free text.** The same endpoint also takes `q`, which
  "supports the same query format as the Gmail search box." Bento composes:
  selected labels → `labelIds` (AND); free-text words → `q`. For **OR across
  labels** (which `labelIds` can't express, being AND-only), Bento runs one query
  per label ID and unions the results, or builds a `q` of `label:` terms from the
  *resolved* names it already quotes correctly — the user never types them.

**UI — label search as a first-class control:**

- **Label chips / picker.** A chip rail plus a searchable label picker. The user
  *taps* `@Action`, `@Waiting`, a customer label — each becomes a chip. Tapping is
  the primary filter; no syntax. Nested labels render as an indented tree;
  selecting a parent offers "include sub-labels" (Bento adds all descendant IDs),
  fixing the parent-excludes-children gap.
- **Smart search box.** The box accepts a small grammar on top of chips:
  `label:@Action` / `label:"Customers/Acme"` (Bento resolves the token to an ID
  before querying, so the user's `@` and `/` are safe), bare words as free text,
  several `label:` terms (AND by default, `OR` honoured), and `-label:` to exclude.
  Autocomplete turns a typed `label:` token into a chip, so the box and the chips
  are the same filter in two forms.
- **Mobile / responsive.** The chip rail scrolls horizontally and the picker is a
  full-screen sheet on small screens; because filtering is tap-to-chip, the phone
  never needs the awkward `label:"@Action"` keyboard dance that breaks in the Gmail
  app. The same query model (labelIds + q) runs identically on desktop and mobile —
  one implementation, responsive layout.

Net: every Gmail label-search failure above (the `@` prefix, nested labels, the
mobile-typing gap, combining) disappears because Bento filters on IDs and lets the
user tap, not type.

---

## 3. Bento v2 design

### 3.1 Components

Bento is a single container image running one process that supervises three
cooperating parts. One user, one process, one config file.

| Component | Job |
|---|---|
| **Triage engine** | Pulls new/unread threads from Gmail, applies plain-English rules, decides each thread's lane: `handle` (needs a drafted reply), `label-only`, or `ignore`. Cheap and deterministic first; the model is only asked when a rule says "ask the model". |
| **Agent runner** | For `handle` threads, runs the `/inbox` routine: summarise the thread → research (memory + any configured MCP servers) → draft a reply in the user's voice. Writes the result as a **real Gmail draft** on the thread (`drafts.create` with the `threadId` and `In-Reply-To`/`References` headers). Idempotent: one Bento draft per thread, replaced on redo. Runs headless; this is the part that calls Claude on Vertex. |
| **Review API + web UI** | A small HTTP server behind the agent. Serves the mobile-friendly card queue, exposes send/edit/redo/archive/snooze, and owns label search (§2). Talks to Gmail for the mutations. |
| **Memory store** | A local, file-backed store of the user's corrections and preferences (§3.4). No external graph required. |

A single `bento` process runs the triage loop on a timer and serves the web UI;
`bento draft` (one-shot) is the Phase-1 headless entry point (§6).

### 3.2 Data flow

```
Gmail  ──poll──▶  Triage engine  ──rules──▶  lane?
                                              ├─ ignore      → done
                                              ├─ label-only  → apply label(s) via Gmail API
                                              └─ handle       → Agent runner
                                                                   │
                       memory + MCP context ──▶  summarise → research → draft
                                                                   │
                                                 write Gmail DRAFT on the thread
                                                                   │
            Review web UI  ◀── queue card per handled thread ──────┘
                   │
   user action: Send | Edit→Send | Redo "<instruction>" | Archive | Snooze
                   │
         Gmail mutation (send draft / modify labels / defer)
                   │
         correction (edit text, redo instruction, reject) ──▶ Memory store
```

Key properties:

- **Gmail is the system of record.** Every draft Bento produces is a native Gmail
  draft, so if Bento is down or the user is on their phone without it, the draft
  is already in Gmail and can be sent by hand. Nothing is lost if the container
  stops.
- **Idempotent triage.** State (which threads are triaged, drafted, snoozed) is
  derived from Gmail labels Bento owns (e.g. `Bento/Drafted`, `Bento/Snoozed`)
  plus a small local cursor. A restart re-derives state from Gmail, so the local
  store is a cache, not a source of truth.
- **The model never sends.** The agent only ever writes a draft. Sending is a
  human action in the review UI (or in Gmail). This is the safety boundary for a
  tool touching someone's real mail.

### 3.3 Web UI screens

Mobile-first, single column, thumb-reachable actions. Three screens:

1. **Queue** — the default. One card per thread that needs action, newest/most
   urgent first. Each card: sender, subject, a 2–3 line thread summary, the
   drafted reply (collapsed, tap to expand), and the lane/label chips. Primary
   actions on the card: **Send**, **Edit**, **Redo**, **Archive**, **Snooze**.
   A persistent search box at the top (label chips + free text — see §2).
2. **Thread** — tap a card to see the full thread, the draft in an editable box,
   and the same actions. "Redo" opens a one-line instruction field ("make it
   shorter", "decline politely", "ask for the deck") and re-runs the agent on
   that thread only.
3. **Search / filter** — the label-and-text search (§2) as a full screen on
   mobile: pick one or more labels as chips, add free text, AND/OR between
   labels, exclude a label. Results render as the same cards.

No settings screen in v1 beyond what the config file covers; rules live in the
config file and are reloaded on change.

### 3.4 Memory store (works without the MCP graph)

Scott's fleet uses an MCP memory graph on Trentina. **A friend will not have
that**, so Bento ships its own local memory and treats MCP memory as an optional
upgrade (§4, §4-backends).

- **Default: a local file store.** SQLite for structured memory plus a local
  embedded vector index (`sqlite-vec` or equivalent) for semantic recall, under
  the mounted data volume. Records are short, tagged notes:
  voice/style corrections, per-sender preferences ("always formal with this
  customer"), standing facts ("I'm out until the 5th"), and
  redo-instructions that worked. Each correction the user makes in the review UI
  becomes a memory row, tagged by sender/label/kind.
- **Retrieval.** Before drafting, the agent pulls the N most relevant memories by
  tag + recency + a cheap embedding/keyword match, and puts them in the prompt.
  Small enough that a local store is plenty; no vector service required.
- **Optional MCP memory backend.** If the user lists an MCP memory server in
  config (e.g. Scott's Trentina), Bento uses it instead of / alongside the local
  store, through the same interface. The local store is always the floor so the
  product works for a friend with nothing but a Gmail account and a Vertex
  project.

### 3.5 What Bento keeps, and what it passes on (decided 2026-12-30)

Snooze and mute are Bento's own functions, not the messaging platform's.

| Action | Where it takes effect |
|---|---|
| **Snooze / unsnooze** | In Bento for every source. Also in Gmail, the one source with a snooze of its own: a thread snoozed in Bento is snoozed in Gmail until the same time. |
| **Archive / unarchive, read / unread** | In Bento and on the platform, wherever the platform has the control, so a phone and Bento agree. On Slack, archiving a DM or group DM closes it (conversations.close) and unarchive reopens it (conversations.open); a channel has no archive, so there it stays in Bento and is never left. A DM or group DM is marked read or unread by moving Slack's own read mark (conversations.mark); Slack keeps none for a channel thread. |
| **Send, reply, react** | On the platform. A source without all three is not fully supported. Picking another reaction replaces your last one, on Slack too: there you can have several on a message, so one you added in Slack that Bento can't pick stays. |
| **Mute** | Low priority, since snooze covers most of the need. If it is added it gets no button of its own: it is a checkbox in the Snooze dialog, lasts until unmuted, and ends when the snooze does. |

Snooze does not fully replace mute. A new message wakes a snoozed conversation
early, as in Gmail, so a busy group chat comes back as soon as someone posts.

---

## 4. Pluggable backends

Everything that touches the outside world is an interface with a default and at
least one alternative, selected in the config file. Three backend families:

### 4.1 Mail backend

| Option | How | When |
|---|---|---|
| **Direct Gmail API** (default) | The user's own Google OAuth client; Bento stores the refresh token in the data volume. Scope `gmail.modify` (read + label + draft + send), or `gmail.readonly` + `gmail.compose` if the user wants to withhold send. Uses `users.messages`, `users.drafts`, `users.labels`. | Any Gmail account the user can create an OAuth client for. See §5 Risk 1 for the redhat.com caveat. |
| **MCP gateway** | Route Gmail through an MCP server that already holds the credentials (e.g. Scott's Trentina Gmail tools: `list_gmail_labels`, `search_gmail_messages`, `get_gmail_thread_content`, `draft_gmail_message`, `modify_gmail_message_labels`, `send_gmail_message`). Bento calls the MCP tools instead of the Gmail API directly, moving the OAuth problem to the gateway (already solved there). | Users who already run a gateway and would rather not mint their own OAuth client — the right default for Scott himself, and the fallback if a Workspace blocks self-serve OAuth (Risk 1). |

Both implement the same internal `Mail` interface (`list_threads`, `get_thread`,
`create_draft`, `send_draft`, `modify_labels`, `list_labels`), so the triage
engine and UI don't know which is in use.

### 4.2 Model backend

The agent calls Claude. Default path is the **user's own Vertex** via Application
Default Credentials — no API key to paste, no secret in the config file.

- **Vertex via ADC (default).** The user runs `gcloud auth application-default
  login` once; Bento mounts the resulting ADC file. The agent constructs the
  Anthropic **Vertex** client with the user's `project_id` and `region` (e.g.
  `global`) — no Anthropic API key. Model ID is the bare first-party string
  (e.g. `claude-opus-5-5`) and is **configurable**, because which Claude models a
  Vertex project exposes is per-project (see §5 Risk 2 — this fleet's own
  deployment has Opus and `claude-sonnet-4@20250514` but **not**
  `claude-sonnet-4-5`, concrete proof that Vertex Claude access is curated, not
  uniform).
- **Two ways to drive it, both on ADC:**
  - *Anthropic Vertex client* directly (`AnthropicVertex(project_id, region)`) —
    simplest; Bento owns the agent loop (summarise → research → draft). Good for
    Phase 1. On Vertex, current-generation models use the bare ID
    (`claude-opus-5-5`); dated snapshots use an `@` separator
    (`claude-sonnet-4@20250514`); `region` may be `global` (recommended), a
    multi-region (`us`/`eu`), or a specific region.
  - *Claude Agent SDK* pointed at Vertex — batteries-included harness (agent loop,
    context management, web/read-write tools, MCP client, subagents), for when we
    want the agent to pull context from the user's MCP servers (§4.3) without us
    writing that plumbing. Point it at Vertex with env vars, no API key:
    ```
    CLAUDE_CODE_USE_VERTEX=1
    ANTHROPIC_VERTEX_PROJECT_ID=<gcp-project>
    CLOUD_ML_REGION=<region>          # e.g. global, us-east5
    GOOGLE_APPLICATION_CREDENTIALS=/gcloud/application_default_credentials.json
    ```
- **Fallback: Anthropic API directly.** If the user has no Vertex entitlement
  (likely, per Risk 2), they set an `ANTHROPIC_API_KEY` instead and Bento uses
  the first-party client. Same agent, different transport.

Default model: `claude-opus-5-5`; a cheaper model (e.g. `claude-haiku-5-5`) is
configurable for the triage "ask the model" calls to keep cost down.

### 4.3 Optional extra context — MCP servers the user lists

Users can list MCP servers in config (Jira, Slack, a memory graph, …). When
present, the agent is given those tools during the research step, so a draft
about a ticket can pull the ticket, or a reply to a colleague can check the
relevant Slack thread. This is purely additive: with no MCP servers listed, Bento
still works on Gmail + local memory alone. The Claude Agent SDK model path (§4.2)
makes this nearly free since it already speaks MCP.

---

## 5. Open risks

Both risks below gate whether a self-hosting Red Hatter can actually run Bento.
Each is tagged **VERIFIED** (citable mechanism) or **UNVERIFIED** (needs a test
inside Red Hat).

### 5.1 Risk — Can a user's own OAuth client read their redhat.com Gmail?

**VERIFIED (the Google mechanism):**
- Gmail read access (`gmail.readonly`) is a **restricted scope**. By default an
  app requesting it must pass OAuth brand verification **and**, if Gmail data
  passes through a server, an **annual third-party security assessment (CASA)** —
  a multi-week process.
  Source: https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification
- **Verification is NOT required** when the consent screen's user type is
  **Internal** or **Personal**, or while publishing status is **Testing**.
  Sources: https://support.google.com/cloud/answer/10311615 and the "Exceptions
  to verification requirements" section of the restricted-scope page above.
  - **Internal** = used only by people in the *same* Workspace/Cloud Identity org;
    the GCP project must be *owned by that org*, and "the app might need approval
    from an organization administrator." This is the clean path for a redhat.com
    employee reading their own redhat.com Gmail — **if** they can make the project
    inside the redhat.com org.
  - **Personal/Testing** works for "only you / a few known users" but an
    unverified app gets a **7-day refresh-token lifetime** — tokens expire weekly,
    which would break a headless assistant.
- Workspace admins can independently **block or allowlist which apps (third-party
  and internal) touch Gmail data**, overriding the above.
  Source: https://support.google.com/a/answer/7281227

**UNVERIFIED (the crux — needs a Red Hatter to test):**
1. Can a redhat.com user **create a GCP project inside the redhat.com org** (vs.
   org policy locking project creation to IT)?
2. Does redhat.com's Workspace config **allow a self-made Internal app to hold the
   `gmail.readonly` restricted scope**, or is Gmail API access allowlisted?

*What to test:* on a redhat.com account, console.cloud.google.com → create a
project → configure an OAuth consent screen and see whether **Internal** user
type is offered (it appears only if the project sits in the org) → add
`gmail.readonly` and attempt the consent flow. If consent is blocked, it's an
admin allowlist. Fallbacks (both **admin action, not self-serve**): a Workspace
**service account with domain-wide delegation** granted by a redhat.com admin; or
the existing **MCP gateway (Trentina)**, which already brokers Gmail for the
fleet — which is exactly why Bento's mail backend is pluggable (§4.1).

### 5.2 Risk — Who at Red Hat has Vertex access to Claude?

**VERIFIED (the mechanism):**
- Claude is available on Google Vertex as **partner models in Model Garden**.
  Using them needs a GCP project with the Vertex AI API enabled, partner models
  **explicitly enabled**, billing, and ADC credentials with an aiplatform role.
  Source: https://cloud.google.com/vertex-ai/generative-ai/docs/partner-models/use-claude
- **Concrete evidence that access is per-deployment and curated, not uniform:** on
  *this fleet's own* Vertex deployment, `claude-sonnet-4-5` is not enabled
  (requests 404 with "not available on your vertex deployment"; only
  `claude-sonnet-4@20250514` and the Opus we run are present). Model availability
  is set per project/deployment by whoever provisioned it — which is why Bento's
  model ID is configurable (§4.2).

**UNVERIFIED:**
- Whether a *typical* Red Hatter has a GCP project with Vertex + Claude enabled
  and billing. Red Hat is an IBM subsidiary and IBM's own AI stack (watsonx) may
  mean Vertex is not broadly provisioned to employees.

*What to test / confirm with Red Hat IT:* is there an internal Red Hat GCP org
with Vertex entitlements, who administers it, and is there a self-serve path to
enable Anthropic partner models + billing? **Fallback that sidesteps this
entirely:** the **Anthropic API directly** (`api.anthropic.com`) with a
personal/team key — Bento's model backend treats Vertex-via-ADC and Anthropic-key
as interchangeable config (§4.2), so a friend without Vertex can still run it.

---

## 6. Phased build plan

Inner loop first: get Scott pre-drafting into his own Gmail within a week, then
grow a UI around it. Points are relative (same scale as the Ashigaru sizing).

### Phase 1 — Pre-drafting into Gmail drafts, no UI  · ~5 pts
**Goal:** Scott runs Bento headless for a week and reviews everything from the
Gmail app. No web UI yet.
- Gmail backend (direct API): list threads, read a thread, create a draft,
  read/apply labels. (2)
- Model backend: Vertex-via-ADC path + Anthropic-key fallback; the agent loop
  summarise → draft in the user's voice. (2)
- `bento draft` one-shot: for each untriaged inbox thread that looks like it
  needs a reply, write a Gmail draft; tag drafted threads with a `Bento/Drafted`
  label. Run it on a timer (systemd/cron or a loop in the container). (1)
  - Idempotency is the `Bento/Drafted` label alone: drafted threads are excluded
    from the search, so a re-run never writes a second draft. Re-drafting a thread
    (replacing its existing draft) needs a draft-delete the gateway does not yet
    expose, so **redo arrives with draft delete in a later phase**; Phase 1 has no
    redo flag.
- **Exit check:** a week of real drafts in Scott's Gmail he can send or bin from
  his phone. Corrections are manual for now (just edit in Gmail).

### Phase 2 — Rules triage + local memory  · ~4 pts
- Plain-English rules engine: config-file rules → lane (`handle`/`label-only`/
  `ignore`); cheap model classification only where a rule asks. (2)
- Local memory store + retrieval into the draft prompt; seed it from a few
  hand-written voice/preference notes. (2)

### Phase 3 — Review web UI  · ~5 pts
- Review API over the agent (queue, thread, actions). (2)
- Mobile-first web UI: queue + thread screens, Send/Edit/Redo/Archive/Snooze,
  corrections flow back into memory. (3)

### Phase 4 — First-class label search  · ~3 pts
- Label picker/chips + search box (`label:` + free text + multiple labels +
  exclude), resolved via Gmail `labels.list` IDs not name parsing (§2);
  responsive on mobile. (3)

### Phase 5 — Pluggable backends + friend packaging  · ~4 pts
- MCP mail gateway option; optional MCP context servers (Jira/Slack); optional
  MCP memory backend. (2)
- The friend install: the ≤5-line config, the container image, `podman run` /
  `podman kube play`, verified on Podman Desktop (Mac/Windows). (2)

Phases 1–2 are the product's spine; 3–5 make it something a friend can run.

---

## 7. The friend install

<!-- Kept last so §4 install detail reads after the backends it configures. -->

**Design target:** one config file of ≤5 lines, and one `podman` command. Works
on Linux `podman` and on Podman Desktop (Mac/Windows) unchanged.

### 7.1 The config file (`bento.toml`, ≤5 lines)

The default (Vertex + direct Gmail) needs only what can't be inferred or obtained
by a login flow:

```toml
gmail_address = "you@redhat.com"
vertex_project = "your-gcp-project"
vertex_region  = "global"
voice          = "concise, warm, first person"   # optional
```

Everything else has a default: model = `claude-opus-5-5`, mail backend = direct
Gmail, memory = local file, poll interval, label names Bento owns. Credentials
are **not** in this file — they come from two one-time login flows whose outputs
Bento mounts:
- Gmail OAuth refresh token (first run opens the consent flow; token saved to the
  data volume).
- GCP ADC from `gcloud auth application-default login` on the host.

An Anthropic-key user swaps two lines (`anthropic_api_key_file` instead of the
two `vertex_*` lines). An MCP-gateway user adds a `[mail.mcp]`/`[mcp.*]` block.

### 7.2 Running it with podman

**Simplest — `podman run`:**

```bash
# one-time host logins
gcloud auth application-default login

podman run -d --name bento \
  -p 8080:8080 \
  -v ./bento.toml:/etc/bento/bento.toml:ro,Z \
  -v bento-data:/var/lib/bento \
  -v "${HOME}/.config/gcloud/application_default_credentials.json":/etc/bento/adc.json:ro,Z \
  -e GOOGLE_APPLICATION_CREDENTIALS=/etc/bento/adc.json \
  quay.io/crunchtools/bento:latest
```

Then open `http://localhost:8080`, complete the Gmail consent once, and the queue
appears.

**Reproducible — `podman kube play`** (same thing as a Kubernetes YAML, which is
what Podman Desktop shows and what survives a machine move):

```yaml
# bento.yaml
apiVersion: v1
kind: Pod
metadata:
  name: bento
spec:
  containers:
    - name: bento
      image: quay.io/crunchtools/bento:latest
      ports:
        - containerPort: 8080
          hostPort: 8080
      env:
        - name: GOOGLE_APPLICATION_CREDENTIALS
          value: /etc/bento/adc.json
      volumeMounts:
        - { name: config, mountPath: /etc/bento/bento.toml, readOnly: true }
        - { name: adc,    mountPath: /etc/bento/adc.json,   readOnly: true }
        - { name: data,   mountPath: /var/lib/bento }
  volumes:
    - name: config
      hostPath: { path: ./bento.toml, type: File }
    - name: adc
      hostPath: { path: ./adc.json, type: File }
    - name: data
      persistentVolumeClaim: { claimName: bento-data }
```

```bash
podman kube play bento.yaml
```

### 7.3 Podman Desktop on Mac and Windows

The same commands work inside Podman Desktop because it runs a Podman machine (a
Linux VM); the user runs them in the Podman Desktop terminal or via the GUI's
"Play Kubernetes YAML". Two portability rules the design must honour:

- **Paths and the ADC file.** On Mac/Windows the host home differs; the config
  and ADC paths are the only machine-specific lines, so the install doc gives the
  Mac/Windows path to `application_default_credentials.json`
  (`~/.config/gcloud/...` on Mac/Linux; `%APPDATA%\gcloud\...` on Windows) and
  the user edits two mount lines. `podman kube play` with relative `hostPath`
  keeps this to editing one file next to the YAML.
- **SELinux `:Z` is Linux-only.** On Mac/Windows the `:Z` suffix is ignored/
  harmless; the doc notes it's needed only on SELinux Linux hosts. No other
  per-OS difference — the image is the same, the port is the same, the browser
  URL is the same.

Net: a friend installs by writing a 4-line `bento.toml`, running one `gcloud`
login and one `podman` command, and opening a browser tab.

---

## Appendix — delivery note

`crunchtools/bento` does not yet exist on GitHub (it is waiting on Scott to
create it), and the gateway refuses a clone of it. This design is committed on
branch `fix/a2604-bento-v2-design` so it is ready to push the moment the repo
exists; the PR (title ending `(a2604)`) is opened then.
