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
import os
import re
import sqlite3
import sys
import time
from pathlib import Path
from typing import Any

from . import __version__
from .agent import Drafter, build_drafter
from .config import Config, ConfigError
from .mail import MailError, McpClient, McpMail
from .predraft import DraftOptions
from .predraft import run as predraft_run
from .rules import RuleEngine, load_rules_file
from .store import Store
from .store.history import HistoryError, open_history, restore, restore_question, timeline
from .webserver import BentoApp, serve

log = logging.getLogger("bento")

# How often the --loop scheduler runs a pass, and how many messages `measure` scores.
DEFAULT_INTERVAL_SECONDS = 900
DEFAULT_SAMPLE_SIZE = 300

# The part of an email address before its @, written plainly or as in a web address.
_MAILBOX = re.compile(r"[\w.+=~-]+(?=(?:@|%40)[\w-]+\.)", re.IGNORECASE)


class _PrivateFormatter(logging.Formatter):
    """Leaves nobody's address in the log: only its domain, which still tells two accounts apart. It works
    on the finished line, so a traceback or a line some library wrote is covered too."""

    def format(self, record: logging.LogRecord) -> str:
        return _MAILBOX.sub("***", super().format(record))


def _set_up_logging(verbose: bool) -> None:
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(_PrivateFormatter("%(asctime)s %(levelname)s %(message)s"))
    logging.basicConfig(level=logging.DEBUG if verbose else logging.INFO, handlers=[handler])


def _positive_int(value: str) -> int:
    """An argparse type that accepts only a positive integer (a zero or negative
    --interval would make the loop's sleep raise)."""
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return number


def _add_common_args(parser: Any) -> None:
    """The --config and --verbose flags every config-reading subcommand shares."""
    parser.add_argument("--config", help="path to bento.toml (default: $BENTO_CONFIG or ./bento.toml)")
    parser.add_argument("-v", "--verbose", action="store_true", help="debug logging to stderr")


def _add_serve_parser(sub: Any) -> None:
    p = sub.add_parser("serve", help="run the local inbox server (web UI + ingest + MCP) over one port")
    p.add_argument("--host", help="bind address (default: $BENTO_HOST, else loopback 127.0.0.1)")
    p.add_argument("--port", type=_positive_int, help="port (default: $BENTO_PORT or 8765)")
    p.add_argument("--db", help="SQLite path (default: $BENTO_DB or /data/bento.db)")
    p.add_argument("--web-dir", help="directory of the web UI assets")
    p.add_argument("--extension-dir", help="directory of the Chrome extension to serve")
    _add_common_args(p)


def _resolve_asset_dir(explicit: str | None, env_var: str, container_default: str, repo_subpath: str) -> Path:
    """Where an asset directory lives: an explicit flag, then its env var, then the
    baked-in container path, then the repo checkout (for running from a source tree)."""
    for candidate in (explicit, os.environ.get(env_var, "")):
        if candidate:
            return Path(candidate).expanduser()
    container = Path(container_default)
    if container.is_dir():
        return container
    return Path(__file__).resolve().parents[2] / repo_subpath


def _run_serve(args: argparse.Namespace) -> int:
    _set_up_logging(args.verbose)
    try:
        config = Config.load(args.config)
    except (ConfigError, OSError, ValueError):
        log.exception("configuration error")
        return 2
    server = config.server
    host = args.host or server.resolve_host()
    port = args.port or server.resolve_port()
    db_path = args.db or server.resolve_db_path()
    web_dir = _resolve_asset_dir(args.web_dir or server.web_dir, "BENTO_WEB_DIR", "/app/web", "web/static")
    ext_dir = _resolve_asset_dir(
        args.extension_dir or server.extension_dir,
        "BENTO_EXTENSION_DIR",
        "/app/extension/chrome",
        "extension/chrome",
    )
    try:
        store = Store(db_path, display_tz=config.resolve_timezone())
    except OSError:
        log.exception("could not open the store at %s", db_path)
        return 2
    log.info("store at %s (FTS5 %s)", db_path, "on" if store.has_fts else "off")
    app = BentoApp(store, web_dir=web_dir, extension_dir=ext_dir, version=__version__)
    try:
        serve(app, host, port)
    except KeyboardInterrupt:
        log.info("shutting down")
        return 0
    except OSError:
        log.exception("could not bind %s:%d", host, port)
        return 2
    finally:
        store.close()
    return 0


def _add_history_parser(sub: Any) -> None:
    p = sub.add_parser("history", help="show what happened to a conversation or message, or put one old value back")
    p.add_argument("ident", nargs="?", metavar="ID", help="a Bento thread or message id, such as gmail:18c2f0a1")
    p.add_argument("--restore", type=_positive_int, metavar="CHANGE", help="put the old value of this change back")
    p.add_argument("--db", help="SQLite path (default: $BENTO_DB or /data/bento.db)")
    _add_common_args(p)


def _run_history(args: argparse.Namespace) -> int:
    """Print one history, or put one old value back after asking. Runs beside a live server. Returns 0 when it did,
    1 when there was nothing to show or nothing was changed, 2 when it could not run."""
    _set_up_logging(args.verbose)
    if bool(args.ident) == bool(args.restore):
        print("bento history: give a thread or message id, or --restore with the number of a change", file=sys.stderr)
        return 2
    try:
        conn = open_history(args.db or Config.load(args.config).server.resolve_db_path())
    except (ConfigError, HistoryError, OSError, ValueError) as exc:
        print(f"bento history: {exc}", file=sys.stderr)
        return 2
    try:
        if args.ident:
            events = timeline(conn, args.ident)
            for event in events:
                print(f"{event.at[:23]}Z  {event.text}")
            return 0 if events else 1
        question = restore_question(conn, args.restore)
        print(
            f"{question}? This changes Bento only, and the next read of the source may change it again. [y/N] ",
            end="",
            flush=True,
        )
        if sys.stdin.readline().strip().lower() not in ("y", "yes"):
            print("Nothing was changed.")
            return 1
        changed = restore(conn, args.restore)
    except (HistoryError, sqlite3.Error) as exc:
        print(f"bento history: {exc}", file=sys.stderr)
        return 2
    else:
        print("Done." if changed else "It already has that value. Nothing was changed.")
        return 0 if changed else 1
    finally:
        conn.close()


def _add_draft_parser(sub: Any) -> None:
    p = sub.add_parser("draft", help="pre-draft replies into Gmail drafts (dry-run by default)")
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
    _add_common_args(p)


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
        raise ConfigError(f"Phase 1 supports only the 'mcp' mail backend, not {config.mail.backend!r}")
    rules = load_rules_file(config.rules_file) if config.rules_file else None
    return _Runtime(
        config=config,
        url=config.mail.resolve_url(),
        credential=config.mail.resolve_credential(),
        rules=rules,
        drafter=build_drafter(config.model),
    )


def _run_draft(args: argparse.Namespace) -> int:
    _set_up_logging(args.verbose)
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
    measure.add_argument("--sample", type=int, default=DEFAULT_SAMPLE_SIZE, help="messages to score")
    _add_draft_parser(sub)
    _add_serve_parser(sub)
    _add_history_parser(sub)

    args = parser.parse_args(argv)

    if args.command == "draft":
        return _run_draft(args)
    if args.command == "serve":
        return _run_serve(args)
    if args.command == "history":
        return _run_history(args)
    if not _gateway_available():
        log.error("the gateway-backed reader/writer is not configured in this build; see README 'Running it'.")
        return 2
    return _run_gateway_command(args.command)


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
