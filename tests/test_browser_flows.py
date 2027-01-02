"""Bridge that runs the Playwright browser suite from `sdlc test` (i.e. pytest).

The seven everyday flows are driven by a Node Playwright suite (``tests/browser``)
because the browser it needs is sourced from npm -- Playwright's own browser CDN is
blocked on the fleet's egress-restricted seats, so a pure ``pytest-playwright`` run
cannot fetch Chromium. This module is the single pytest test that:

  1. seeds a throwaway DB with real-shape fixtures,
  2. starts a ``bento serve`` instance on loopback (this is "bento-test"),
  3. bootstraps Chromium + its libs + fonts from the npm packages, and
  4. runs ``npx playwright test`` against the server, failing if any flow fails.

It never skips: the web server and ``web/static`` are in the tree, and the gate
image that runs ``sdlc test`` ships Node. A missing prerequisite is a could-not-run
of a required gate (constitution C4), so it fails loudly here rather than passing
green without driving a browser.
"""

from __future__ import annotations

import contextlib
import http.client
import os
import re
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
def bento_server(tmp_path_factory: pytest.TempPathFactory) -> Iterator[tuple[str, Path, Path]]:
    tmp = tmp_path_factory.mktemp("bento-test")
    db = tmp / "bento.db"

    # 1. Real-shape fixtures into a throwaway DB.
    subprocess.run([sys.executable, str(BROWSER_DIR / "seed.py"), str(db)], check=True)

    # The repo tree is mounted read-only under `sdlc test`, so serve from a writable copy of the web
    # shell. The offline "new deploy" flow mutates a file in this copy to prove the service worker
    # picks up a fresh shell and drops the stale cache; the source tree must never be touched.
    web_copy = tmp / "web"
    shutil.copytree(WEB_DIR, web_copy)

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
            str(web_copy),
        ],
        stdout=log_fh,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        if not _wait_healthz(port):
            proc.terminate()
            pytest.fail(f"bento serve did not become healthy on port {port}:\n{_tail(log_path)}")
        yield f"http://127.0.0.1:{port}", log_path, web_copy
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


# Playwright's list reporter separates the "file:line:col" from the test title with this angle quote (U+203A).
_REPORTER_SEP = "\u203a"


def _failed_flows(stdout: str) -> list[tuple[str, str]]:
    """``(title, first-error-line)`` for each failed test in Playwright's list-reporter output. Each failure
    is an ``N) <file>.spec.cjs:<line>:<col> `` + separator + `` <title>`` entry, usually with an error line
    below it. The title (the part after the separator, e.g. ``flow 20: starring...``) is what a reader needs;
    pytest truncates the failure message to its first line and drops the captured body in CI, so the caller
    leads with this title and also prints it to stdout."""
    lines = stdout.splitlines()
    out: list[tuple[str, str]] = []
    for i, line in enumerate(lines):
        match = re.match(r"\s*\d+\)\s+(.+\.spec\.cjs:.+\S)\s*$", line)
        if match is None:
            continue
        entry = match.group(1).strip()
        title = entry.split(_REPORTER_SEP)[-1].strip() or entry
        detail = next(
            (s for nxt in lines[i + 1 : i + 6] if (s := nxt.strip()) and not s.startswith(("at ", "─"))),
            "",
        )
        out.append((title, detail))
    return out


def test_everyday_flows(bento_server: tuple[str, Path, Path], tmp_path: Path) -> None:
    base_url, log_path, web_copy = bento_server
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
        "gmail.spec.cjs",
    ):
        src = BROWSER_DIR / name
        if src.exists():
            shutil.copy(src, work / name)

    env = dict(os.environ)
    env["PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD"] = "1"  # we supply Chromium via @sparticuz, not the CDN
    env["BENTO_BASE_URL"] = base_url
    env["BENTO_EXTENSION_DIR"] = str(REPO_ROOT / "extension" / "chrome")
    # The offline "new deploy" flow writes a marker into the served web dir to force a fresh shell.
    env["BENTO_WEB_DIR"] = str(web_copy)

    # Install the Node harness with `npm ci` only: it installs the exact versions the
    # committed package-lock.json pins and fails if the lockfile is stale, so the suite is
    # reproducible. Falling back to `npm install` would silently resolve unpinned versions.
    install = _run(["npm", "ci", "--no-audit", "--no-fund"], work, env)
    assert install.returncode == 0, f"npm ci failed:\n{install.stdout}\n{install.stderr}"

    boot = _run(["node", "bootstrap.cjs"], work, env)
    assert boot.returncode == 0, f"browser bootstrap failed:\n{boot.stdout}\n{boot.stderr}"

    result = _run(["npx", "playwright", "test", "--config=playwright.config.cjs"], work, env)
    if result.returncode != 0:
        flows = _failed_flows(result.stdout)
        # Print to stdout so the flow names land in pytest's captured output even when the assertion
        # message is truncated to its first line in CI's short summary.
        for title, detail in flows:
            print(f"FAILED FLOW: {title}" + (f" -- {detail}" if detail else ""))
        # Lead the failure message with the flow's own title (pytest keeps only the first line in the
        # short summary), then the word Playwright, then the detail and the full logs.
        lead = (
            f"{flows[0][0]} -- Playwright flow suite failed"
            if flows
            else "Playwright flow suite failed (no flow name parsed)"
        )
        details = "\n".join(f"  FAILED FLOW: {t}" + (f"\n    {d}" if d else "") for t, d in flows)
        pytest.fail(
            f"{lead}\n{details}\n"
            f"---- full reporter output ----\n{result.stdout}\n{result.stderr}\n"
            f"---- bento server log (tail) ----\n{_tail(log_path)}"
        )
