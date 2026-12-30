# SPDX-License-Identifier: AGPL-3.0-or-later
import logging
import sys
import types

import pytest

from bento import cli
from bento.predraft import DraftRun


def test_main_requires_a_subcommand():
    with pytest.raises(SystemExit):
        cli.main([])


def test_non_positive_interval_is_rejected():
    with pytest.raises(SystemExit):
        cli.main(["draft", "--loop", "--interval", "-5"])


def test_main_draft_dispatches_to_run_draft(monkeypatch):
    seen = {}

    def fake_run_draft(args):
        seen["command"] = args.command
        return 7

    monkeypatch.setattr(cli, "_run_draft", fake_run_draft)
    assert cli.main(["draft"]) == 7
    assert seen["command"] == "draft"


def test_main_run_without_gateway_returns_2(monkeypatch):
    monkeypatch.setattr(cli, "_gateway_available", lambda: False)
    assert cli.main(["run"]) == 2


def test_main_gateway_command_runs_when_available(monkeypatch):
    monkeypatch.setattr(cli, "_gateway_available", lambda: True)
    monkeypatch.setattr(cli, "_run_gateway_command", lambda _command: 0)
    assert cli.main(["run"]) == 0


def test_run_draft_returns_2_on_config_error(tmp_path):
    # No config file -> all-defaults -> empty owner -> ConfigError in _prepare, which
    # _run_draft turns into a clean exit 2 rather than a traceback.
    missing = tmp_path / "nope.toml"
    assert cli.main(["draft", "--config", str(missing)]) == 2


class _FakeClient:
    def __init__(self, *args, **kwargs):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _stub_draft_runtime(monkeypatch):
    runtime = types.SimpleNamespace(
        config=types.SimpleNamespace(mail=types.SimpleNamespace(allow_insecure_private=True)),
        url="https://gw/mcp",
        credential="tok",
        rules=None,
        drafter=None,
    )
    monkeypatch.setattr(cli, "_prepare", lambda _args: runtime)
    monkeypatch.setattr(cli, "McpClient", _FakeClient)
    monkeypatch.setattr(cli, "McpMail", lambda client: client)


def test_run_draft_returns_0_on_clean_pass(monkeypatch):
    _stub_draft_runtime(monkeypatch)
    monkeypatch.setattr(cli, "predraft_run", lambda *_a, **_k: DraftRun(dry_run=True))
    assert cli.main(["draft"]) == 0


def test_run_draft_returns_1_when_a_thread_errors(monkeypatch):
    _stub_draft_runtime(monkeypatch)
    monkeypatch.setattr(cli, "predraft_run", lambda *_a, **_k: DraftRun(errors=1, dry_run=False))
    assert cli.main(["draft", "--write"]) == 1


def test_no_address_reaches_the_log_not_even_in_a_traceback():
    try:
        int("ann.lee+x@example.com")
    except ValueError:
        who = ("you@example.com", "b%40example.org")
        record = logging.LogRecord("x", logging.INFO, "", 0, "inbox %s/updates, %s", who, sys.exc_info())
    line = cli._PrivateFormatter("%(message)s").format(record)
    assert line.startswith("inbox ***@example.com/updates, ***%40example.org")
    assert "base 10: '***@example.com'" in line
    assert "you" not in line
