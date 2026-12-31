# SPDX-License-Identifier: AGPL-3.0-or-later
"""The image's contract, run against a built image: `python3 tests/image/contract.py <image>`.

sdlc's boot job runs it on every image before it is promoted ([tool.sdlc.image] in pyproject.toml).
It needs podman and a curl with HTTP/2, and drives two containers: the real Bento, and the same
image with stub.py in Bento's place, which streams events and holds requests to show what Apache
does with them.
"""

from __future__ import annotations

import contextlib
import json
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from http import HTTPStatus
from pathlib import Path

HERE = Path(__file__).resolve().parent
SEED = HERE.parent / "browser" / "seed.py"
STUB = HERE / "stub.py"
STUB_PATH = "/app/venv/bin/bento"
HOLD_SECONDS = 6  # stub.py's, as is EVENTS
EVENTS = 5
TABS = 10
START_SECONDS = 30
HELD_SECONDS = 50  # a refused long-poll is held for 60
MAX_BODY = 25 * 1024 * 1024  # bento.webserver.MAX_BODY_BYTES
BURST = 60
SLOW_SECONDS = 0.9  # a dropped connection is retried after a second
# Prompt means well inside the gap between two events, or a small part of a hold.
PROMPT_SECONDS = 0.3
MAKE_CERT = """
import datetime, sys
sys.path[:0] = __import__("glob").glob("/app/venv/lib/python3*/site-packages")
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization as s
from cryptography.hazmat.primitives.asymmetric import ec
key = ec.generate_private_key(ec.SECP256R1())
name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "bento.example")])
now = datetime.datetime.now(datetime.timezone.utc)
cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
        .serial_number(1).not_valid_before(now - datetime.timedelta(1)).not_valid_after(now + datetime.timedelta(1))
        .sign(key, hashes.SHA256()))
print(cert.public_bytes(s.Encoding.PEM).decode()
      + key.private_bytes(s.Encoding.PEM, s.PrivateFormat.PKCS8, s.NoEncryption()).decode())
"""


def podman(*args: str, check: bool = True) -> str:
    done = subprocess.run(["podman", *args], capture_output=True, text=True, check=False)
    if check and done.returncode != 0:
        raise SystemExit(f"podman {args[0]} failed: {done.stderr.strip()}")
    return done.stdout.strip()


def curl(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["curl", "-sS", "-k", "--noproxy", "*", "--max-time", "90", *args], capture_output=True, text=True, check=False
    )


def fetch(url: str, *args: str) -> tuple[int, str, float, str]:
    """(status, HTTP version, seconds, body) of one request."""
    done = curl(*args, "-w", "\n%{http_code} %{http_version} %{time_total}", url)
    body, _, tail = done.stdout.rpartition("\n")
    status, version, seconds = tail.split()
    return int(status), version, float(seconds), body


def check(what: str, passed: bool, detail: object = "") -> None:
    print(f"{'PASS' if passed else 'FAIL'}: {what}" + ("" if passed else f" -- {detail}"), flush=True)
    if not passed:
        raise SystemExit(1)


@contextlib.contextmanager
def running(image: str, tls: Path, *files: tuple[Path, str]) -> Iterator[tuple[str, str, str]]:
    """A started container with TLS on: (its id, its http address, its https address)."""
    options = ["--read-only", "-e", "BENTO_TLS_CERT=/etc/tls.pem", "-e", "BENTO_TLS_KEY=/etc/tls.pem"]
    cid = podman("create", *options, "-p", "127.0.0.1::8765", "-p", "127.0.0.1::8443", image)
    try:
        for source, target in ((tls, "/etc/tls.pem"), *files):
            podman("cp", str(source), f"{cid}:{target}")
        podman("start", cid)
        http, https = (podman("port", cid, port) for port in ("8765", "8443"))
        deadline = time.monotonic() + START_SECONDS
        while curl(f"http://{http}/healthz").returncode != 0:
            if time.monotonic() > deadline:
                raise SystemExit("the container never answered:\n" + podman("logs", cid, check=False))
            time.sleep(0.2)
        yield cid, f"http://{http}", f"https://{https}"
    finally:
        podman("rm", "--force", "--time", "0", cid, check=False)


def post(url: str, doc: object, *args: str) -> tuple[int, str, float, str]:
    return fetch(url, "-H", "Content-Type: application/json", "-d", json.dumps(doc), *args)


def bento_contract(image: str, tls: Path, folder: Path) -> None:
    """The real Bento: HTTP/2, and the extension's calls, over the plain port it uses."""
    with running(image, tls, (SEED, "/app/seed.py")) as (cid, http, https), ThreadPoolExecutor() as pool:
        status, version, _, _ = fetch(f"{https}/", "--http2")
        check("the page is served over HTTP/2", (status, version) == (200, "2"), (status, version))
        status, version, _, _ = fetch(f"{http}/healthz", "--http2")
        check("curl --http2 gets HTTP/2 on the plain port too", (status, version) == (200, "2"), (status, version))

        slow = [r for _ in range(3) for r in together(https, ["/api/version"] * BURST, folder) if r[2] > SLOW_SECONDS]
        check(f"none of {BURST} requests at once is dropped and retried", not slow, slow)

        served = json.loads(fetch(f"{http}/api/version")[3])["version"]
        refused = pool.submit(fetch, f"{http}/api/sync/wait?v=0.0.1")
        podman("exec", cid, "/app/venv/bin/python3", "/app/seed.py", "/data/bento.db")
        thread = json.loads(fetch(f"{http}/api/threads?limit=1")[3])["threads"][0]["thread_id"]
        fetch(f"{http}/api/sync/wait?v={served}", "--max-time", "2")  # takes the one-shot wake after a start

        poll = pool.submit(fetch, f"{http}/api/sync/wait?v={served}")
        time.sleep(1)
        check("the extension's long-poll is held", not poll.done())
        started = time.monotonic()
        status, _, _, body = post(f"{http}/api/actions", {"action": "archive", "thread_ids": [thread]})
        check("an action is applied", status == 200 and json.loads(body)["applied"] == 1, body)
        status, _, _, body = poll.result()
        woken = time.monotonic() - started
        check("the action wakes the long-poll", status == 200 and json.loads(body)["sync"] and woken < 2, (body, woken))

        status, _, seconds, body = post(f"{http}/api/actions/report?v=0.0.1", {})
        check(
            "an outdated extension's post is refused at once",
            (status, seconds < 1) == (HTTPStatus.UPGRADE_REQUIRED, True),
            (status, seconds),
        )
        check("with Bento's own answer", json.loads(body) == {"outdated": True, "current": served}, body)
        status, _, seconds, body = refused.result()
        check(
            "its long-poll is refused after the hold",
            status == HTTPStatus.UPGRADE_REQUIRED and seconds > HELD_SECONDS,
            (status, seconds, body),
        )

        started = time.monotonic()
        podman("stop", cid)
        code = podman("inspect", "--format", "{{.State.ExitCode}}", cid)
        check("a stop is clean and quick", code == "0" and time.monotonic() - started < 9, code)


def event_lags(url: str) -> list[float]:
    """How long after Bento wrote each event it reached this side."""
    command = ["curl", "-sS", "-k", "--noproxy", "*", "--http2", "-N", "-H", "Accept: text/event-stream", url]
    with subprocess.Popen(command, stdout=subprocess.PIPE, text=True) as reader:
        assert reader.stdout is not None
        return [time.time() - float(line[6:]) for line in reader.stdout if line.startswith("data: ")]


def together(https: str, paths: list[str], folder: Path) -> list[tuple[str, str, float]]:
    """Ask for all of paths at once, on one HTTP/2 connection: (path, HTTP version, seconds) of each."""
    lines = ["parallel", f"parallel-max = {len(paths)}", "insecure", "silent", 'noproxy = "*"', "http2"]
    for path in paths:
        lines += [f'url = "{https}{path}"', 'output = "/dev/null"']
    lines += [r'write-out = "%{url} %{http_version} %{num_connects} %{time_total}\n"']
    config = folder / "together"
    config.write_text("\n".join(lines))
    rows = [line.split() for line in curl("-K", str(config)).stdout.splitlines()]
    check(f"{len(paths)} requests share one connection", [r[2] for r in rows].count("1") == 1, rows)
    return [(r[0].removeprefix(https), r[1], float(r[3])) for r in rows]


def proxy_contract(image: str, tls: Path, folder: Path) -> None:
    """Apache itself, with a stub behind it: streaming, many tabs, and requests passed on unchanged."""
    stub = folder / "bento"
    stub.write_bytes(STUB.read_bytes())
    stub.chmod(0o755)
    with running(image, tls, (stub, STUB_PATH)) as (cid, http, https):
        for url in (http, https):
            lags = event_lags(f"{url}/events")
            check(f"events arrive as sent ({url[:5]})", len(lags) == EVENTS and max(lags) < PROMPT_SECONDS, lags)
        # Each tab loads its page and then holds a request; one more request follows them.
        tabs = [f"/{kind}/{n}" for kind in ("page", "hold") for n in range(TABS)]
        rows = together(https, [*tabs, "/quick/0"], folder)
        check(f"{TABS} tabs each hold a request over HTTP/2", {r[1] for r in rows} == {"2"}, rows)
        # It waits for the pages before it, not for the holds.
        quick = next(r[2] for r in rows if r[0] == "/quick/0")
        check("and one more request does not wait for them", quick < HOLD_SECONDS / 2, quick)

        path = "/api/threads/gmail%3Aa%2Fb//c?q=a%20b%2Bc"
        doc = json.loads(fetch(https + path, "--http2")[3])
        check("the path reaches Bento exactly as sent", doc["path"] == path, doc)
        check("so does the host", doc["host"] == https.removeprefix("https://"), doc)
        for size, expected in ((MAX_BODY, HTTPStatus.OK), (MAX_BODY + 1, HTTPStatus.REQUEST_ENTITY_TOO_LARGE)):
            body = folder / "body"
            body.write_bytes(b"x" * size)
            status, _, _, answer = fetch(f"{http}/", "-H", "Expect:", "--data-binary", f"@{body}")
            check(
                f"a post of {size} bytes gets {expected.value}",
                status == expected and json.loads(answer),
                (status, answer),
            )

        podman("exec", cid, "/usr/bin/python3", "-c", KILL_APP)
        podman("wait", cid)
        code = podman("inspect", "--format", "{{.State.ExitCode}}", cid)
        check("the container stops when Bento dies, so its restart policy acts", code != "0", code)


KILL_APP = """
import os, pathlib, signal
for p in pathlib.Path("/proc").glob("[0-9]*/cmdline"):
    if b"/bento\\0serve" in p.read_bytes(): os.kill(int(p.parent.name), signal.SIGKILL)
"""


def main() -> None:
    image = sys.argv[1]
    with tempfile.TemporaryDirectory() as name, ThreadPoolExecutor() as pool:
        folder = Path(name)
        tls = folder / "tls.pem"
        tls.write_text(podman("run", "--rm", "--entrypoint", "/usr/bin/python3", image, "-c", MAKE_CERT))
        tls.chmod(0o644)
        for part in ("real", "stub"):
            (folder / part).mkdir()
        done = [
            pool.submit(bento_contract, image, tls, folder / "real"),
            pool.submit(proxy_contract, image, tls, folder / "stub"),
        ]
        for each in done:
            each.result()


if __name__ == "__main__":
    main()
