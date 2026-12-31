# Spec: Source plugins — one contract for every Bento source

- **Spec ID:** `003-source-plugins`
- **Status:** Draft
- **Owner:** Scott McCarty (product); Crunchtools (build)
- **Related:** issue [#10](https://github.com/crunchtools/bento/issues/10) (the
  framework, its 2026-12-29/30/31 comments, and the Basic/Enhanced tiers);
  issue [#46](https://github.com/crunchtools/bento/issues/46) (the "never open,
  reload or focus a tab" rule, now narrowed to Google Messages by §4.1); `specs/001-unified-inbox/spec.md`;
  `specs/002-google-messages/spec.md` (the source that was "shaped to #10 but did
  not build it"); `docs/manual-qa/` (the 124 QA cases the tiers score);
  [Crunchtools constitution](https://github.com/crunchtools/constitution/blob/main/constitution.md).

> This is the **what and why**. It names behaviour, not files or classes; the
> evidence from the code and the per-driver mapping live in `plan.md`. Decisions
> Scott has already made are marked **[settled]**. What is still his to decide is
> in **§7 Open questions** and nowhere else (none remain as of 2026-12-31; §7
> records the answers).

---

## 1. Summary

Bento reads five services through the browser tabs the user already has open:
Gmail, Slack, Google Messages, Facebook Messenger and LinkedIn. Each was added as
its own hard-wired driver, so today the core knows every source by name: which
actions each can take, how its tab is kept awake, how a send is checked, what its
account is called. Two of them — Google Messages and a second Gmail account — go
quiet for hours when Chrome puts their tab to sleep, and nobody is told.

This spec turns every source into a **plugin with one contract**: how it ingests,
who it is, what it can do, and what its defaults are. The first thing built on the
contract is **source health** — each plugin says whether its tab is present, awake,
signed in and when it last synced; Bento wakes a sleeping tab where that source's
rules allow; Settings shows it all and offers the controls, usable from a phone.
Next comes **Settings**: each account names its driver and the exact URL it syncs
from, and a tab is matched to an account by that URL. Then the **capability
tiers**: every action a plugin declares is `native`, `bento` or `n/a`, the UI shows
only what a source can do, and QA scores each platform's Basic and Enhanced
coverage from the same declaration. Gmail and Slack end up as plugins like the
other three, and a sixth source arrives without a change to the core.

## 2. Users and goals

- **Primary user — the inbox owner.** Scott, who runs Bento on a desktop he is
  often away from, reads it from his phone, and needs to know *from the phone* that
  a source has gone quiet and to bring it back without walking to the desk.
  Bento ships open source, so everything here is written for any owner with these
  five services, not only Scott. [settled]
- **Secondary user — the driver author.** Whoever adds Matrix, Google Meet
  transcripts or the sixth source. They should write one plugin and touch nothing
  else. [settled, #10]
- **Secondary user — the QA runner.** A person or agent running `docs/manual-qa/`,
  who needs each case to name the action and tier it proves so a platform's score
  is a number, not an impression. [settled]
- **Secondary user — the agent.** Claude and Bento's own workers, which read
  through Bento's MCP and never send (constitution A1–A4). Unchanged here.

**Goals**

- One contract — ingest, identity, capabilities, defaults — that all five sources
  implement, with Gmail and Slack decoupled from the core. [settled]
- Source health visible in Settings and recoverable from the phone; sleeping tabs
  stop being a silent failure. [settled, first to build]
- Accounts that name their driver and URL, matched to tabs by URL. [settled]
- Capability tiers declared per action, driving both the UI and the QA score;
  launch bar 100 % Basic on all five platforms. [settled]
- A new source added with zero edits to the core, proven by a test-only sixth
  driver.

**Non-goals**

- No new platform in this spec. Matrix, Meet and the rest arrive as drivers after
  the contract exists.
- No change to the "model never sends" rule or to any send path's human-press
  requirement; this spec moves the guards, it does not loosen them.
- No automatic reload of a Google Messages tab and never a second one, under any
  recovery policy. [settled, hard rule]
- No unbounded tab opening: an open is capped and backed off, and a source that
  keeps losing its tab is reported, not hammered. [settled]
- Enhanced coverage is not a launch requirement; it is measured, not promised.

## 3. Scope

### Day 0 — this spec, in build order

Scott's framing (2026-12-31): Bento must work *enough* to be useful and
trustworthy. So the order is **trust first, then breadth**: never a wrong send;
never a lost or duplicated message; always show when a source is stale or asleep,
so the inbox never looks complete when it isn't; then fill the Basic gaps.
Anything that serves none of those comes last.

1. **Source health** (§4.1): per-source tab state, sign-in, last sync; wake,
   re-attach and open under each source's rules; a health panel and remote
   controls in Settings. (Always show stale.)
2. **Settings and accounts** (§4.2): driver and URL per account, driver-supported
   URL pattern shown, tab matched to account by URL, existing accounts migrated.
   (Never a wrong send, never a misfiled message.)
3. **Capability tiers** (§4.3): the per-action declaration, the UI driven by it,
   the server refusing what a source declares `n/a`, QA cases tagged and scored.
   (Fill the Basic gaps, measured.)
4. **The contract and the port** (§4.4): Gmail and Slack moved behind the same
   contract as the three chat sources; the core forgets source names. (Breadth.)

### Later (named, not built here)

- The sixth source and beyond (Matrix/Element, Google Meet transcripts).
- Two accounts on one chat driver (two LinkedIn logins); the URL field is the
  hook, the work is deferred.
- Enhanced actions that are `missing` today (edit/unsend, send attachments on any
  source) — measured by the score, built case by case afterwards.
- The decoupling port itself (§4.4) lands after launch; the launch cut is health,
  Settings, the send guards, the recipient picker, the capability declarations
  and the Basic gaps. The plan marks the cut.

## 4. Behaviour

### 4.1 Source health

**What a source reports.** For every account, continuously and without the user
asking:

- **Tab**: *present* (a tab on the account's URL exists), *awake* (Chrome has not
  discarded or frozen it), *answering* (the source's page script replies to a
  harmless question), or the failure it is in: closed, asleep, frozen, scripts
  absent (left over from an extension update), scripts silent, duplicate tabs,
  or Chrome refusing the extension entry to the tab.
- **Signed in**: yes, no, or unknown, as the page itself shows it (a login or
  pairing screen means no).
- **Last read**: when the source last finished a read, even one that found nothing
  new; and **last stored**: when Bento last stored something from it.
- **Work waiting**: how many actions and sends are queued, held or failed for the
  account, and the last error in plain words.

Every field is a state word, a count or a time. No message text, name, number,
conversation id or URL path below the account's own ever appears in a health
report or a log (constitution P1, P2).

**What Bento does about it.** Each plugin declares a recovery policy, and the
framework applies it on its regular check and the moment a page loads:

- Keep exactly one tab per account awake (the one Bento uses), and report when it
  cannot.
- A tab Chrome has emptied (discarded) is **woken** — loaded again where it sits,
  never brought forward — up to the plugin's declared number of tries. A tab that
  is present but whose scripts are gone is **re-attached** without a reload. A
  frozen tab that no longer answers is reloaded only where the plugin says a
  reload loses nothing.
- **Google Messages**: re-attach only. Its tab is never reloaded and a second one
  is never opened, because either can unpair the phone. If it is asleep or
  closed, Bento says so and waits for a person. [settled, hard rule]
- **A missing tab is opened by Bento itself, but never over and over.** Issue
  #46's "never open" was a temporary fix for Gmail tab churn and is superseded
  for every source but Google Messages. The rules: [settled, Scott 2026-12-31]
  - Bento opens the account's **exact stored URL**, so the tab lands on the right
    account, in the background, never in front of the user.
  - It opens **only when no tab for that URL exists**. A second Gmail account's
    tab is not a second tab for the first. Never a second Google Messages tab,
    and never a reload of one.
  - **Attempts are capped with backoff**: one attempt when the tab is first found
    missing, then exponentially longer waits before each further attempt, then
    Bento stops. Settings then shows "gave up, click to open", and the click is
    the human restart.
  - **Every open is logged** (which source, which attempt, the outcome — never
    the page's content), and shown in the source's health.
  - An account whose URL is not yet known (§4.2 migration) is not opened; health
    says it is still learning its URL.

**What the user sees.** Settings gains a health panel, one card per account, that
reads correctly on a phone:

- The tab state, sign-in state, last read and last stored, newest item time, work
  waiting, and the last error — in plain words, never a code.
- Controls: **Read now**, **Wake** (where the policy allows), **Re-attach scripts**,
  **Open a tab** (every source but Google Messages; also the restart after "gave
  up"), **Close duplicates**, and the existing **Reload extension**. Each one works remotely, because the person pressing it
  is usually not at the desktop running Chrome; a control the policy forbids is
  shown greyed with the reason.
- A source that has gone quiet past its declared cadence is marked so in the panel
  and in the inbox's status line. (The phone notification named in #10 is a
  follow-on; the state it would send exists after this spec.)

After an extension reload or update, every source's scripts are confirmed live,
including the one the framework deliberately does not reload; any that did not
come back is shown in the panel.

### 4.2 Settings and accounts

- **Every account names its driver.** The driver is one of the registered
  plugins. A newly detected account gets the driver that detected it; the user
  may change it only while the account holds nothing (pending, or empty), and the
  detail view explains why otherwise. [settled]
- **Every account stores the exact URL it syncs from.** For Gmail that is the
  mailbox path (its `/mail/u/N/` form), so a work and a personal account on the
  same mail host are two accounts with two URLs under one driver. For a chat
  source it is the service's messaging page. The user may edit the URL; it must
  match the driver's declared pattern or the edit is refused with the pattern
  shown. [settled]
- **Settings shows each driver's supported URL pattern**, so the user can see
  which page an account reads from and what a URL for a new account must look
  like. [settled]
- **A tab is matched to an account by URL, never by guessing.** The framework
  finds the tab whose URL falls under the account's URL. If the page at that URL
  turns out to be signed in as a different account than the one stored, Bento
  does not sync that tab for that account; it marks the account's health "signed
  in as another account at this URL" and waits for the user. [settled on the
  rule; the check is the safety net]
- **A Slack account is a workspace.** [settled, Scott 2026-12-31] Its URL is the
  workspace's client page, which is what a Slack tab's address carries. An
  account keyed on an Enterprise Grid organisation instead is folded into its
  workspace account once, at upgrade, with everything Bento holds for it.
- **Migration of existing accounts.** Accounts that have exactly one possible URL
  (Google Messages, Messenger, LinkedIn) receive it at upgrade. Gmail and Slack
  accounts learn theirs from the first open tab that identifies as that account
  after the upgrade, and the detail view shows "learning from the open tab" until
  then; nothing stops syncing in the meantime. No account is deleted, renamed or
  disabled by the migration. [settled: migrate, don't re-detect]

### 4.3 Capability tiers

- **Every plugin declares, for every action in the catalogue, one of `native`,
  `bento` or `n/a`.** [settled]
  - **Basic**: read, mark read, mark unread, archive, unarchive, label (native or
    Bento-local), new message, reply, emoji reaction, open attachments.
  - **Enhanced**: report spam at source, delete at source, mute at source, snooze
    at source, edit/unsend, send attachments.
  - Bento's own snooze, mute and spam filtering run on top of Basic and need
    nothing from a plugin.
- **The UI shows what the declaration says.** A control for an `n/a` action is
  greyed with the plugin's one-line reason; a `bento` action works and says it is
  Bento-local; a `native` action goes to the platform. No screen decides this by
  source name any more.
- **The server refuses what the declaration refuses.** An `n/a` action on a
  source is refused before anything changes, exactly as the UI shows it.
- **Labels on sources without labels are Bento-local**, closing today's Basic gap
  on Messenger and LinkedIn where the control is greyed out.
- **New message on Slack and Google Messages is Basic and gets a recipient
  picker.** [settled, Scott 2026-12-31] Today both refuse a new message because a
  typed name is not an identity there. The picker offers only the conversations
  Bento already knows for that account; Send stays disabled until the choice has
  resolved to **exactly one** existing conversation, so the message goes where a
  reply would and a wrong send stays impossible. A recipient Bento has never seen
  is not offered; the user starts that conversation in the service once, and it
  appears.
- **Attachments on Slack and LinkedIn are built, not excluded.** [settled, Scott
  2026-12-31] Both land after the trust steps and inside the launch cut.
- **QA cases carry an action and a tier.** Every case in `docs/manual-qa/` names
  the catalogue action it proves. A platform's **Basic %** and **Enhanced %** are
  passing cases over applicable cases for that tier, where a case is applicable
  when the plugin declares its action `native` or `bento`. The launch bar is
  **100 % Basic on all five platforms**; Enhanced may be low. [settled]
- A driver declaration that names an action `native` or `bento` with no QA case to
  prove it is a gap the build check reports.

### 4.4 The contract and the port

- A plugin provides four things, modelled on Acquacotta: **ingest** (how rows
  arrive and map to Bento's conversation/message model), **identity** (account
  id, display name, colour, and the fail-closed provider class for summaries),
  **capabilities** (§4.3, plus the tab recovery policy and the health cadence)
  and **defaults** (default reading tab, sync window). [settled, #10]
- Framework rules the contract enforces, from the four-driver lessons in #10:
  ids come from the platform, never from a hash of text or time; time precedence
  is exact label, absolute date, separator, relative age, and scrape time is
  never a message time; diagnostics carry counts and lengths only; an action is
  done only on the platform's own confirmation; a send with no confirmation is
  `maybe_sent` and never resent by Bento; a send never goes to an ambiguous
  recipient (the Slack and LinkedIn guards stay, and every plugin's send names the
  conversation it checks the open page against).
- **Gmail and Slack run as plugins**, not as the core's special cases: the code
  that keeps their tabs, routes their actions and sends, de-duplicates their rows
  and names their accounts reads the declaration like the other three.
- **Done when** a sixth, test-only source is added with a plugin declaration and
  a page script and nothing else changes — and the full test suites pass.

### 4.5 Empty states and failure

- **No tab for an account**: the health card says *closed*; nothing is synced;
  Bento opens the account's URL under the capped, backed-off policy of §4.1,
  except for Google Messages, which waits for a person.
- **Signed out**: the card says so; reads stop; actions and sends for the account
  are held, not failed, until the user signs in.
- **Bento down**: the extension keeps its health locally and reports it when
  Bento returns; nothing is lost but the timeline.
- **A driver that fails its own contract test** (an id minted from text, a
  diagnostic carrying a string) fails CI, not production.

## 5. Acceptance criteria

**Health**

- [ ] For each of the five sources, Settings shows tab state, sign-in, last read,
      last stored and work waiting, and updates within one check interval of a
      tab being closed, discarded, frozen or signed out.
- [ ] A discarded Gmail, Slack, Messenger or LinkedIn tab is woken within one
      check interval, up to the plugin's declared tries, without being brought
      forward.
- [ ] A Google Messages tab is never reloaded and never duplicated by any Bento
      code path, including after an extension update; a sleeping one is reported
      and re-attached only.
- [ ] A closed Gmail, Slack, Messenger or LinkedIn account tab is opened once at
      its stored URL in the background; if it is closed again, each next open
      waits at least twice as long as the last; after the cap Bento stops, health
      shows "gave up, click to open", and the click opens it. Each open is
      logged. No open happens for an account whose URL is unknown, and no open
      ever creates a second tab for a URL that already has one.
- [ ] Every health control in Settings works when pressed from a phone with
      Chrome running on another machine, or is greyed with the policy's reason.
- [ ] No health report, diagnostic or log line contains message text, a person's
      name, a number, a conversation id, or a URL path below the account's own.

**Settings and accounts**

- [ ] Every account shows its driver and URL; the URL is editable and refused
      when it does not match the driver's pattern, which is shown.
- [ ] A work and a personal Gmail account on one host are two accounts with two
      URLs under one driver, and each syncs only from its own tab.
- [ ] A tab at an account's URL that is signed in as a different account is not
      synced for that account and is flagged in health.
- [ ] After upgrade, every pre-existing account still syncs; single-URL accounts
      show their URL at once, Gmail and Slack accounts within one check interval
      of their tab being open.

**Capabilities**

- [ ] Every action control in the UI reflects the plugin's declaration for the
      thread's source, with the plugin's reason on a greyed control, and no screen
      tests a source name to decide it.
- [ ] The server refuses every `n/a` action for every source and applies every
      `bento` action locally.
- [ ] Bento-local labels work on Messenger and LinkedIn conversations.
- [ ] Every QA case names an action; the README states the Basic/Enhanced
      formula; a check fails when a declared `native`/`bento` action has no case.
- [ ] All five drivers declare every Basic action `native` or `bento` at launch,
      the two `n/a` cells being Gmail emoji reactions and LinkedIn new message.
- [ ] On Slack and Google Messages a new message can be sent only after the
      picker has resolved exactly one known conversation; with none or several
      matching, Send is disabled and the reason is shown.
- [ ] A Slack or LinkedIn message with a file shows that file in Bento, fetched
      through the open tab, and no file byte or name appears in a log.

**Contract and port**

- [ ] A test-only sixth source is added with a declaration and a page script
      only; no file in the core changes; both suites pass.
- [ ] Every send path still requires the human-armed token and refuses an
      ambiguous recipient, with tests covering each source's guard.

## 6. Constraints from the constitution

- **A1 / A2 / A4, K8** — the model never sends; the contract moves the send
  guards and the human-press requirement, and loosens neither (§4.4).
- **A3** — the extension remains the audited path to each service; a plugin uses
  the browser's own session in the open tab and hands Bento data, never a
  credential (§4.1, §4.4).
- **P1 / P2 / P3 / P5** — health, diagnostics and the account URL carry state
  words, counts, times and the account's own URL only; examples use fictional
  people (§4.1, §5).
- **K3 / K6** — one `bento` CLI and one container image; the extension gains no
  second build.
- **K11** — the extension and the MCP server that hands it out are unchanged in
  shape; the server now also serves the plugin declarations.
- **C7** — every behaviour above is tested with faked tabs, pages and store; no
  live service call in CI.
- **D1 / D2 / D3** — docs change with the behaviour; this spec cites, never
  restates.
- **R1 / R2** — SemVer 2.0.0; a `changelog.d/` fragment per PR.

## 7. Open questions

None. The four questions this spec carried were answered by Scott on
2026-12-31 and folded into the behaviour above; recorded here so the plan can
cite them:

- *May Bento open a missing tab?* Yes, capped and backed off, never for Google
  Messages (§4.1). Issue #46's blanket rule was a temporary fix for Gmail churn.
- *New message on Slack and Google Messages?* Build a recipient picker that
  resolves to exactly one known conversation before Send is enabled; the action
  stays Basic (§4.3).
- *Slack account identity?* The workspace, folded once at upgrade from any
  organisation-keyed account (§4.2).
- *Attachments on Slack and LinkedIn?* Build them, after the trust steps,
  inside the launch cut (§4.3).

## 8. Out of scope / explicitly deferred

- **Phone notifications when a source goes quiet** — the health state this spec
  creates is the input; the notification channel is a follow-on.
- **A sixth real source** — after the contract; Matrix/Element first per #10.
- **Two accounts on one chat driver** — needs the chat sources to stop using a
  fixed account name; the URL column is the hook.
- **Enhanced actions that are `missing` on every source** (edit/unsend, send
  attachments) — scored, not built.
- **Starting a conversation with someone Bento has never seen** on Slack or
  Google Messages — the picker offers known conversations only; a brand-new
  recipient is started once in the service.
