# SPDX-License-Identifier: AGPL-3.0-or-later
"""ServerConfig resolution and [server] parsing."""

from __future__ import annotations

import pytest

from bento.config import DEFAULT_DB_PATH, DEFAULT_PORT, Config, ServerConfig


@pytest.fixture(autouse=True)
def _clear_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for var in ("BENTO_HOST", "BENTO_PORT", "BENTO_DB"):
        monkeypatch.delenv(var, raising=False)


def test_host_defaults_to_loopback() -> None:
    assert ServerConfig().resolve_host() == "127.0.0.1"


def test_host_reads_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BENTO_HOST", "203.0.113.5")
    assert ServerConfig().resolve_host() == "203.0.113.5"


def test_explicit_host_beats_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BENTO_HOST", "203.0.113.5")
    assert ServerConfig(host="198.51.100.7").resolve_host() == "198.51.100.7"


def test_port_default_env_and_explicit(monkeypatch: pytest.MonkeyPatch) -> None:
    assert ServerConfig().resolve_port() == DEFAULT_PORT
    monkeypatch.setenv("BENTO_PORT", "9000")
    assert ServerConfig().resolve_port() == 9000
    assert ServerConfig(port=1234).resolve_port() == 1234


def test_db_path_default_env_and_explicit(monkeypatch: pytest.MonkeyPatch) -> None:
    assert ServerConfig().resolve_db_path() == DEFAULT_DB_PATH
    monkeypatch.setenv("BENTO_DB", "/data/from-env.db")
    assert ServerConfig().resolve_db_path() == "/data/from-env.db"
    assert ServerConfig(db_path="/srv/y.db").resolve_db_path() == "/srv/y.db"


def test_from_dict_parses_server_table() -> None:
    config = Config.from_dict(
        {
            "server": {
                "host": "127.0.0.1",
                "port": 8080,
                "db_path": "/data/b.db",
                "web_dir": "/w",
                "extension_dir": "/e",
            }
        }
    )
    assert config.server.resolve_port() == 8080
    assert config.server.web_dir == "/w"
    assert config.server.extension_dir == "/e"


def test_empty_table_yields_default_server() -> None:
    assert Config.from_dict({}).server == ServerConfig()


def test_messenger_mirror_default_is_on_and_dry_run() -> None:
    # Same native-mirror contract as messages_mirror: ENABLED, dry-run ON (a2870) -- a mirrored archive is
    # queued-and-probed rather than left Bento-local, with no real click until dry_run is turned off.
    from bento.store import DEFAULT_SETTINGS

    assert DEFAULT_SETTINGS["messenger_mirror"] == {"enabled": True, "dry_run": True}


def test_validate_settings_partial_accepts_and_rejects_messenger_mirror() -> None:
    from bento.webserver._helpers import _validate_settings_partial

    assert _validate_settings_partial({"messenger_mirror": {"enabled": True, "dry_run": False}}) is None
    assert _validate_settings_partial({"messenger_mirror": "on"}) is not None  # not a dict
    assert _validate_settings_partial({"messenger_mirror": {"enabled": "yes"}}) is not None  # not a boolean
