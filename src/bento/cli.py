# SPDX-License-Identifier: AGPL-3.0-or-later
"""Command-line entry point (constitution K3).

``bento run`` executes one triage pass; ``bento measure`` scores the classifier
against already-triaged mail to produce the false-negative rate that gates
auto-apply (C2/G2). Both need a live, gateway-backed ``MailReader``/``LabelWriter``
and the model voters -- wired in ``bento.gateway`` -- which are built against the
Trentina gateway and are not part of this offline-testable core. Until that module
lands, the CLI explains what it needs rather than pretending to run.

Diagnostics go to stderr; the single machine-readable summary line goes to stdout
(K3), so the fleet scheduler and the Nagios check can key on it.
"""

from __future__ import annotations

import argparse
import importlib
import sys


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="bento", description="Rules-first inbox triage.")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("run", help="run one triage pass over the inbox")
    measure = sub.add_parser("measure", help="score the classifier on already-triaged mail")
    measure.add_argument("--sample", type=int, default=300, help="messages to score")

    args = parser.parse_args(argv)

    try:
        # Runtime import: the gateway-backed module is built against Trentina and
        # may be absent in the offline-testable build. importlib keeps the static
        # type checker from resolving a module that need not exist yet.
        importlib.import_module(f"{__package__}.gateway")
    except ImportError:
        print(
            "bento: the gateway-backed reader/writer is not configured in this build; "
            "see README 'Running it'.",
            file=sys.stderr,
        )
        return 2

    raise NotImplementedError(f"command {args.command!r}")  # pragma: no cover


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
