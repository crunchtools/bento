"""Bridge that runs the Playwright browser suite from `sdlc test` (i.e. pytest).

The seven everyday flows are driven by a Node Playwright suite (``tests/browser``)
because the browser it needs is sourced from npm -- Playwright's own browser CDN is
blocked on the fleet's egress-restricted seats, so a pure ``pytest-playwright`` run
cannot fetch Chromium. This module is the single pytest test that:

  1. seeds a throwaway DB with real-shape fixtures,
  2. starts a ``bento serve`` instance on loopback (this is "bento-test"),
  3. bootstraps Chromium + its libs + fonts from the npm packages, and
  4. runs ``npx playwright test`` against the server, failing if any flow fails.

It skips (never errors) when Node is absent or when the web server is not in the
tree yet, so it is green on a checkout that predates the server and runs for real
once the server has landed and in CI.
"""

from __future__ import annotations

import contextlib
import http.client
import importlib.util
import os
import shutil
import socket
import subprocess
import sys
import time
from collections.abc import Iterator
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
BROWSER_DIR = Path(__file__).parent / "browser"
WEB_DIR = REPO_ROOT / "web" / "static"

# Node is required to run the Playwright suite; the web server must be present (it
# lands with the server PR). Either absence is a skip, not a failure.
_HAVE_NODE = shutil.which("node") is not None and shutil.which("npm") is not None
_HAVE_SERVER = importlib.util.find_spec("bento.webserver") is not None

pytestmark = [
    pytest.mark.skipif(not _HAVE_NODE, reason="node and npm are required for the Playwright suite"),
    pytest.mark.skipif(not _HAVE_SERVER, reason="bento web server not in this tree yet"),
    pytest.mark.skipif(not WEB_DIR.is_dir(), reason="web/static assets are not present"),
]


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _wait_healthz(port: int, timeout: float = 25.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
            conn.request("GET", "/healthz")
            if conn.getresponse().status == 200:
                return True
        except OSError:
            time.sleep(0.25)
        finally:
            with contextlib.suppress(Exception):
                conn.close()
    return False


@pytest.fixture(scope="module")
def bento_server(tmp_path_factory: pytest.TempPathFactory) -> Iterator[tuple[str, Path]]:
    tmp = tmp_path_factory.mktemp("bento-test")
    db = tmp / "bento.db"

    # 1. Real-shape fixtures into a throwaway DB.
    subprocess.run([sys.executable, str(BROWSER_DIR / "seed.py"), str(db)], check=True)

    # 2. Start the server -- this is the "bento-test" the suite drives. Send its stdout/stderr to a
    # file, NOT an unread PIPE: the server logs a line per request, Chromium makes hundreds, and a
    # full OS pipe buffer would block the server's next write() and hang the whole thing mid-suite.
    port = _free_port()
    log_path = tmp / "server.log"
    log_fh = log_path.open("w")
    proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "bento.cli",
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--db",
            str(db),
            "--web-dir",
            str(WEB_DIR),
        ],
        stdout=log_fh,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        if not _wait_healthz(port):
            proc.terminate()
            pytest.fail(f"bento serve did not become healthy on port {port}:\n{_tail(log_path)}")
        yield f"http://127.0.0.1:{port}", log_path
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        log_fh.close()


def _tail(path: Path, limit: int = 4000) -> str:
    try:
        text = path.read_text(errors="replace")
    except OSError:
        return "(no server log)"
    return text[-limit:]


def _run(cmd: list[str], cwd: Path, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=cwd, env=env, text=True, capture_output=True, check=False)


def test_everyday_flows(bento_server: tuple[str, Path], tmp_path: Path) -> None:
    base_url, log_path = bento_server
    # The repo is mounted read-only under `sdlc test`, so install Node deps and extract
    # the browser in a writable copy of the harness rather than in the source tree.
    work = tmp_path / "browser"
    work.mkdir()
    for name in (
        "package.json",
        "package-lock.json",
        "playwright.config.cjs",
        "bootstrap.cjs",
        "flows.spec.cjs",
    ):
        src = BROWSER_DIR / name
        if src.exists():
            shutil.copy(src, work / name)

    env = dict(os.environ)
    env["PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD"] = "1"  # we supply Chromium via @sparticuz, not the CDN
    env["BENTO_BASE_URL"] = base_url

    # Install the Node harness. `npm ci` is reproducible from the committed lockfile.
    install = _run(["npm", "ci", "--no-audit", "--no-fund"], work, env)
    if install.returncode != 0:
        install = _run(["npm", "install", "--no-audit", "--no-fund"], work, env)
    assert install.returncode == 0, f"npm install failed:\n{install.stdout}\n{install.stderr}"

    boot = _run(["node", "bootstrap.cjs"], work, env)
    assert boot.returncode == 0, f"browser bootstrap failed:\n{boot.stdout}\n{boot.stderr}"

    result = _run(["npx", "playwright", "test", "--config=playwright.config.cjs"], work, env)
    if result.returncode != 0:
        pytest.fail(
            f"Playwright flow suite failed:\n{result.stdout}\n{result.stderr}\n"
            f"---- bento server log (tail) ----\n{_tail(log_path)}"
        )
