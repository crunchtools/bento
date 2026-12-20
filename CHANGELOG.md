# Changelog

All notable changes to Bento are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html) read from the
user's side (constitution R1).

## [Unreleased]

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
