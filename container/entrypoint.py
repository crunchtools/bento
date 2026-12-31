# SPDX-License-Identifier: AGPL-3.0-or-later
"""The container's first process: `bento serve` behind Apache, or any other bento command as is.

The image is distroless, with no shell and no init, so this starts the two servers, passes a
stop on to both, and exits when either one dies, so the container's restart policy brings
both back. Apache holds the public ports; Bento listens on loopback inside the container.
"""

from __future__ import annotations

import os
import signal
import socket
import subprocess
import sys
import time
from collections.abc import Mapping
from pathlib import Path
from types import FrameType

HTTPD = "/usr/bin/httpd"
HTTPD_CONF = str(Path(__file__).resolve().parent / "httpd.conf")
APP_HOST = "127.0.0.1"
APP_PORT = 8766  # and in httpd.conf's ProxyPass
START_POLL_SECONDS = 0.05
WATCH_POLL_SECONDS = 0.25
# podman waits 10s after a stop before it kills, so leave room inside that.
STOP_SECONDS = 8.0


def httpd_command(env: Mapping[str, str]) -> list[str]:
    """Apache in the foreground, with TLS when both the certificate and its key are configured."""
    tls = ["-D", "TLS"] if env.get("BENTO_TLS_CERT") and env.get("BENTO_TLS_KEY") else []
    return [HTTPD, "-D", "FOREGROUND", "-f", HTTPD_CONF, *tls]


def app_command(args: list[str]) -> list[str]:
    """`bento serve` with the caller's options, on the loopback address Apache proxies to."""
    return ["bento", *args, "--host", APP_HOST, "--port", str(APP_PORT)]


def app_env(env: Mapping[str, str]) -> dict[str, str]:
    """Bento's environment without the certificate: Apache terminates TLS, not Bento."""
    return {k: v for k, v in env.items() if k not in ("BENTO_TLS_CERT", "BENTO_TLS_KEY")}


def _listening() -> bool:
    try:
        with socket.create_connection((APP_HOST, APP_PORT), timeout=1):
            return True
    except OSError:
        return False


def _stop(children: list[subprocess.Popen[bytes]]) -> None:
    for child in children:
        if child.poll() is None:
            child.terminate()
    deadline = time.monotonic() + STOP_SECONDS
    for child in children:
        try:
            child.wait(timeout=max(0.0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def serve(args: list[str]) -> int:
    """Run both servers until told to stop (0) or until one exits by itself (its code, never 0)."""
    stopping = False

    def on_stop(_signum: int, _frame: FrameType | None) -> None:
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, on_stop)
    signal.signal(signal.SIGINT, on_stop)

    children = [subprocess.Popen(app_command(args), env=app_env(os.environ))]
    # Apache starts once Bento answers. Until then the port refuses connections, which the web
    # UI's offline copy handles; a 503 page from Apache would replace it.
    while not stopping and children[0].poll() is None and not _listening():
        time.sleep(START_POLL_SECONDS)
    if not stopping and children[0].poll() is None:
        children.append(subprocess.Popen(httpd_command(os.environ)))

    while not stopping and all(child.poll() is None for child in children):
        time.sleep(WATCH_POLL_SECONDS)
    ended = next((child for child in children if child.poll() is not None), None)
    _stop(children)
    if stopping or ended is None:
        return 0
    name = "Bento" if ended is children[0] else "Apache"
    print(f"entrypoint: {name} exited with {ended.returncode}; stopping", file=sys.stderr)
    return ended.returncode if ended.returncode > 0 else 1


def main(args: list[str]) -> int:
    """Serve behind Apache for `serve`; hand every other command to bento unchanged."""
    if args[:1] != ["serve"] or {"-h", "--help"} & set(args):
        os.execvp("bento", ["bento", *args])
    if any(arg.split("=")[0] in ("--host", "--port") for arg in args):
        print("entrypoint: Apache holds the address here; set BENTO_HOST and BENTO_PORT instead", file=sys.stderr)
        return 2
    return serve(args)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
