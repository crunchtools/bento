# SPDX-License-Identifier: AGPL-3.0-or-later
import pytest

from bento import cli


def test_main_requires_a_subcommand():
    with pytest.raises(SystemExit):
        cli.main([])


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
