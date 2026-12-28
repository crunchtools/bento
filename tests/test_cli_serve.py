# SPDX-License-Identifier: AGPL-3.0-or-later
"""The `serve` command's wiring, with the blocking server mocked out."""

from __future__ import annotations

from pathlib import Path

import pytest

from bento import cli
from bento.webserver import BentoApp


def test_serve_resolves_and_wires_host_port_db(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    captured: dict[str, object] = {}

    def fake_serve(app: BentoApp, host: str, port: int) -> None:
        captured["app"] = app
        captured["host"] = host
        captured["port"] = port

    monkeypatch.setattr(cli, "serve", fake_serve)
    db = tmp_path / "bento.db"
    rc = cli.main(
        [
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            "9999",
            "--db",
            str(db),
            "--web-dir",
            str(tmp_path),
            "--extension-dir",
            str(tmp_path),
        ]
    )
    assert rc == 0
    assert captured["host"] == "127.0.0.1"
    assert captured["port"] == 9999
    assert isinstance(captured["app"], BentoApp)
    assert db.exists()  # the store opened and created the file


def test_serve_store_open_failure_is_exit_2(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # Store opening fails before the server starts, so serve() is never reached.
    def boom(_db: object, *_args: object, **_kwargs: object) -> None:
        raise OSError("cannot open")

    monkeypatch.setattr(cli, "Store", boom)
    rc = cli.main(
        [
            "serve",
            "--db",
            str(tmp_path / "x.db"),
            "--web-dir",
            str(tmp_path),
            "--extension-dir",
            str(tmp_path),
        ]
    )
    assert rc == 2
