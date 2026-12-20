# SPDX-License-Identifier: AGPL-3.0-or-later
"""Command-line entry point (constitution K3).

``bento draft`` is the Phase-1 headless pre-drafter: for each inbox thread that
needs a reply it writes a Gmail draft, in the owner's voice, and labels the thread
so re-runs are idempotent. It is **dry-run by default** -- it logs the drafts it
would write and touches nothing -- so the required proof against a real inbox comes
before any write; ``--write`` turns on real draft writing.

``bento run``/``bento measure`` are the deterministic label-triage commands; they
need the gateway-backed classifier voters wired in ``bento.gateway`` and report what
they need until that module lands.

Diagnostics go to stderr; the single machine-readable summary line goes to stdout
(K3), so the fleet scheduler and the Nagios check can key on it.
"""

from __future__ import annotations

import argparse
import dataclasses
import importlib.util
import logging
import sys
import time
from typing import Any

from .agent import Drafter, build_drafter
from .config import Config, ConfigError
from .mail import MailError, McpClient, McpMail
from .predraft import DraftOptions
from .predraft import run as predraft_run
from .rules import RuleEngine, load_rules_file

log = logging.getLogger("bento")

# How often the --loop scheduler runs a pass, and how many messages `measure` scores.
DEFAULT_INTERVAL_SECONDS = 900
DEFAULT_SAMPLE_SIZE = 300


def _positive_int(value: str) -> int:
    """An argparse type that accepts only a positive integer (a zero or negative
    --interval would make the loop's sleep raise)."""
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return number


def _add_draft_parser(sub: Any) -> None:
    p = sub.add_parser("draft", help="pre-draft replies into Gmail drafts (dry-run by default)")
    p.add_argument("--config", help="path to bento.toml (default: $BENTO_CONFIG or ./bento.toml)")
    p.add_argument(
        "--write",
        action="store_true",
        help="actually write drafts; without this the pass is a dry run that only logs",
    )
    p.add_argument("--query", help="override the Gmail search that selects mail to consider")
    p.add_argument("--limit", type=int, help="override the max threads drafted per pass")
    p.add_argument("--loop", action="store_true", help="run on a timer instead of once")
    p.add_argument(
        "--interval",
        type=_positive_int,
        default=DEFAULT_INTERVAL_SECONDS,
        help="seconds between passes with --loop (must be positive)",
    )
    p.add_argument("-v", "--verbose", action="store_true", help="debug logging to stderr")


@dataclasses.dataclass(frozen=True)
class _Runtime:
    config: Config
    url: str
    credential: str
    rules: RuleEngine | None
    drafter: Drafter


def _prepare(args: argparse.Namespace) -> _Runtime:
    """Build everything a pass needs, or raise ConfigError/OSError/ValueError."""
    config = Config.load(args.config)
    if args.query:
        config = dataclasses.replace(config, query=args.query)
    if args.limit is not None:
        config = dataclasses.replace(config, max_threads=args.limit)
    config.require_owner()
    if config.mail.backend != "mcp":
        raise ConfigError(
            f"Phase 1 supports only the 'mcp' mail backend, not {config.mail.backend!r}"
        )
    rules = load_rules_file(config.rules_file) if config.rules_file else None
    return _Runtime(
        config=config,
        url=config.mail.resolve_url(),
        credential=config.mail.resolve_credential(),
        rules=rules,
        drafter=build_drafter(config.model),
    )


def _run_draft(args: argparse.Namespace) -> int:
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        stream=sys.stderr,
    )
    try:
        rt = _prepare(args)
    except (ConfigError, OSError, ValueError):
        log.exception("configuration error")
        return 2

    options = DraftOptions(dry_run=not args.write)
    if not options.dry_run:
        log.warning("live mode: drafts WILL be written to Gmail")

    def one_pass() -> int:
        """Run one pre-drafting pass over a fresh gateway connection, print the summary
        line, and return 0, or 1 if any thread errored."""
        with McpClient(
            rt.url,
            rt.credential,
            allow_insecure_private=rt.config.mail.allow_insecure_private,
        ) as client:
            summary = predraft_run(rt.config, McpMail(client), rt.drafter, rt.rules, options)
        # The one machine-readable line goes to stdout; diagnostics went to stderr (K3).
        print(summary.format_line())
        return 1 if summary.errors else 0

    if not args.loop:
        try:
            return one_pass()
        except (MailError, ConfigError, OSError, ValueError):
            # One-shot mode: a gateway or config failure is a clean exit 2, not a
            # traceback. The --loop path has its own per-pass guard below.
            log.exception("draft pass failed")
            return 2

    log.info("looping every %ss; Ctrl-C to stop", args.interval)
    while True:
        try:
            one_pass()
        except Exception:  # a scheduler must survive one bad pass
            log.exception("pass failed")
        try:
            time.sleep(args.interval)
        except KeyboardInterrupt:
            return 0


def _gateway_available() -> bool:
    return importlib.util.find_spec(f"{__package__}.gateway") is not None


def _run_gateway_command(command: str) -> int:
    importlib.import_module(f"{__package__}.gateway")
    raise NotImplementedError(f"command {command!r}")  # pragma: no cover


def main(argv: list[str] | None = None) -> int:
    """CLI entry point. Parses ``argv`` (defaulting to ``sys.argv``), dispatches the
    subcommand, and returns the process exit code (0 ok, 1 pass with errors, 2 could
    not run); see the README's exit-code table."""
    parser = argparse.ArgumentParser(prog="bento", description="Rules-first inbox triage.")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("run", help="run one triage pass over the inbox")
    measure = sub.add_parser("measure", help="score the classifier on already-triaged mail")
    measure.add_argument(
        "--sample", type=int, default=DEFAULT_SAMPLE_SIZE, help="messages to score"
    )
    _add_draft_parser(sub)

    args = parser.parse_args(argv)

    if args.command == "draft":
        return _run_draft(args)
    if not _gateway_available():
        log.error(
            "the gateway-backed reader/writer is not configured in this build; "
            "see README 'Running it'."
        )
        return 2
    return _run_gateway_command(args.command)


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
