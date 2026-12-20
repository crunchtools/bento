# Changelog

All notable changes to Bento are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html) read from the
user's side (constitution R1).

## [Unreleased]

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

### Notes
- The gateway-backed `MailReader`/`LabelWriter` and the model voters
  (`bento.gateway`), the container/CI/release scaffolding, and the fleet schedule
  with its Nagios check are not yet in this changeset.
