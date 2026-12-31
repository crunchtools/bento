# SPDX-License-Identifier: AGPL-3.0-or-later
"""The container's launcher and its Apache config, without an image or Apache.

What Apache does with them is proved on the built image by tests/image/contract.py.
"""

from __future__ import annotations

import importlib.util
import os
import re
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

from bento.webserver import MAX_BODY_BYTES, REQUEST_TIMEOUT_SECONDS

CONTAINER = Path(__file__).resolve().parents[1] / "container"
CONF = (CONTAINER / "httpd.conf").read_text(encoding="utf-8")

_spec = importlib.util.spec_from_file_location("entrypoint", CONTAINER / "entrypoint.py")
assert _spec is not None and _spec.loader is not None
entrypoint = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(entrypoint)

# Stand-ins for the two servers: Bento listens where it is told, Apache just runs. Each notes that it started.
FAKE_BENTO = """#!{python}
import os, pathlib, socket, sys, time
pathlib.Path({log!r}, "bento").write_text(" ".join(sys.argv[1:]) + "|" + os.environ.get("BENTO_TLS_KEY", "no key"))
if "--fail" in sys.argv: sys.exit(2)
with socket.create_server(("127.0.0.1", int(sys.argv[-1]))): time.sleep(60)
"""
FAKE_HTTPD = """#!{python}
import pathlib, sys, time
pathlib.Path({log!r}, "httpd").write_text(" ".join(sys.argv[1:]))
time.sleep(60)
"""
# The launcher with a free port and the stand-in Apache, run as its own process so its signals are its own.
RUN = """
import importlib.util, sys
spec = importlib.util.spec_from_file_location("entrypoint", {path!r})
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
module.HTTPD, module.APP_PORT = {httpd!r}, {port}
raise SystemExit(module.main(sys.argv[1:]))
"""


@pytest.fixture
def unused_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _launch(tmp_path: Path, port: int, *args: str) -> subprocess.Popen[str]:
    for name, body in (("bento", FAKE_BENTO), ("fake-httpd", FAKE_HTTPD)):
        script = tmp_path / name
        script.write_text(body.format(python=sys.executable, log=str(tmp_path / "log")), encoding="utf-8")
        script.chmod(0o755)
    (tmp_path / "log").mkdir()
    code = RUN.format(path=str(CONTAINER / "entrypoint.py"), httpd=str(tmp_path / "fake-httpd"), port=port)
    env = {**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}", "BENTO_TLS_CERT": "/c", "BENTO_TLS_KEY": "/k"}
    return subprocess.Popen([sys.executable, "-c", code, *args], env=env, stderr=subprocess.PIPE, text=True)


def _wait_for(path: Path) -> str:
    deadline = time.monotonic() + 20
    while not (path.exists() and path.read_text()):
        assert time.monotonic() < deadline, f"{path.name} never started"
        time.sleep(0.05)
    return path.read_text()


def test_serve_runs_bento_on_loopback_and_apache_with_the_certificate(tmp_path, unused_port):
    launcher = _launch(tmp_path, unused_port, "serve", "-v")
    try:
        assert "-D TLS" in _wait_for(tmp_path / "log" / "httpd")
        bento = _wait_for(tmp_path / "log" / "bento")
        assert bento == f"serve -v --host 127.0.0.1 --port {unused_port}|no key", "Apache holds the key, not Bento"
    finally:
        launcher.send_signal(signal.SIGTERM)
        assert launcher.wait(timeout=15) == 0, "a stop is not a failure"


def test_a_server_that_exits_takes_the_container_with_it(tmp_path, unused_port):
    launcher = _launch(tmp_path, unused_port, "serve", "--fail")
    assert launcher.wait(timeout=15) == 2
    assert not (tmp_path / "log" / "httpd").exists(), "Apache must not front a Bento that never came up"


def test_other_commands_reach_bento_unchanged(tmp_path, unused_port):
    launcher = _launch(tmp_path, unused_port, "draft", "--fail")
    assert launcher.wait(timeout=15) == 2
    assert (tmp_path / "log" / "bento").read_text() == "draft --fail|/k"


@pytest.mark.parametrize("option", [["--port", "9000"], ["--port=9000"], ["--host", "127.0.0.1"]])
def test_an_address_option_is_refused_with_what_to_use_instead(option, capsys):
    assert entrypoint.main(["serve", *option]) == 2
    assert "BENTO_PORT" in capsys.readouterr().err


def test_httpd_conf_agrees_with_the_launcher_and_bentos_own_limits():
    assert f'"http://{entrypoint.APP_HOST}:{entrypoint.APP_PORT}/"' in CONF
    assert f"-gt {MAX_BODY_BYTES}" in CONF
    assert f"\nTimeout {REQUEST_TIMEOUT_SECONDS}\n" in CONF


def test_httpd_conf_streams_and_never_compresses():
    proxy = next(line for line in CONF.splitlines() if line.startswith("ProxyPass "))
    assert "flushpackets=on" in proxy
    assert int(re.search(r"timeout=(\d+)", proxy)[1]) > 60, "a refused long-poll is held for 60 seconds"
    assert not re.search(r"^\s*LoadModule (deflate|brotli)", CONF, re.MULTILINE)
