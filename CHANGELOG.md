# Changelog

All notable changes to Bento are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html) read from the
user's side (constitution R1).

## [Unreleased]

### Changed

- The design now records which actions stay in Bento and which also reach the platform: snooze is Bento's own except in Gmail, while archive and read state go to every platform that has them.

## [0.3.0] - 2026-12-28

### Added

- Spec Kit, and the first spec: a unified inbox for Gmail and Slack. Bento grows from a headless Gmail triage-and-drafter into one mobile-friendly inbox that lists mail and Slack side by side, opens each item to a summary first (one click flips to the original and back), keeps a pre-filled reply that is never sent without a human press, and archives or deletes — saving on archive only the memories that matter. Underneath, a local store keeps each message's raw source and its summary and serves them over MCP, so agents read Bento instead of Gmail and Slack directly and spend fewer tokens. The spec covers day 0 (the agent-native foundation, browser-extension collectors, PatternFly UI, one container, operator/tenant profiles, easy install) and day 1 (the inbox a person uses), lists the open questions for Scott rather than guessing, and is accompanied by the Spec Kit scaffolding — a workflow constitution that defers to the Crunchtools constitution, spec/plan/tasks templates, and the Claude commands to drive them. Specification only; no implementation.
- Bento's web UI can be served over HTTPS under a WireGuard-only name, with a Let's Encrypt certificate that renews itself and is pulled onto the Bento host daily, so Chrome can install Bento as an app. The certificate's private key is kept in OpenBao and handed to Bento in memory, never as a file on disk.
- A Playwright browser test harness that drives the web UI through the seven everyday
  flows (open a thread, page and go back, move-to on Gmail and Slack, label apply and
  cancel, Summary/Original toggle, bulk archive, phone-width detail) against a seeded
  bento-test server, run from `sdlc test`. Chromium is sourced from npm so it runs on
  the egress-restricted fleet seats where Playwright's browser download is blocked.
- The web app now keeps recent conversations and inbox lists in the browser, so a cached conversation opens instantly and the view refreshes quietly as mail changes on the server. Settings gains a "Clear local cache" control with a size readout.
- A Chrome extension that pushes your open Gmail and Slack conversations into your local Bento inbox, so the collectors run in the browser you are already signed in to.
- The web UI's server now lives on the main line: the HTTP API the browser app and extension talk to, the local store behind it, and the read-only MCP server that lets agents read Bento instead of Gmail and Slack directly, all with their test suites. This is the engine for the unified inbox; earlier work had landed only the UI's static files and build config.
- The server now offers GET /api/sync, the change feed the browser's offline cache reads: given the cursor it last saw, it returns only the inbox threads that changed since, each thread's full detail, and the ids of threads that left the inbox (archived, trashed or marked spam) so the cache can drop them. A cold cache sends no cursor and gets the whole inbox with a fresh one. This lets the phone paint mail instantly and stay correct without re-downloading everything on every wake. It shares the /api/sync path with the existing POST refresh trigger.

### Fixed

- CI now runs the sdlc 0.35.2 bootstrap image, which carries the fix for a lagging Hummingbird base image; the release build could not pass on the older pin.
- The release build's container start-up check now runs Bento with --help, so it passes instead of reporting a missing command.
- Closed eighteen defects that had been live in the inbox since the server moved onto the main line. In the browser app: the message overflow menu no longer leaks a document listener on every conversation opened (a slow memory creep over a long session); a Send or an AI draft can no longer go out against text whose save had failed; opening a second conversation before the first finished loading can no longer paint the wrong one; a held action (archive and the like) is no longer silently dropped when the browser refuses to queue the closing beacon; a unified cross-account folder or label view no longer snaps back to All inboxes on every refresh; a blocked sender can no longer track opens through remote web fonts, which are now gated on the same "Show images" consent as images; and the first-run sidebar expand no longer rescans every label for each label. On the server: source labels no longer leak between accounts that share a source label id; the diagnostics endpoint no longer logs the verbatim values a client sends, only their shape; the thread list no longer issues per-thread label and snooze queries; and a non-integer BENTO_PORT now fails with a clear error instead of an unhandled crash. The MCP get_thread tool now treats raw strictly, returning the original source only on a real boolean true. Added the missing tests for the send-token, provider-routing, model-listing, emoji, store-label and sync paths.

## [0.2.1] - 2026-12-20

### Added

- Deployment manifests for running the Phase-1 pre-drafter against a live inbox in
  dry-run: a rootless Podman Quadlet and a 15-minute systemd timer (`deploy/`), a config
  overlay example, and a deploy guide covering the dedicated gateway profile (least
  Gmail scope, no send, no delete) and how to prove one dry-run cycle writes nothing.

### Fixed

- CI now runs the sdlc 0.35.2 bootstrap image, which carries the fix for a lagging Hummingbird base image; the release build could not pass on the older pin.

## [0.2.0] - 2026-12-20

### Added

- Deterministic rule engine (`rules.py`): ordered, header-only, YAML-driven
  classification with first-match-wins and an explicit `send-to-judgment` defer.
- Recipient-position gate (`gate.py`): `@Action` requires a direct `To:`; CC and
  list mail are capped at `@Read` in code before any model sees them.
- Model consensus (`consensus.py`): decorrelated votes tallied by code, with
  split-vote escalation to a stronger model and a conservative tie-break.
- Thread discipline (`threads.py`): one label per conversation, the precedence
  ladder, reconcile, header-proven correction, and archived-label cleanup.
- Applier (`applier.py`): the single writer; validates every verdict against the
  closed label set and the gate (constitution A1/A2).
- Pipeline (`pipeline.py`) and run summary (`metrics.py`) wiring the layers into
  one idempotent pass, fully unit-tested against in-memory fakes (C7).
- CLI entry point (`cli.py`) with `run` and `measure` subcommands.
- Design document for Bento v2: a self-hosted AI email assistant a Red Hatter can run with podman. Covers an Inbox Zero teardown (ideas only), the review-queue-on-Gmail architecture, pluggable Gmail/model/MCP backends, the one-file friend install, open access risks, a phased build plan, and first-class Gmail label search.
- Phase 1 pre-drafter (`bento draft`): for each inbox thread that is genuinely awaiting the owner's reply, a headless Claude agent on the owner's own Vertex project (or the Anthropic API) summarises the thread and drafts a reply in the owner's voice, and the draft is placed in the right Gmail thread as a real Gmail draft. Which threads need a reply is decided deterministically by the existing rules and the recipient gate, not the model; the model only writes, holds no mailbox credential, and nothing is ever sent. Gmail is reached through an MCP gateway. Runs once or on a timer, and is idempotent (drafted threads carry a `Bento/Drafted` label and are skipped on re-runs). It is dry-run by default — it logs the drafts it would write and touches nothing — so a real inbox can be proven before the first write; `--write` turns on real draft writing.

### Changed

- The release now moves every copy of the version number together: the container image's version label and the package version are tracked alongside pyproject, so a release can no longer leave one of them behind at the old number.

### Notes

- The gateway-backed `MailReader`/`LabelWriter` and the model voters
  (`bento.gateway`), the container/CI/release scaffolding, and the fleet schedule
  with its Nagios check are not yet in this changeset.
