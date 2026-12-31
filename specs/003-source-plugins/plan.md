# Plan: Source plugins — one contract for every Bento source

- **Spec:** `specs/003-source-plugins/spec.md`
- **Status:** Draft
- **Prerequisite:** none open. Scott answered every question on 2026-12-31
  (spec §7): auto-open is designed in §3.6; the recipient picker is S3b; the
  Slack workspace fold is S6; Slack and LinkedIn attachment capture is S14.
  **Launch cut:** S1–S14 including S3b; S15–S18 ship after launch (§8). Baseline at `ac72135`: `pytest` 1265 passed, `node --test`
  1026 passed.
- **Build order:** trust first, then breadth (spec §3). Phase A proves "never a
  wrong send", "never a misfiled or duplicated message" and "always show stale";
  Phase B fills the Basic gaps; Phase C is the decoupling that lets a sixth
  source land without touching the core.

> This is the **how**. Every claim about today's code is cited `file:line` at
> `ac72135`; paths are relative to the repo root, with `E/` = `extension/chrome/`,
> `S/` = `src/bento/`, `W/` = `web/static/`. The plan writes no code; §8 orders
> the PRs for the seat that does.

## 1. Approach

A Bento source has two halves, and the contract has two halves to match:

- **A page-side driver** (the content scripts in `E/`) that reads the service's
  tab, drives its own controls, and answers the worker's questions. Today the
  worker knows each driver by name: a five-entry tab table (`E/background.js:2324-2330`),
  a script ladder keyed on URL regexes (`:2121-2135`), fixed account constants
  (`:297-302`), `indexOf("@")` to tell Gmail from the rest (`:1055`, `:2001`),
  per-platform `if`s inside the tab keeper (`:2383`, `:2394`), and one drain
  function per source (`:1033-1086`, `:1983-2060`). All of that moves into one
  **driver table**, `E/drivers.js`, loaded like `tabpick.js` and testable under
  `node:test`.
- **A server-side descriptor** (`S/sources/<id>.py`) that declares identity,
  defaults, the capability table, the recovery policy and the per-source rules the
  store applies today by `source == "…"` ladders: refusals (`S/store/actions.py:313-330`),
  mirror sets (`:85-119`), opposites (`:124-130`), queue rules (`:403-451`), thread
  locators (`S/store/labels.py:618-660`), send guards (`S/store/drafts.py:249-257`),
  provider class (`S/models.py:124-127`), lookback (`S/store/accounts.py:102-106`).
  The registry is served at `GET /api/sources`, and the web UI reads the
  capability table from it instead of testing source names (`W/app.js:41-43`,
  `:88-107`; `W/app-compose.js:44-51`; `W/app-thread.js:951-957`).

The two halves meet on the **account**: it gains a `url` column; the driver table
says how to reduce a tab's URL to an account URL; the worker matches tab to
account by that URL; and health is reported per account URL. Health is built
first because it needs only the driver table and one new endpoint, and because it
is today's main Basic gap (two sleeping tabs, nobody told: #10, 2026-12-30/31).

Request flow after the port, for one archive on any source: web → `POST /api/actions`
→ `perform_action` asks the descriptor *is this `n/a`, `bento` or `native`?* →
Bento-local change, then `queued` only for `native` whose mirror is on and whose
thread the descriptor can locate → `GET /api/actions/pending` → worker looks the
account's driver up in the table → that driver's `applyActions(tab, actions)` →
the page drives its own control → report. No source name on the path.

## 2. Components

| Component | Responsibility | Constitution IDs |
|---|---|---|
| `S/sources/_contract.py` (new) | The action catalogue with tiers; `Tier`; `SourceDescriptor` (frozen dataclass): id, label, url pattern + example, identity, defaults, capabilities, mirror setting and set, recovery policy, health cadence, `n/a` reasons, thread locator, send guard | K6, C7, D3 |
| `S/sources/{gmail,slack,messages,messenger,linkedin}.py` (new) | One descriptor each, declaring exactly today's behaviour (§4 table) | K6 |
| `S/sources/__init__.py` (new) | Registry `SOURCES`, `source(id)`, `capability(source, action)`, `KNOWN_SOURCES`; a `register()` hook for the test-only sixth source | K6, C7 |
| `S/eml.py:31-32` (edit) | `KNOWN_SOURCES`/`DEFAULT_SOURCE` imported from the registry | K6 |
| `S/store/health.py` (new mixin) + `S/store/_schema.py` (edit) | `source_health` table; record a tab report; record last read / last stored per account; the health view with work-waiting counts | P1, P2, C7 |
| `S/store/base.py:131` `_migrate` (edit) | `accounts.url` column; fill fixed-URL drivers; create `source_health` | K6 |
| `S/store/accounts.py` (edit) | `url` on `Account`; `upsert_account(..., url)`; `learn_account_url`; `update_account(url=…)` | K6 |
| `S/store/actions.py`, `labels.py`, `drafts.py`, `snoozes.py` (edit) | Replace source ladders with descriptor calls; behaviour unchanged, proven by the existing suites | A2, A4, C7 |
| `S/webserver/_sources.py` (new mixin) + `_dispatch.py` (edit) | `GET /api/sources`, `GET/POST /api/sources/health`, `POST /api/sources/<account>/control`; `control` one-shot on `/api/sync/wait` | A3, K11 |
| `S/webserver/_settings.py`, `_helpers.py` (edit) | `url`/`driver`/pattern in account JSON; URL validation on update | K6 |
| `E/drivers.js` (new) | `BENTO_DRIVERS`: match, scripts, ping, account kind, `accountUrlOf`, recovery policy, reload-on-update; pure, exported for tests | A3, C7 |
| `E/background.js` (edit, many small PRs) | Read the table everywhere it names a source; post health; URL-keyed tab→account; route drains/sends by driver; execute controls under policy | A3, K11 |
| `E/common.js` (edit) | `Bento.start(source, scrapeAll, enrich, opts)`: de-dup rules from `opts`, not source names (`:191-219`, `:445`) | C7 |
| `E/content.js`, `slack-content.js`, `messages-content.js`, `messenger-content.js`, `linkedin-content.js` (edit, small) | Ping replies gain `signed_in` and `url_key`; pass de-dup `opts`; nothing else | A3, P1 |
| `W/app-settings.js`, `app-settings-detail.js` (edit) | Sources health panel; driver + URL + pattern on the account detail; controls | D2 |
| `W/app.js`, `app-compose.js`, `app-thread.js`, `app-inbox.js` (edit) | Capability lookups replace source-name tests | D3 |
| `docs/manual-qa/*.md`, `README.md`, `docs/adding-a-source.md` (new) | Action tags, scoring formula, how to add a source | D1, D2 |
| `tests/test_sources.py`, `tests/test_source_health.py`, `tests/test_manual_qa_docs.py`, `tests/js/drivers.test.js`, `tests/js/health.test.js` (new) + edits to existing suites | No live calls; fakes for tabs, pages, store | C7 |

## 3. Data and interfaces

### 3.1 The server descriptor

```python
# S/sources/_contract.py (shape, not code)
BASIC    = ("read", "mark_read", "mark_unread", "archive", "unarchive", "label",
            "new_message", "reply", "react", "open_attachments")
ENHANCED = ("spam", "delete", "mute", "snooze", "edit_unsend", "send_attachments")
Tier     = Literal["native", "bento", "n/a"]

@dataclass(frozen=True)
class SourceDescriptor:
    id: str                      # "gmail" … ; the messages.source / accounts.kind value
    label: str                   # "Gmail"
    url_pattern: str             # regex a stored account URL must match
    url_example: str             # shown in Settings; "https://mail.google.com/mail/u/0/"
    multi_account: bool          # True only for gmail and slack today
    fixed_account: str | None    # "messages" | "messenger" | "linkedin" | None
    personal: bool               # provider class, fail-closed (S/models.py:124-127)
    default_lookback_days: int | None   # 14 for the chat sources, None for gmail
    default_tab: str             # "summary" | "original"
    capabilities: dict[str, Tier]       # every catalogue action, no gaps
    reasons: dict[str, str]             # the one-line "why" for each n/a
    mirror_setting: str | None   # "messages_mirror" | "messenger_mirror" | "gmail_label_mirror" | None
    mirror_actions: tuple[str, ...]     # today's _X_MIRROR_ACTIONS
    archive_is_local: bool       # stamps archived_at (slack/messages/messenger/linkedin)
    opposites: tuple[tuple[str, ...], ...]
    recovery: Recovery           # wake_tries, reload_frozen, reattach_only, open_tab: bool,
                                 # open_cap (attempts before "gave up"), open_backoff_s (first wait)
    health_cadence_s: int        # how often it must be heard from (read) before "quiet"
    def thread_id_of(self, bento_thread_id) -> str | None   # today's _<src>_thread_id
    def send_refusal(self, draft_row) -> str | None         # today's send_draft guards
```

`capability(source, action)` returns the tier or `"n/a"` for an unknown source,
so a stray source name fails closed. `register(descriptor)` exists for tests only
and refuses an id already registered.

### 3.2 The extension driver table

```js
// E/drivers.js (shape)
const BENTO_DRIVERS = {
  gmail:     { match: "https://mail.google.com/*", scripts: ["common.js", "content.js"],
               ping: "BENTO_WHOAMI", account: "address",
               accountUrlOf: (u) => origin + /\/mail\/u\/\d+(?:\/d\/[^/?#]+)?/ match + "/",
               wake: { tries: 1, reloadFrozen: false, reattachOnly: false, keepRunning: true,
                       openTab: true, openCap: 5, openBackoffMs: 5 * 60 * 1000 },
               reloadOnUpdate: true },
  slack:     { …, ping: "BENTO_SLACK_LOOK", account: "url",  accountUrlOf: origin + "/client/<T…>/",
               wake: { tries: 3, reloadFrozen: true, … } },
  messages:  { …, ping: "BENTO_PING", account: "fixed", fixedAccount: "messages",
               accountUrlOf: () => "https://messages.google.com/web/",
               wake: { tries: 0, reloadFrozen: false, reattachOnly: true, keepRunning: false, openTab: false },
               reloadOnUpdate: false },
  messenger: { …, ping: "BENTO_MSGR_PROBE", account: "fixed", wake: { tries: 3, … } },
  linkedin:  { …, ping: "BENTO_LI_LOOK",   account: "fixed", wake: { tries: 3, … } },
};
```

These values are exactly today's: tries and pings from `E/background.js:2324-2330`;
Slack-only frozen reload `:2394-2397`; Messages gets no Web Lock `:2383` and
refuses it page-side `E/common.js:491`; Messages excluded from reload-on-update
`:2537-2545`; the `/mail/u/N(/d/…)` grouping regex `:2369`; the script ladder
`:2121-2135`. A test asserts the table against `manifest.json` (`content_scripts`
files and `host_permissions`) so the two cannot drift.

### 3.3 Schema changes (all additive, in `_migrate`)

```sql
ALTER TABLE accounts ADD COLUMN url TEXT NOT NULL DEFAULT '';
-- fill at migration: kind='messages'  -> 'https://messages.google.com/web/'
--                    kind='messenger' -> 'https://www.messenger.com/'
--                    kind='linkedin'  -> 'https://www.linkedin.com/messaging/'
--                    gmail, slack     -> '' (learned from the first tab, §3.5)
CREATE TABLE IF NOT EXISTS source_health (
    driver        TEXT NOT NULL,
    url_key       TEXT NOT NULL,             -- the account URL the tab reduced to; never deeper
    account       TEXT NOT NULL DEFAULT '',  -- accounts.address once known ('' while learning)
    tab_state     TEXT NOT NULL DEFAULT '',  -- closed|asleep|frozen|absent|silent|refused|awake
    answering     INTEGER NOT NULL DEFAULT 0,
    signed_in     TEXT NOT NULL DEFAULT '',  -- 'yes'|'no'|''(unknown)
    duplicates    INTEGER NOT NULL DEFAULT 0,
    reported_at   TEXT NOT NULL DEFAULT '',
    last_read_at  TEXT NOT NULL DEFAULT '',  -- a read finished (batch or inbox-truth), even empty
    last_stored_at TEXT NOT NULL DEFAULT '', -- a batch stored >= 1 row
    last_error    TEXT NOT NULL DEFAULT '',  -- plain words, no content
    PRIMARY KEY (driver, url_key)
);
```

`accounts.kind` **is** the driver column already (`S/store/_schema.py:197`); the
API and UI present it as `driver`. No rename.

### 3.4 Endpoints

| Method, path | Who | Body / returns |
|---|---|---|
| `GET /api/sources` | web, extension | `[{id, label, url_pattern, url_example, multi_account, personal, capabilities, reasons, recovery, health_cadence_s}]` |
| `POST /api/sources/health` | extension (`?v=` gated like every extension POST, `S/webserver/_dispatch.py:122-132`) | `{driver, url_key, account?, tab_state, answering, signed_in, duplicates}` → upsert |
| `GET /api/sources/health` | web | per account: the row above + `quiet` (now − `last_read_at` > cadence) + `{queued, held, failed}` from `actions` and failed `drafts` |
| `POST /api/sources/<account_id>/control` | web | `{action: "read_now"\|"wake"\|"reattach"\|"open_tab"\|"close_duplicates"}`; 409 with the policy reason when the driver's recovery forbids it (`open_tab` and `wake` on `messages`; `open_tab` on an account with no URL); otherwise parks a one-shot `control` on `/api/sync/wait` (same pattern as `sweep` and `open_messages`, `S/webserver/_sync.py:77-85`). A manual `open_tab` also resets the account's open backoff |
| `PATCH /api/accounts/<id>` (existing) | web | gains `url`; 400 with `url_pattern` when it does not match the driver's |
| `GET /api/accounts` (existing) | web | each row gains `url`, `driver` (= kind), `url_pattern`, `url_example` |

`last_read_at` / `last_stored_at` are stamped server-side from `_ingest`
(`S/webserver/_sync.py:167-250`) and `_inbox_truth` (`:338`), keyed by the
batch's `account` → the account's `url`, so no extension change is needed for them.

### 3.5 Tab ↔ account by URL

1. The worker caches `/api/accounts` (refreshed on the five-minute alarm and on
   every `BENTO_ACCOUNT_STATE`, `E/background.js:1714-1727`).
2. For a driver, `chrome.tabs.query({url: match})`, then `accountUrlOf(tab.url)`.
3. A tab belongs to the account whose `url` equals that key. For a `fixed` driver
   the key is constant and the account is the fixed one.
4. Learning: when an account's `url` is `''` (Gmail and Slack after the
   migration), the worker falls back to today's identity ping — `BENTO_WHOAMI`
   returns the page's address (`E/content.js:2401`, `currentAccountAddress`
   `:1142-1154`); `BENTO_SLACK_LOOK` will return the `/client/<T…>` id
   (`E/slack-content.js:330-333`) — and posts `{account, url_key}` with the next
   batch (`BENTO_BATCH` gains `account_url`, `E/common.js:419-433`); `_ingest`
   calls `learn_account_url`, which writes only onto `''`.
5. Safety net: when a tab at an account's URL answers the identity ping with a
   different address than the stored one, the worker does not use it for that
   account and reports `signed_in: "other"`; Settings shows "signed in as another
   account at this URL". Gmail's `N` can follow sign-in order, so this is the
   check that makes URL matching safe to trust.

Today's picker (`E/tabpick.js:7-21`, one tab per address with a live session
preferred) survives inside step 4 as the tie-break among tabs that share a URL
key.

### 3.6 Health report and recovery

`tendTabs` (`E/background.js:2365-2409`) already computes everything the report
needs — asleep (`isAsleep` `:2335-2337`), frozen (`:2355-2357`), answering (the
ping), kept — and today sends it to the log as counts (`tabDiag` `:2340-2342` →
`/api/diag`, which stores nothing, `S/webserver/_sync.py:583-592`). The change is
to post one `/api/sources/health` row per `(driver, url_key)` group at the end of
each group, and to read the policy from the table instead of `if (platform === …)`.
Two gaps the report closes that today's log cannot: a frozen Google Messages tab
counts as healthy because it has no ping (`:2390` with `tries: 0, no ping`), and
Messages' re-attach path (`findMessagesTab` `:378-391`, `injectMessagesTab`
`:340-365`, `MESSAGES_TAB_TROUBLE` `:367-373`) reports only to the log.

`signed_in` comes from each driver's ping reply. Today only Gmail has a proxy
(`session` on `BENTO_WHOAMI`, `E/content.js:87-92`, from `gm("session")`
`E/gmail-sync.js:376-378`); Slack can answer from token presence
(`E/slack-api.js:181-182`); Messenger, LinkedIn and Messages have **no sign-out
detection at all** (audit: `E/messenger-content.js:3345-3360` reports a grid, not a
login; no authwall check in the three LinkedIn files; no pairing/QR check in
`E/messages-content.js`). Step S8 adds one each; Messages' needs a live-tab probe
for the pairing-screen selector first, the same discipline as spec 002 T1.

Recovery is driven by the table. Wake = `reloadStopped` (`:2346-2352`) up to
`tries`; re-attach = inject the driver's scripts in place (`:2128-2160`,
`:340-365`); Google Messages is `reattachOnly` with `tries: 0` and `openTab:
false`. **Opening a missing tab** (spec §4.1, settled) is new behaviour, designed
so:

- *Condition.* Per account (not per driver): after the alarm's `tendTabs` pass,
  an account whose `url` is set and whose `accountUrlOf` key matches **no** tab
  of its driver is *missing*. An account with `url == ''` is never opened
  (health: "learning its URL"). For Gmail this means `/mail/u/1/` is opened even
  while `/mail/u/0/` is open, and never while any tab reduces to `/mail/u/1/`.
- *The open.* `chrome.tabs.create({url: account.url, active: false})` — the one
  place in the extension that may call it; a test pins that. The new tab is
  marked `autoDiscardable: false` once it reports `BENTO_PAGE_READY`
  (`E/background.js:2413-2418`), so it becomes the kept tab.
- *Cap and backoff.* State per account in `chrome.storage.session`
  (`bentoOpen_<account>`: `{attempts, nextAt}`), like `bentoWakeTries_*`
  (`:2372`). First miss → open at once (attempt 1). If the account is missing
  again at a later pass, open only when `now >= nextAt`, with `nextAt = now +
  openBackoffMs × 2^(attempts−1)` (5, 10, 20, 40, 80 min). After `openCap`
  attempts → state `gave_up`; no further automatic open. The state resets when
  the account's tab has been present and answering for one full hour, or when
  the user presses **Open a tab**, which is also how "gave up" is cleared.
- *Logging.* Every open posts `workerDiag("tab-open", {driver, attempt, ok,
  gave_up})` — counts and a driver name, no URL — and a health row update:
  `open_attempts`, `open_state` (`idle|waiting|gave_up`), `next_open_at`. Settings
  shows "opened a tab (attempt 2 of 5)", "waiting until <time>", or "gave up,
  click to open".
- *What it must never do.* Open for `messages`; open when any tab already reduces
  to the account URL; open an account whose URL fails its driver's pattern;
  focus the tab. Each is a test.

`source_health` gains three columns for this: `open_attempts INTEGER`,
`open_state TEXT`, `next_open_at TEXT` (added in S9b's migration).

### 3.7 The capability table drives the UI

`W/app.js` loads `/api/sources` once into `BENTO_SOURCES`; a pure
`bentoCapability(source, action) → {tier, reason}` replaces: `bentoSourceCanSend`
(`W/app.js:41-43`), `bentoReportSpamControl` (`:88-107`), the compose From
ladder (`W/app-compose.js:44-51`), the label grey-out and `canUnarchive` list
(`W/app-thread.js:951-957`), the "React only for chat sources" test, and the
Messenger label note (`W/app-inbox.js:282`). The server mirror in `perform_action`
becomes: `n/a` → return `None` (refused, today's `:313-330`); `bento` → local
only; `native` → local then `queued` when `mirror_setting` is on (or absent) and
`thread_id_of` resolves — the three blocks at `:410-441` collapse to one.

## 4. Capability table, from the code at `ac72135`

Tier words: **native** the platform does it through the open tab; **bento**
Bento-local only; **n/a** the action has no meaning on the source and the UI says
why; **missing** no code path today (not yet declared `n/a`, not built). A `*`
means *behind a mirror setting that defaults off or dry-run, so Bento-local until
turned on*: Messages `messages_mirror` (`S/store/_constants.py:136`, read at
`S/store/actions.py:293`, `:410-417`); Messenger `messenger_mirror` (read at
`:294`, `:422-430`, `:889`; **no default in `DEFAULT_SETTINGS` and no Settings
toggle** — the UI builds one only for Messages, `W/app-settings-detail.js:342-377`);
Gmail `gmail_label_mirror.dry_run` (`S/store/_constants.py:127`, `:881-882`).

| Action (tier) | Gmail | Slack | Google Messages | Messenger | LinkedIn |
|---|---|---|---|---|---|
| read (B) | native — sync-service list `E/content.js:1732-1765` → `E/gmail-sync.js:465-489`; DOM `E/content.js:1156-1268`; source via `view=om` `:710-808` | native — DOM `E/slack-content.js:458-592`; read-only API `E/slack-api.js:24-39`, `:919-1027`, `:1172-1211` | native — DOM `E/messages-content.js:994-1018`, `:1053-1174`, `:1232-1274`; 1-min look alarm `E/background.js:57-58`, `:2571-2579` | native — DOM `E/messenger-content.js:1733-1807`; list walk `:2474-2560` | native — observes voyager GraphQL `E/linkedin-graphql.js:26-41`, `:74-116`; rows `E/linkedin-content.js:1170-1201` |
| mark read (B) | native — `^u` removed `E/content.js:411`; local flip `S/store/actions.py:391-397` | native DM/group only — `S/store/actions.py:442-451`, `S/store/labels.py:655-660`; opens the conversation `E/slack-content.js:878-897`. Channel threads: bento | native* — opens the row `E/messages-content.js:1559-1574` | native* — row menu "Mark as read" `E/messenger-content.js:934`, `:2802-2826` | native — opening is the read `E/linkedin-actions.js:577-579`; queued `S/store/actions.py:442-449` |
| mark unread (B) | native — `^u` added `E/content.js:412` | native DM/group only — `[data-qa="mark_unread"]` `E/slack-content.js:899-921`; re-check `E/background.js:1604-1612` | native* — row menu, allow-listed label `E/messages-content.js:1511`, `:1388-1400`, `:1413` | native* — `E/messenger-content.js:933` | native — menu "mark as unread" `E/linkedin-actions.js:18`, `:487-543` |
| archive (B) | native — `^i` removed `E/content.js:406`; `S/store/actions.py:348-353` | bento — `archived_at` stamp `S/store/actions.py:346-360`; stays `local` `:403-407` | native* — row menu `E/messages-content.js:1409-1421`; local first `S/store/actions.py:347-363` | native* — "Archive chat" `E/messenger-content.js:931`; done when the row stays gone `:2786-2791` | native, live, no toggle — `S/store/actions.py:113-119`, `:435-441`; done only on LinkedIn's `addCategory ARCHIVE` `E/linkedin-actions.js:998-1004` |
| unarchive (B) | native — `^i` added `E/content.js:407`; refused without a Gmail id `S/store/actions.py:335-339` | bento — `S/store/actions.py:329-334`, `:368-378` | native* — Archived box by name+snippet `E/messages-content.js:1580-1622` | native* — navigates to `/archived/` `E/messenger-content.js:2276-2295` | native — `E/linkedin-actions.js:17`, `:1002` |
| label (B) | native for labels Gmail has, bento for Bento-only — `S/store/actions.py:752-824`; ids `E/content.js:1383-1415`; `@` strips dry-run by default | bento — `S/store/labels.py:131-136`, `:341` | bento — local only `S/store/actions.py:405-408` | **missing** — greyed "no labels or folders" `W/app-thread.js:951-954`, `W/app-inbox.js:282`; → bento (S12) | **missing** — greyed `W/app-thread.js:951-954`; → bento (S12) |
| new message (B) | native — drives Gmail compose `E/content.js:2302-2394`; worker `E/background.js:1693-1710` | **missing** today — refused `S/store/drafts.py:254-257`, `W/app-compose.js:47-49`; → native via the picker (S3b) | **missing** today — `W/app.js:41-43`, `W/app-compose.js:128-129`, `E/messages-content.js:2155`; → native via the picker (S3b) | native — exactly one exact name match `E/messenger-content.js:3104-3197`, `:3178` | n/a, settled a2820 — `S/store/drafts.py:249-253`; `E/linkedin-actions.js:360-361` |
| reply (B) | native, Bento presses Send in the hidden tab — `E/content.js:2068-2126`, `:2379-2390`; guards `:322-334`, `:355-361`, `:2177-2186`, `:1949-1951` | native, Bento clicks Send — `E/slack-content.js:721-830`; guard `bentoSlackThreadGuard` `:29-35` at `:694`, `:770`, `:779`; `wrongWorkspace` `:644-649` | native, **human press** — words placed `E/messages-content.js:2154-2257`, nothing presses Send `:2002`, `:2167-2169`; outcome `:2263-2312`; conversation proven `:2213`, `:2166`, `:2176`, `:2192`, `E/background.js:1750-1752` | native, Bento presses Enter — `E/messenger-content.js:2955-3207`, `:3047-3049`; identity from DOM `:1090-1116` at `:3006`, `:3033`, `:3086`; typing ack `:2998-3005` | native, Bento presses Send — `E/linkedin-actions.js:363-405`, `:296-314`; pane proof `:202-209` at `:376-377`, `:383`, `:567` |
| react (B) | n/a — no Gmail emoji `S/store/actions.py:624-637` | native, 6 emoji — `E/slack-content.js:931-989`; `S/models.py:98` | native, live — `E/messages-content.js:2084-2133`; `S/store/actions.py:613-660` | native* (local pill always, queued when mirror on) — `E/messenger-content.js:3266-3339`; `S/store/actions.py:640-642` | native — `E/linkedin-actions.js:429-484`; `S/store/actions.py:609-643` |
| open attachments (B) | native, partial — bytes from the om source, served `S/webserver/_threads.py:276-282`, `S/webserver/_media.py:85-110`; parts over 23 MB dropped `E/content.js:273-304` | **missing** — no file capture `E/slack-content.js:560-561` | native, photos only — `E/messages-content.js:1158-1163`, `:1178-1188`; `S/store/media.py:68-99`; video/audio/files label-only `:509-518` | native, pictures only — `E/messenger-content.js:1548-1562`, `:1702-1731`; other media deep-link `:1019-1030` | **missing** — text labels only `E/linkedin-content.js:441-459` |
| spam (E) | native — `^s` `E/content.js:409`; `S/store/actions.py:387-390` | n/a — `W/app.js:102-104` | n/a — `W/app.js:98-101` | native*, e2ee only, confirm_live — `S/store/actions.py:314-316`; `E/messenger-content.js:956-958`, `:2649-2676` | n/a — refused `S/store/actions.py:318-320`; `W/app.js:94-97` |
| delete (E) | native (Trash, never permanent) — `E/content.js:408`; `S/store/actions.py:69`, `:385-386` | n/a — `S/store/actions.py:313-316`; trash is a local label `:383-384` | bento → mirrors as **archive** when mirror on — `E/messages-content.js:585-591`; `S/store/actions.py:85-89` | native*, confirm_live — `E/messenger-content.js:2718-2769`; `S/store/actions.py:466`; `trash` refused `:329` | native, confirm_live — `S/store/actions.py:321-324`; dialog `E/linkedin-actions.js:546-563` |
| mute (E) | n/a — `S/store/actions.py:314-317` | n/a — same | n/a — same | native* — `E/messenger-content.js:944-950`, `:2621-2643` | native — `S/store/actions.py:113-119`; `E/linkedin-actions.js:19-20` |
| snooze (E) | native — `S/store/snoozes.py:76-120`; `E/content.js:1554-1568`; `E/gmail-sync.js:429-451` | bento — `S/store/snoozes.py:84-85` | bento — same | bento — same | bento — same |
| edit/unsend (E) | missing | missing — `ALLOWED` is read-only `E/slack-api.js:24-39` | missing | missing | missing — only a received recall is drawn `E/linkedin-content.js:520` |
| send attachments (E) | missing — `S/store/drafts.py:65-75`; `E/content.js:2250-2266` | missing — `E/slack-content.js:674-682` | missing — `E/messages-content.js:2156`; `E/background.js:1757` | missing — text only `S/store/drafts.py:66-75` | missing — `E/linkedin-actions.js:365`, `:378` |

**Launch-bar reading (100 % Basic).** Every Basic cell is `native` or `bento`
except: label on Messenger and LinkedIn (closed by S12), new message on Slack and
Google Messages (closed by S3b, the recipient picker), and open attachments on
Slack and LinkedIn (closed by S14). All three are inside the launch cut; the
launch-bar table in S13 therefore has no `missing` Basic cell once S14 lands.
Gmail react and LinkedIn new message are `n/a`
by nature and settled respectively. Enhanced is measured, not promised.

**Corrections to the research handover** (`research-exedore3.md`, folded in and
deleted): Gmail "open attachments" is bytes-from-platform, served by Bento
(`native`, partial), not `bento`; Messenger "label" is `missing` today and becomes
`bento` under the tiers, not `n/a`; Messenger `messenger_mirror` has no default and
no toggle; Messenger's driver header still calls itself read-only
(`E/messenger-content.js:6-8`, `E/background.js:72-75`, `:298-299`) and
`README.md:150` repeats it.

### 4.1 Identity and account today (what S4–S6 replace)

| | Gmail | Slack | Messages | Messenger | LinkedIn |
|---|---|---|---|---|---|
| account id | address scraped from the page `E/content.js:1142-1154` | `lastActiveTeamId` or `/client/T…` `E/slack-content.js:291-314`; **but** the API backfill uses the Grid org id `E…` when present `E/slack-api.js:269-281` (folded by S6) | fixed `"messages"` `E/messages-content.js:32-33`, `E/background.js:297`, `S/models.py:80` | fixed `"messenger"` `E/messenger-content.js:47`, `S/models.py:86` | fixed `"linkedin"` `E/linkedin-content.js:32-33`, `S/models.py:109` |
| tab match | `GMAIL_MATCH` + WHOAMI picker `E/background.js:264-294`, `E/tabpick.js:7-21` | `/client/<id>` `E/background.js:1312-1314`, `:1341-1349` | host only `E/background.js:378-391` | host only `:780-784` | `/messaging/*` `:1840-1845` |
| `/mail/u/N` | read only for om URLs and the keep-awake grouping `E/content.js:606-609`, `E/background.js:2369`; no N↔address table | — | — | — | — |
| upsert | `_ingest` `S/webserver/_sync.py:202-203` → `S/store/accounts.py:84-111`, pending+disabled | same | same, 14-day lookback `:105` | same | same |
| provider | allowlist `S/models.py:111-120` | Vertex | personal by design `S/models.py:124-127` | personal | personal |

## 5. Security and privacy

- **Nothing new leaves the browser but state words.** A health row is
  `driver, url_key, account, tab_state, answering, signed_in, duplicates`; the
  `url_key` is the account URL the driver reduced the tab URL to (`/mail/u/1/`,
  `/client/T…/`, or the service origin), never a conversation path. A test posts a
  Messages conversation URL and a LinkedIn thread URL through `accountUrlOf` and
  asserts the key carries neither id (P1, P2).
- **Diagnostics keep the counts-only rule** (`E/background.js:487-493`,
  `S/webserver/_sync.py:583-592`); the health endpoint stores no free text except
  `last_error`, which is built from fixed phrases (`MESSAGES_TAB_TROUBLE`
  `E/background.js:367-373` is the model).
- **The send paths move, they do not loosen** (A2, A4, K8). `send_draft` stays the
  single path with the armed token (`S/store/drafts.py:232-262`); its two guards
  become `descriptor.send_refusal` with the same strings and tests; Messages gains
  the server-side check the extension already makes (`thread_id` must start with
  `messages:`, `E/messages-content.js:2155`). Page-side guards
  (`bentoSlackThreadGuard`, Messenger's DOM identity, LinkedIn's pane proof, Gmail's
  chip check) are untouched.
- **Recovery policy is declared, not inferred** (A3). The worker may wake
  (reload-in-place) and open only where the table says, never a Google Messages
  tab; a control the policy forbids is refused by the server with 409 before it
  reaches the long-poll, and again by the worker. `chrome.tabs.create` appears in
  exactly one function (`openMissingTab`, §3.6) and a grep test pins that; it
  opens only an account's stored URL, which has already passed the driver's
  pattern, so the extension never navigates to a URL it did not validate.
- **Trust boundary:** tab (session, decryption) → content script (state, counts,
  the account URL) → worker → loopback → Bento (store, serve, never send). The
  descriptor registry is server code, not user data; the web UI reads it over the
  same loopback as everything else.

## 6. Testing

No live service in CI (C7). Fakes: `tests/_fakes.py` store and page fakes; the
DOM harnesses in `tests/js/*-page.test.js`; a fake `chrome` for
`tests/js/background.test.js`.

| Spec acceptance criterion | Test |
|---|---|
| Health shown per source, updates within a check | `tests/test_source_health.py`: post reports, read view, `quiet` flips past cadence; `tests/js/health.test.js`: `tendTabs` with fake tabs (asleep/frozen/silent/awake) posts the expected rows |
| Discarded tab woken up to `tries`, never brought forward | `tests/js/background.test.js`: policy table drives `reloadStopped`; `tabs.update({active})` never called from `tendTabs` |
| Messages never reloaded or duplicated | `tests/js/drivers.test.js`: `messages.wake.tries === 0`, `reattachOnly`, `openTab === false`, `reloadOnUpdate === false`; grep test: `chrome.tabs.create` only inside `openMissingTab` |
| Missing tab opened once, backed off, capped, logged | `tests/js/background.test.js`: fake clock and tabs — attempt 1 at once; second miss waits 5 min, third 10; attempt 6 never happens and state is `gave_up`; no open when any tab reduces to the URL, when `url == ''`, or for `messages`; `tabs.create` called with `active: false`; a `tab-open` diag per attempt; manual `open_tab` resets |
| Controls work remotely or are greyed with reason | `tests/test_webserver.py`: 409 with reason for `wake` on messages; one-shot `control` appears once on `/api/sync/wait` |
| No content in health or logs | `tests/js/drivers.test.js`: `accountUrlOf` strips conversation/thread paths; `tests/test_source_health.py`: `last_error` from fixed phrases only |
| Driver and URL per account; pattern enforced | `tests/test_store.py`: migration fills fixed URLs, leaves gmail/slack `''`, `learn_account_url` writes only onto `''`; `tests/test_webserver.py`: PATCH refused with `url_pattern` |
| Two Gmail accounts, two URLs, each from its own tab | `tests/js/tabpick.test.js` (rewritten): tabs at `/mail/u/0/` and `/mail/u/1/` map to two accounts; a tab whose WHOAMI address differs is skipped and reported `other` |
| UI reflects declarations, no source-name tests | `tests/js/app.test.js`: `bentoCapability` cases; a grep test that `W/app*.js` no longer contains `=== "messenger"`-style source literals in control logic (allow-list for display strings) |
| Server refuses `n/a`, applies `bento` | existing `tests/test_messenger_actions.py`, `test_undo.py`, `test_drafts.py` unchanged and green after S11 and S15; `tests/test_sources.py`: every descriptor covers every catalogue action |
| Bento-local labels on Messenger/LinkedIn | `tests/test_labels.py`: apply/remove on a `messenger:` thread; nav counts |
| Manual QA docs well-formed | `tests/test_manual_qa_docs.py`: each platform file carries exactly `B1`–`B10` and `E1`–`E9` and no other cases; `FRAMEWORK.md` states the Basic 10/10 bar; `conventions.md` points at `FRAMEWORK.md` |
| Property checks (§6.1) | the eight invariants below, each an automated test rather than a manual QA case |
| Sixth source with no core change | `tests/test_sources.py::test_register_fake_source`, `tests/js/drivers.test.js` with an added entry; the PR diff touches only `tests/` and `docs/` |
| Send guards intact | `tests/test_drafts.py`: the Slack, LinkedIn and new Messages refusals, same strings |
| New message via picker resolves to one conversation | `tests/test_webserver.py`: `/api/recipients` lists known conversations only; a Slack/Messages compose without a resolved `thread_id` is 400; `tests/js/compose.test.js`: Send disabled with zero or several matches, enabled with one |
| Slack/LinkedIn attachments shown, nothing logged | `tests/js/slack.test.js`, `tests/js/linkedin-page.test.js`: a fixture with a file yields a `photos`/media ref through `enrichPhotos`; diag carries counts only |

### 6.1 Property checks (automated, not manual cases)

The invariants a manual run used to assert by hand are automated tests, so every
build enforces them and a QA run is left to the click-and-see cases:

| Property | Test |
|---|---|
| No misfiles or duplicates | `tests/js/dedup.test.js`: `rowSignature`/`seenKey` keep each message in one conversation; a cross-conversation fixture never collides |
| Message text never logged | `tests/test_source_health.py`, `tests/js/drivers.test.js`: `last_error` and diags carry fixed phrases and counts only |
| Controls are honest | `tests/test_webserver.py`: every control either acts or returns 409 with the descriptor's reason; none silently no-ops |
| A failed send says so | `tests/js/background.test.js`: a send the tab can't complete resolves to `not_sent` with retry, never a Sending that spins forever |
| Pairing never broken | `tests/test_undo.py`, `tests/test_messenger_actions.py`: an action and its opposite round-trip (the mirror set stays paired) |
| Survives reload | `tests/js/background.test.js`: after a simulated extension reload, `tendTabs` resumes and nothing re-ingests |
| List complete and ordered | `tests/js/*-page.test.js`: the scraped conversation list is complete, newest-first, with real times — no batch shares one placeholder |
| Undo honours the 5-second delay | `tests/test_undo.py`: a sent action holds for the five-second window and cancels cleanly within it |

## 7. Risks and alternatives

- **One contract or two?** Alternative: a single JSON file read by both halves.
  Rejected: the worker would need an async fetch before it can tend tabs, and the
  server would read extension files for behaviour. Chosen: two declarations with
  a test that pins both to `manifest.json`, plus `/api/sources` for the UI.
  VERIFIED mechanism (the server already reads the manifest for the version,
  `S/webserver/_extension.py:95-103`).
- **Gmail `/mail/u/N` is not stable** across sign-in order. UNVERIFIED (reasoning,
  not a Google statement). Mitigated by §3.5 step 5: URL first, address check
  second, fail closed with a health flag. Residual risk: a user who re-signs-in
  in a different order sees "signed in as another account" and fixes the URL in
  Settings.
- **Slack Grid identity split** (`T…` from the page, `E…` from the API,
  `E/slack-api.js:269-281`, acknowledged at `S/store/inbox.py:583-584`). Blocks
  URL matching, and so auto-open, for Slack until S6 folds it. VERIFIED.
- **Auto-open and the Gmail lockout.** Gmail tabs that loaded on their own once
  got the account locked (`E/background.js:2322`, `:254-260`), which is why #46
  existed. The settled design opens at most `openCap` times with exponential
  backoff and never two tabs for one URL, so the worst case is five background
  loads in about two and a half hours, then silence and a Settings note. Residual
  risk UNVERIFIED (Google's threshold is unknown); the cap is a descriptor value
  and can be lowered per driver without code elsewhere.
- **Sign-out detection on Messages needs a live probe** for the pairing screen's
  selector; until then `signed_in` is `unknown` there, which the panel shows
  honestly. UNVERIFIED until the probe (S8).
- **Ladder refactors regress behaviour.** The suites for every driver are large
  (`tests/test_messenger*.py` 100+ cases, `tests/js/*-page.test.js`); S11 and S15
  must land with zero test edits other than additions. Residual risk is in paths
  without tests; the rule for the seat is: move the condition, keep the string.
- **PR size.** The background.js edits are split by concern (table, health,
  matching, drains, sends, controls) so each stays near 400 lines. The QA-tag PR
  is large by line count but docs-only.

## 8. Rollout — ordered, PR-sized steps, trust first

Each step is one PR with its own `changelog.d/<id>.md` (R2), its tests, and docs
in the same PR (D2). Sizes: S ≈ < 150 changed lines, M ≈ 150–400, L > 400 (and
is split). "Done when" is the merge gate. The order follows Scott's framing:
never a wrong send; never a lost, misfiled or duplicated message; always show
stale; then the Basic gaps; then breadth. A step that serves none of those is in
Phase C, last.

### Phase A — trust

*A1 — the two tables everything else reads.*

- **S1 — Server source registry.** *Files:* `S/sources/_contract.py`,
  `S/sources/__init__.py`, `S/sources/{gmail,slack,messages,messenger,linkedin}.py`,
  `S/eml.py:31-32` (import), `S/webserver/_sources.py` (new mixin, `GET /api/sources`),
  `S/webserver/_dispatch.py` (route), `tests/test_sources.py`. Descriptors
  declare exactly the §4 table (a `missing` cell is declared as today's effective
  tier — `n/a` with the reason the UI already shows — so nothing changes yet).
  *Done when:* every descriptor covers every catalogue action; ids and
  `url_pattern` hosts match `manifest.json` `host_permissions`; `KNOWN_SOURCES`
  unchanged; `/api/sources` returns five entries. **M**
- **S2 — Extension driver table.** *Files:* `E/drivers.js` (new),
  `E/background.js` (`importScripts("tabpick.js", "drivers.js")`; replace
  `BENTO_TABS` `:2324-2330`, the script ladder `:2121-2135`, the
  `refreshOpenTabs` list `:2537-2545`, the `platform === "slack"/"messages"`
  tests in `tendTabs` `:2383`, `:2394`, the `/mail/u/` regex `:2369` with
  `accountUrlOf`), `tests/js/drivers.test.js`, `tests/js/manifest.test.js`
  (extend). *Done when:* table equals manifest; `messages` policy is `tries 0,
  reattachOnly, keepRunning false, openTab false, reloadOnUpdate false`;
  `accountUrlOf` strips conversation and thread paths; `tendTabs` behaviour
  identical under `background.test.js`. **M**

*A2 — never a wrong send.*

- **S3 — Send guards by descriptor, plus the Messages server check.** *Files:*
  `S/store/drafts.py:249-257` (`descriptor.send_refusal`, same strings;
  **new**: a `messages` draft whose `thread_id` does not start with `messages:`
  is refused server-side, matching the extension's own check
  `E/messages-content.js:2155`), `:350-356` (no-report hint by descriptor),
  `S/sources/*.py` (the guards), `tests/test_drafts.py`. *Done when:* the Slack
  and LinkedIn refusals pass with their existing strings; the new Messages
  refusal has a test; Gmail and Messenger unchanged. **S**
- **S3b — Recipient picker for Slack and Google Messages.** New message stays
  Basic (spec §4.3). *Files:* `S/webserver/_threads.py:511-523` (generalise
  `/api/messenger/recipients` to `GET /api/recipients?source=&account=&q=`,
  returning Bento's known conversations for that account — `thread_id`, display
  name, chip — from the `L` rows, as `S/store/inbox.py:846-885` does for
  Messenger; never a raw number or address beyond what the row already shows),
  `S/webserver/_threads.py:583-625` (`_draft_create`: a `compose` on `slack` or
  `messages` must carry a `thread_id` the picker resolved; the server then sets
  `slack_channel`/`slack_conv_id` exactly as a reply does, `:539-566`, so
  `send_draft`'s guards `S/store/drafts.py:254-257` and S3's Messages check hold
  unchanged), `W/app-compose.js:44-51`, `:128-129` (From enabled for Slack and
  Messages; a To picker fed by `/api/recipients`; Send disabled until **exactly
  one** conversation is selected, with "pick one conversation" / "several
  match" shown), `W/app.js:41-43` (`bentoSourceCanSend` → capability lookup
  with `requires_picker`), `S/sources/slack.py`, `S/sources/messages.py`
  (`new_message: native`, `requires_picker: True`), `tests/test_webserver.py`
  (recipients endpoint; compose without `thread_id` refused 400),
  `tests/test_drafts.py` (send path unchanged), `tests/js/compose.test.js`
  (Send gating). No extension change: the Slack send and the Messages prepare
  already take their conversation from the draft (`E/background.js:1419-1438`,
  `:1785-1798`). *Done when:* a Slack or Messages compose cannot reach `queued`
  without one resolved conversation; the two QA cases SL-04 and GM-03 are
  runnable. **M**
- **S4a — Account URL, server.** *Files:* `S/store/_schema.py:195-223`,
  `S/store/base.py` (`ALTER … url`; fill the three fixed URLs), `S/store/_rows.py`
  (`Account.url`), `S/store/accounts.py` (`upsert_account(url=)`,
  `learn_account_url`, `update_account(url=)`), `S/webserver/_helpers.py`
  (`_account_json` adds `url`, `driver`, `url_pattern`, `url_example`;
  `_account_update_fields` validates `url` against the descriptor),
  `tests/test_store.py`, `tests/test_webserver.py`. *Done when:* migration on a
  pre-existing db fills fixed URLs and leaves gmail/slack `''`; PATCH with a
  non-matching URL returns 400 carrying the pattern. **M**
- **S4b — Account URL, extension and UI.** *Files:* `E/content.js:2401`
  (WHOAMI adds `url_key`), `E/slack-content.js:309-314`, `:993-998` (prefer the
  URL's `/client/T…` for `url_key`; LOOK adds it), `E/common.js:419-433`
  (`BENTO_BATCH.account_url` from `scrapeAll().account_url`),
  `E/background.js:2164-2182` (forward), `S/webserver/_sync.py:202-203`
  (learn), `W/app-settings-detail.js` (Driver select — enabled only while
  pending or empty — URL field, pattern hint), `tests/js/gmail-page.test.js`,
  `tests/js/slack.test.js`, `tests/js/app.test.js`. *Done when:* a Gmail tab at
  `/mail/u/1/` teaches its account that URL once; Settings shows driver, URL and
  pattern for all five. **M**
- **S5 — Tab ↔ account by URL.** *Files:* `E/background.js` (`openGmailTabs`
  `:264-294` → `tabsByAccount(driver)` per §3.5; consumers `:508`, `:1057`,
  `:1207`, `:2001`, `:2073`; `openSlackTabs` `:1341-1349` uses `account.url`;
  replace `indexOf("@")` `:1055`, `:2001` with `driver.account === "address"`),
  `E/tabpick.js` (tie-break only), `tests/js/tabpick.test.js` (rewrite),
  `tests/js/background.test.js`. *Done when:* two Gmail tabs on two URLs route
  actions **and sends** to their own account; a mismatched WHOAMI address at an
  account URL is skipped and reported `other`; an account with `url == ''` still
  works through the identity ping. **M**
- **S6 — Fold Grid-keyed Slack accounts** (settled: the workspace is the account). *Files:*
  `S/store/base.py` migration moving `messages.account`, `actions`, `drafts`,
  `source_health` rows from `E…` to `T…` when both exist; `E/slack-api.js:269-281`
  (`accountFor` returns the team id); `tests/test_store.py`,
  `tests/js/slack-api.test.js`. **S**

*A3 — always show stale or asleep.*

- **S7 — Health report and table.** *Files:* `S/store/_schema.py`
  (`source_health`), `S/store/base.py` (`_migrate`), `S/store/health.py` (new
  mixin) + `S/store/__init__.py`, `S/webserver/_sources.py` (`POST`/`GET
  /api/sources/health`), `S/webserver/_sync.py:167-250`, `:338` (stamp
  `last_read_at`/`last_stored_at` per account), `E/background.js` `tendTabs`
  (post one row per `(driver, url_key)` group with the matched `account`;
  duplicates counted), `tests/test_source_health.py`, `tests/js/health.test.js`.
  *Done when:* a fake tab set produces the expected rows; `quiet` is computed
  from `health_cadence_s`; a frozen Messages tab is reported (today's blind spot
  `E/background.js:2390`); `/api/diag` untouched. **M**
- **S8 — Signed-in per driver.** *Files:* `E/content.js:87-92` (`signed_in`
  from `session`), `E/slack-content.js:993-998` + `E/slack-api.js:181-182`
  (token presence), `E/messenger-content.js:3345-3360` (login form → `no`),
  `E/linkedin-actions.js:589-594` (`/authwall`, `/login`, `/checkpoint` → `no`),
  `E/messages-content.js` (pairing screen → `no`; selector from a counts-only
  live probe recorded in this PR's description, as 002 T1), the five
  `*-page.test.js`. *Done when:* each ping reply carries `signed_in` of
  `yes|no|unknown` and the panel shows it. **M** (five small edits)
- **S9a — Settings health panel and inbox stale line.** *Files:*
  `W/app-settings.js` (new "Sources" section, one card per account, polls
  `/api/sources/health` every 30 s; replace the repeated global "last check-in"
  `:516-523`; fix the hint `:382`), `W/app-shell.js` (status line "N sources
  quiet / asleep", so the inbox never looks complete when it isn't), `W/app.css`,
  `README.md:150` (Messenger is not read-only), `tests/js/app.test.js` (pure
  wording helper). Also here, because the card is where a mirror switch belongs:
  `S/store/_constants.py:136` gains `"messenger_mirror": {"enabled": False,
  "dry_run": True}` beside `messages_mirror` (today the flag is read at
  `S/store/actions.py:294`, `:889` with no default), `S/webserver/_helpers.py`
  `_validate_settings_partial` accepts it, and the Messages-only toggle at
  `W/app-settings-detail.js:342-377` becomes one per driver with a
  `mirror_setting` in its descriptor; `tests/test_server_config.py`,
  `tests/test_messenger_actions.py` (default off, dry-run on). *Done when:* the
  five acceptance fields render for each account from a fixture; a quiet source
  is visible from the inbox; greyed controls show the policy reason (wired in
  S9b); the Messenger card shows its mirror toggle and the default is explicit.
  **M**
- **S9b — Auto-open with cap and backoff, and the remote controls.** *Files:*
  `E/background.js` (`openMissingTab` per §3.6 — the one `chrome.tabs.create`;
  called from the alarm after `tendTabs`; `bentoOpen_<account>` state;
  `tab-open` diag), `S/store/_schema.py` + `S/store/base.py` (`open_attempts`,
  `open_state`, `next_open_at` on `source_health`), `S/webserver/_sources.py`
  (`POST /api/sources/<id>/control`, 409 by policy; `open_tab` resets backoff),
  `S/webserver/_sync.py:77-85` (`control` one-shot), `E/common.js:585-603`
  (relay `BENTO_CONTROL`), `E/background.js` (execute: `read_now`, `wake`,
  `reattach`, `close_duplicates` — never for `messages` —, `open_tab`),
  `W/app-settings.js` (buttons; "gave up, click to open"), `tests/js/background.test.js`
  (the §6 open-tab row), `tests/test_webserver.py`. *Done when:* the §6 tests
  pass; `chrome.tabs.create` exists only in `openMissingTab`; Google Messages
  refuses `open_tab`, `wake` and `close_duplicates` with reasons. **M** (split
  into S9b-ext and S9b-server if it passes 400 lines)

### Phase B — the Basic gaps, measured

- **S10 — Capabilities drive the UI.** *Files:* `W/app.js` (load `/api/sources`;
  `bentoCapability`; replace `:41-43`, `:88-107`), `W/app-compose.js:44-51`,
  `W/app-thread.js:951-957` (+ react gating), `W/app-inbox.js:282`,
  `tests/js/app.test.js`, `tests/js/compose.test.js`. *Done when:* no control
  logic in `W/app*.js` tests a source literal (grep test); greyed controls show
  the descriptor's reason. **M**
- **S11 — Server refusals and local archive by descriptor.** *Files:*
  `S/store/actions.py:313-330` (refusals → `capability(...) == "n/a"`), `:335-340`
  (unarchive), `:354-363` (`archive_is_local`), `tests/test_sources.py`
  additions; existing suites unchanged. **M**
- **S12 — Bento-local labels on Messenger and LinkedIn.** *Files:*
  `S/sources/messenger.py`, `S/sources/linkedin.py` (`label: bento`; the UI
  follows from S10), `S/store/labels.py` if any source filter exists in nav
  counts, `tests/test_labels.py`. **S**
- **S13 — Manual QA to Basic and Enhanced** (docs; lane D, no code). *Files:*
  `docs/manual-qa/{gmail,slack,messages,messenger,linkedin}.md` rebuilt to the ten
  Basic (`B1`–`B10`) and twelve Enhanced (`E1`–`E12`) cases — one short click-and-see
  script each, identical across all five files with only the platform's observable
  result differing; `docs/manual-qa/FRAMEWORK.md` (new; the single source for the
  cases, the unified-path rule, how a run is driven through Claude in Chrome, how a
  run is recorded under `docs/manual-qa/runs/YYYY-MM-DD-<platform>.md`, and the
  Basic %/Enhanced % scoring with Basic supported only at 10 of 10);
  `docs/manual-qa/README.md` (index pointing at `FRAMEWORK.md`);
  `.specify/memory/conventions.md` (a "Manual QA: Basic and Enhanced" section
  pointing at `FRAMEWORK.md`). All other cases deleted. *Done when:* every platform
  file carries exactly `B1`–`B10` and `E1`–`E9`; the bar and scoring live in
  `FRAMEWORK.md`. **M** (docs)
- **S13-test — Manual QA conformance** (lane D). *Files:*
  `tests/test_manual_qa_docs.py`. *Done when:* each platform file has exactly the
  twenty-two case ids `B1`–`B10` and `E1`–`E12` and no others; `FRAMEWORK.md` states
  the 10/10 Basic bar; `conventions.md` points at `FRAMEWORK.md`. **S** Waits: S13.
- **S14 — Attachment capture on Slack and LinkedIn** (settled: build; one PR each).
  Slack: file blocks from `E/slack-content.js:458-592` / `E/slack-api.js:510-511`
  through `Bento.enrichPhotos` (`E/common.js:142-177`) with a Slack CDN `cdn`
  regex, served by `/api/media`. LinkedIn: the drawn attachment `<img>`s in
  `E/linkedin-content.js:441-459` the same way. Each **M**.

*The Basic gaps — the three Basic cases no driver fully covers yet. Each names its
lane and its waits so no seat idles.*

- **S19 — Platform phrase search (B9).** Reach the platform for messages older
  than Bento's stored window and bring the match back into the thread. *Split so
  lanes don't collide:* **S19-wkr** (lane B) owns the worker and driver plumbing —
  a search request routed to the account's driver and its results merged into the
  store without duplicating what Bento already holds; **S19-content** (lane D) owns
  the per-driver content-script query against each platform's own search. *Files:*
  B — `E/background.js`, `E/drivers.js`, the server search route,
  `tests/js/background.test.js`; D — `E/{content,slack-content,messages-content,
  messenger-content,linkedin-content}.js`, `tests/js/*-page.test.js`. **M** each.
  Waits: S19-wkr on S7; S19-content on S19-wkr **and** S4b-ext.
- **S20 — Forward and quote-reply on the chat platforms (B6).** *Quote-reply*
  (a message-targeted reply) already sends on all four chat drivers — Messages via
  `reply_to_message_id`, Messenger via `reply_to`, LinkedIn via `quote()`, Slack as
  a thread reply — and each is already pinned by a page test (Slack's thread
  composer, Messages' quote bubble, Messenger's Reply on the bubble, LinkedIn
  quoting the answered message), so S20 adds no quote-reply code.
  *Forward* is a compose to a conversation the user picks through the S3b recipient
  picker, sent down the one send path, carrying the source message's text under a
  `Forwarded from <conversation label>` header line — no native forward dialog, so
  LinkedIn forwards like the rest, as a new message into the picked conversation.
  The forward body is built server-side in `_draft_create`/`_threads` (lane A,
  coordinated with its owner). *Files:* `tests/js/{slack,messages,messenger,
  linkedin}-page.test.js` (lane D); `S/store/drafts.py`, `S/webserver/_threads.py`
  (lane A). **M** Waits: S3b (the recipient picker) **and** S4b-ext.
- **S21 — Gmail reactions (B7)** (lane D). Add react / change / remove on Gmail to
  match the other drivers. *Files:* `E/content.js`, `tests/js/*-page.test.js`.
  **S** Waits: S4b-ext.

---

**Launch cut.** Everything above this line — S1 through S21, S3b included — is
the launch. It is what makes Bento trustworthy (no wrong send, no misfiled
message, stale shown) and 100 % Basic on all five platforms. Phase C below is
the decoupling that lets a sixth source land without touching the core; it ships
after launch.

---

### Phase C — breadth: the core forgets source names (after launch)

- **S15 — Mirror sets, opposites, locators by descriptor.** *Files:*
  `S/store/actions.py:85-130`, `:403-451` (one queue block),
  `S/store/labels.py:618-660` (`descriptor.thread_id_of`; Slack's channel rule
  stays as its hook), `S/store/snoozes.py:84-85`, `S/webserver/_actions.py`
  where it names a source; tests unchanged plus `test_sources.py`. **M**
- **S16 — `Bento.start` options.** *Files:* `E/common.js:183-219`, `:445`
  (`opts.signatureFields`, `opts.seenBy`, `opts.keepFetchedEml`), each content
  script's `Bento.start` call (`E/content.js:2509`, `E/slack-content.js:1048`,
  `E/messages-content.js:1666`, `E/messenger-content.js:3380`,
  `E/linkedin-content.js:1226`), `tests/js/dedup.test.js`,
  `tests/js/common.test.js`. *Done when:* `rowSignature`/`seenKey` contain no
  source literal; de-dup tests pass unchanged with the opts each source
  declares. **M**
- **S17a — Worker action drains by driver.** *Files:* `E/background.js:1033-1086`
  (route by the account's driver to a handler on the table entry: gmail →
  `applyInGmail`, messages → one-by-one `sendApply`, messenger →
  `drainMessengerActions`, linkedin → `drainLinkedinActions`, slack →
  `drainSlackActions`; bodies unchanged), `tests/js/background.test.js`. **M**
  **S17b — Worker sends by driver.** `E/background.js:1983-2060` the same way
  (`sendGmailInTab`, `sendSlackDraft`, `prepareMessagesDraft`,
  `sendMessengerDraft`, `onLinkedinTab`). **M**
- **S18 — Sixth-source proof and docs.** *Files:* `tests/_fake_source.py`
  (descriptor registered through `register()`), `tests/test_sources.py`
  (`test_register_fake_source`: ingest a batch, perform an action, refuse an
  `n/a`), `tests/js/drivers.test.js` (an added entry tends and reports),
  `docs/adding-a-source.md`, `README.md` sources section, stale headers
  (`E/messenger-content.js:6-8`, `E/background.js:72-75`, `:298-299`). *Done
  when:* the diff touches only `tests/` and `docs/` for the new source, and the
  README says how. **M**

### Phase D — platform search (after S2; parallel with Phase C)

A Bento search for an **exact phrase** must reach the service for messages older
than Bento's 14-to-90-day window and pull the hits in. Whether a source *can*
search its history is a descriptor fact, not a UI or server branch (Scott's
unified-path rule, #10 2026-12-31): Gmail and Slack already reach their own
server search (`gm("list", {query})` rebuilding Gmail's list view,
`E/gmail-sync.js:461-477`; `search.messages`, `E/slack-api.js:796-852`); Google
Messages, Messenger and LinkedIn expose no web message-search today, so their
driver declares search absent and the UI says "search not available here" from
that fact alone.

- **S19 — Platform search (plumbing).** *Lane B.* *Files:* `E/drivers.js`
  (a `search` field per driver: `{ message: "BENTO_SEARCH" }` for gmail and
  slack, `null` for the three chat sources until a page-side search exists),
  `S/webserver/_search.py` (new mixin), `S/webserver/__init__.py` (add
  `SearchMixin` to `BentoApp`), `S/webserver/_dispatch.py` (routes),
  `S/webserver/_protocol.py` (stubs), `E/background.js` (`drainSearches`:
  route an account's pending search to its driver's page message, ingest the
  reply as a normal `BENTO_BATCH` with `view: "search"`, then report;
  `E/drivers.js` also gains `driverIdForAccount`), `tests/js/drivers.test.js`,
  `tests/js/background.test.js`, `tests/test_webserver.py`. This step is the
  source-nameless plumbing only; the page-side search per source is S19-ext.
  *Shape:* web → `POST /api/search {account, query}`
  → an **in-memory** one-shot park per account on `AppBase` (like `sweep`,
  `S/webserver/_dispatch.py:86`; no schema change, so lane C's
  `_schema.py`/`base.py` stay untouched; a search is transient — re-run after a
  restart) + `self._sync.poke()` → worker `GET /api/search/pending-accounts`,
  `GET /api/search/pending?account=` → worker reads the account's driver; if
  `driver.search` is set it sends `{ type, query }` to the tab, else reports the
  source cannot search → page runs its own search, returns rows → worker POSTs a
  normal batch (`view: "search"` claims no inbox membership,
  `S/webserver/_sync.py:189-191`) → `POST /api/search/report {account, query,
  found, done}` clears the park. No source name on the path. *Done when:* a
  phrase search on Gmail or Slack reaches the service and its older hits ingest
  as ordinary messages; an account whose driver has no `search` reports "not
  available" with no per-source branch in the server or the worker; the endpoint
  names no source; the worker routing and the server park/report are tested with
  a fake store and tab. **M**
- **S19-ext — page-side search.** *Lane D, with lane B on the Slack half.*
  *Files:* `E/content.js` (a `BENTO_SEARCH` handler mapping the query to
  `gm("list", {query})` with the phrase and the window's far-edge
  `after:`/`before:`, replying `{ rows }`); for Slack, `E/slack-content.js`
  (lane D: dispatch `BENTO_SEARCH`) calling an exact-phrase entry lane B adds to
  `E/slack-api.js` over the existing `pageSearch` (its own PR, since `pageSearch`
  today ingests inline for the backfill and must be factored to return rows
  first); and — only if a web search path is found — `E/messages-content.js`,
  `E/messenger-content.js`, `E/linkedin-content.js` flip their driver's `search`
  on when built; `tests/js/*-page.test.js`. Boundary with S19 is the
  `BENTO_SEARCH` contract (`{ query } → { rows: [IngestMessage-shaped] }`).
  *Done when:* a Gmail `BENTO_SEARCH` returns the service's hits for the phrase;
  the chat sources either search or keep `search: null`. **M**

**Parallelism.** S1 ∥ S2. S3 after S1; S3b after S3. S4a → S4b → S5; S6 after
S4b. S7 after S1+S2; S8 ∥ S9a after S7; S9b after S4a, S5 and S7. S10 and S11
after S1; S12 after S10+S11; S13 after S1; S13-test after S13; S14 after S7.
S19-wkr after S7; S19-content after S19-wkr and S4b-ext; S20 after S2 and
S4b-ext; S21 after S4b-ext. Launch after S14, S19-content, S20 and S21. S15
after S11; S16 any time; S17a/b after S2 and S5; S18 last.

### 8.1 Parallel schedule — four lanes

Four seats build this at once. Each lane is an ordered list; a step starts when
the lane's previous step is merged **and** every named cross-lane dependency is
merged. Three steps are split into a server half and an extension half so that
no two lanes edit the same file at the same time: S4b → S4b-ext / S4b-ui;
S7 → S7-srv / S7-ext; S9b → S9b-srv / S9b-ext. Wave 1 is the first step of each
lane and has no dependencies.

| Lane | Owns | Order (waits on) |
|---|---|---|
| **A — contract, sends, actions** (server) | `S/sources/*`, `S/store/drafts.py`, `S/store/actions.py`, `S/store/labels.py`, `S/webserver/_threads.py`; first editor of `W/app.js`, `W/app-compose.js` | **S1** → S3 → S3b → S11 → S12 (waits S10 in C) → *launch* → S15 → S18 (waits every other lane done) |
| **B — worker and tabs** (extension) | `E/background.js`, `E/drivers.js`, `E/tabpick.js`, `E/slack-api.js`, `S/webserver/_search.py`; `tests/js/background.test.js`, `drivers.test.js`, `tabpick.test.js` | **S2** → S7-ext (waits S7-srv in C) → S5 (waits S4a in C, S4b-ext in D) → S6 (waits S5; S4a and S7-srv in C for the `_migrate` order) → S9b-ext (waits S9b-srv in C) → S19-wkr (B9 search plumbing; self-contained in-memory park, runs any time after S2) → *launch* → S17a → S17b |
| **C — accounts, health, Settings** (server + web) | `S/store/_schema.py`, `S/store/base.py`, `S/store/accounts.py`, `S/store/health.py`, `S/webserver/_sources.py`, `_settings.py`, `_helpers.py`, `S/store/_constants.py`; `W/app-settings*.js`, `W/app-shell.js`; second editor of `W/app.js`, `W/app-compose.js` | **S4a** → S4b-ui → S7-srv (waits S1 in A) → S9b-srv → S9a → S10 (waits S1 and S3b in A) → *launch* |
| **D — drivers and QA** (content scripts + docs) | `E/content.js`, `E/slack-content.js`, `E/messages-content.js`, `E/messenger-content.js`, `E/linkedin-content.js`, `E/linkedin-actions.js`, `E/common.js`; `tests/js/*-page.test.js`; `docs/manual-qa/*` | **S13** (rebuild the five files to `B1`–`B10` + `E1`–`E9`, add `FRAMEWORK.md`; no code) → S4b-ext (waits S2 in B, S4a in C) → S21 (Gmail reactions; waits S4b-ext) → S20 (forward and quote-reply; waits S2 in B, S4b-ext) → S8 → S14 (waits S1 in A; Slack then LinkedIn) → S19-content (waits S19-wkr in B, S4b-ext) → S13-test (waits S13) → *launch* → S16 |

**Wave 1 (start now, no waits):** A S1, B S2, C S4a, D S13.
**Wave 2 (as soon as wave 1 merges):** A S3; B S7-ext once S7-srv is up, else
start the `tendTabs` post against the §3.4 shape and merge after; C S4b-ui then
S7-srv; D S4b-ext.

**Every cross-lane dependency, in one place**

- S3b (A) → S10 (C): S3b edits `W/app.js:41-43` and `W/app-compose.js:44-51,
  128-129`; S10 rewrites the same functions. S10 starts after S3b merges.
- S4a (C) → S4b-ext (D): `learn_account_url` must exist before `_ingest` calls
  it. S4a (C) → S5 (B): `/api/accounts` must carry `url`.
- S2 (B) → S4b-ext (D): the `BENTO_BATCH` forward block (`E/background.js:2164-2182`)
  is the one block in B's file that D edits; D touches nothing else there.
- S4b-ext (D) → S5 (B): `url_key` on `BENTO_WHOAMI` / `BENTO_SLACK_LOOK` is what
  S5 matches on. S4b-ext (D) → S8 (D): same content-script regions
  (`E/content.js:87-92`, `E/slack-content.js:993-998`), sequential within D.
- S1 (A) → S7-srv (C): `health_cadence_s` comes from the descriptor. S7-srv (C)
  → S7-ext (B): the `POST /api/sources/health` shape. S7-srv (C) → S9a (C),
  S9b-srv (C).
- S4a, S7-srv (C) → S6 (B): the three `_migrate` additions (`url`,
  `source_health`, the Slack fold) are guarded blocks in `S/store/base.py` and
  must land in that order; B's S6 is the only B step that edits a server file.
- S9b-srv (C) → S9b-ext (B): the `control` one-shot on `/api/sync/wait` and the
  409 policy. S5 (B) → S9b-ext (B): opening needs the URL-keyed tab map.
- S1 (A) → S14 (D): S14 flips `open_attachments` to `native` in
  `S/sources/slack.py` and `linkedin.py` (one line each; D's only edit in A's
  files, after A's S3b has merged so the files are quiet).
- S13 (D) → S13-test (D): the conformance test reads the rebuilt platform files,
  so it waits only on the docs, not on any code step.
- S2 (B) → S20 (D): forward reuses the `BENTO_BATCH` forward block in B's
  `E/background.js`; S4b-ext (D) → S20, S21 (D): both follow D's own content-script
  refactor. S19-wkr (B) → S19-content (D): the content query answers the worker's
  search request, so B's half merges first.
- S10 (C) → S12 (A): the UI must read `label` from the declaration before A
  flips Messenger/LinkedIn to `bento`, or the grey-out and the server disagree
  for a release.
- Post-launch: S11 (A) → S15 (A); S5, S9b-ext (B) → S17a/b (B); S16 (D) waits on
  nothing; S18 (A) waits on S15, S16, S17b.
- S2 (B) → S19 (B): the `search` field lives in the driver table. S19 (B) →
  S19-ext (D): the `BENTO_SEARCH` request/response contract is the boundary;
  lane B makes no `E/content.js` edit and lane D makes no `E/background.js` or
  `S/webserver/` edit. S19's server endpoint names no source, so it does not
  touch `S/sources/*` (lane A) or the store schema (lane C).

**Files two lanes must both touch (and the rule for each)**

- `E/background.js` — B owns it. D edits only `:2164-2182` (S4b-ext), with S2
  merged first.
- `S/store/base.py` `_migrate` — C owns it (S4a, S7-srv, S9b-srv columns). B's
  S6 appends one guarded block after C's three are merged.
- `S/webserver/_sync.py` `_ingest` — C stamps `last_read_at`/`last_stored_at`
  (S7-srv, `:167-250`, `:338`); D adds the `learn_account_url` call (S4b-ext,
  `:202-203`). Whichever merges second rebases; both are two-line insertions.
- `S/webserver/_dispatch.py` — A (S1), C (S7-srv, S9b-srv), B (S19 search
  routes) each add route lines; rebase, no coordination. `S/webserver/__init__.py`
  likewise gains one mixin per new server file (B's `SearchMixin` for S19).
- `E/content.js` — D owns it; B's S19 defines the `BENTO_SEARCH` contract but
  leaves the handler to D's S19-ext.
- `S/sources/*.py` — A owns. C reads `mirror_setting` (S9a) and D flips two
  cells (S14); both after A's S3b.
- `W/app.js`, `W/app-compose.js` — A first (S3b), then C (S10). Never
  concurrently.
- `E/common.js` — D owns (S4b-ext `:419-433`, S16 `:183-219`); B's S9b-ext adds
  the `BENTO_CONTROL` relay at `:585-603` only.
- `S/store/_constants.py` — C (S9a, `messenger_mirror` default). A's S11/S15
  must not move the mirror constants out of it until S9a has merged.

## 9. Definition of done

Every spec acceptance criterion has a passing test (§6), `pytest` and `node --test`
are green at every step, the docs changed with the behaviour, each PR carries a
changelog fragment, and a Settings page on a phone shows all five sources'
health with the controls the policy allows. The release that closes the last step
is a minor bump under SemVer 2.0.0 and triggers a full manual QA run scored by
tier.
