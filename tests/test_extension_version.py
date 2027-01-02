# SPDX-License-Identifier: AGPL-3.0-or-later
"""The browser extension shares Bento's version, so a deploy always self-reloads it.

The installed extension only reloads when the version the server serves differs from the
running copy's. The server now serves Bento's own version, and extension/chrome/manifest.json
is a [tool.sdlc] version-file the release moves with pyproject's -- so the manifest, the
package __version__ and pyproject always state one version. a2856 was the gap this closes:
0.4.0 changed the extension without bumping the manifest, so a deploy never outdated the
installed copy and the self-reload never fired.

sdlc's own release check (disagreements) guards this at release time; this is the same
invariant as a fast unit test, so a stray edit to one file is caught in the inner loop too.
"""

from __future__ import annotations

import json
import shutil
import tomllib
from pathlib import Path

from bento.store import Store
from bento.webserver import BentoApp
from bento.webserver._extension import _build_id_digest

_REPO = Path(__file__).resolve().parent.parent
_EXT_DIR = _REPO / "extension" / "chrome"


def _pyproject_version() -> str:
    doc = tomllib.loads((_REPO / "pyproject.toml").read_text("utf-8"))
    return doc["project"]["version"]


def _real_ext_copy(tmp_path: Path) -> Path:
    """A writable copy of the bundled extension with the worker's importScripts deps guaranteed
    present (buildid.js ships but may not be committed yet), so the build id is a genuine digest over
    the real file set regardless of the checkout."""
    dest = tmp_path / "ext"
    shutil.copytree(_EXT_DIR, dest)
    for dep in ("buildid.js", "drivers.js"):
        if not (dest / dep).exists():
            (dest / dep).write_text(f"// {dep}\n", encoding="utf-8")
    return dest


def _app(tmp_path: Path, *, version: str = "9.9.9", ext_dir: Path | None = None) -> BentoApp:
    """A BentoApp over an in-memory store, pointed at a copy of the bundled extension so its build id
    is a genuine digest. The web dir only needs to exist; these tests never touch the shell."""
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("<html></html>", encoding="utf-8")
    ext = ext_dir if ext_dir is not None else _real_ext_copy(tmp_path)
    return BentoApp(Store(":memory:"), web_dir=web, extension_dir=ext, version=version)


def test_extension_manifest_shares_bento_version() -> None:
    pyproject = _pyproject_version()
    manifest = json.loads((_REPO / "extension" / "chrome" / "manifest.json").read_text("utf-8"))["version"]
    assert manifest == pyproject, (
        f"extension/chrome/manifest.json is {manifest}, pyproject.toml is {pyproject}. The extension "
        f"shares Bento's version (it is a [tool.sdlc] version-file); the release moves both together, "
        f"so they must match (a2856)."
    )


def test_package_dunder_shares_bento_version() -> None:
    import bento

    assert bento.__version__ == _pyproject_version(), (
        f"bento.__version__ is {bento.__version__}, pyproject.toml is {_pyproject_version()}; they move "
        f"together in the release commit."
    )


def test_build_id_digest_matches_the_pinned_contract() -> None:
    # The byte scheme is shared with the extension, verified identical in Python and Node. Pin it so a
    # stray change to the digest (and a silent divergence from the extension) is caught at once.
    entries = [("a.js", b"alpha"), ("b.js", b"beta"), ("manifest.json", b"{}")]
    assert _build_id_digest(entries) == "a91237b17ca4"


def test_build_id_digest_matches_the_shared_js_fixture() -> None:
    # The SAME fixture the Node test reads (tests/js/build-id.fixture.json): this is the one place the
    # server's hash and the extension's hash are pinned together. If this and the Node test ever disagree,
    # a deploy would ask an open tab to reload on every check-in forever (a2998).
    fixture = json.loads((Path(__file__).parent / "js" / "build-id.fixture.json").read_bytes())
    entries = [(entry["path"], entry["text"].encode("utf-8")) for entry in fixture["entries"]]
    assert _build_id_digest(entries) == fixture["build_id"]


def test_build_id_digest_sorts_its_input() -> None:
    # The same (path, bytes) set in a different order must digest identically: _build_id_digest sorts
    # by path internally, so the caller need not.
    unsorted = [("manifest.json", b"{}"), ("b.js", b"beta"), ("a.js", b"alpha")]
    assert _build_id_digest(unsorted) == "a91237b17ca4"


def test_ext_build_id_over_the_bundled_extension_is_stable_hex(tmp_path: Path) -> None:
    app = _app(tmp_path)
    build = app._ext_build_id()
    assert len(build) == 12
    assert build == build.lower()
    assert all(c in "0123456789abcdef" for c in build)
    assert app._ext_build_id() == build  # cached, stable across calls


def test_ext_build_id_is_empty_when_a_referenced_file_is_missing(tmp_path: Path) -> None:
    # A file in the set (here the literal buildid.js) that cannot be read yields "" -- the handshake
    # simply does not fire rather than crashing.
    ext = tmp_path / "ext"
    ext.mkdir()
    (ext / "manifest.json").write_text("{}", encoding="utf-8")  # no buildid.js / drivers.js alongside
    app = _app(tmp_path, ext_dir=ext)
    assert app._ext_build_id() == ""


def test_sync_wait_build_handshake_reloads_until_the_build_matches(tmp_path: Path) -> None:
    # On top of the version check, the long-poll tells the extension to reload on every check-in whose
    # reported build id (?b=) disagrees with the served one, until they match -- and NOT one-shot.
    app = _app(tmp_path)
    served = app._ext_build_id()
    assert served  # the bundled extension digests to a real id

    def wait(query: dict[str, list[str]]) -> dict[str, object]:
        app._drain_on_connect = True  # answer at once instead of parking the long-poll
        return json.loads(app._sync_wait(query).body)

    # A wrong reported build -> reload, and it keeps asking (the handshake is not consumed).
    assert wait({"b": ["deadbeefdead"]})["reload"] is True
    assert wait({"b": ["deadbeefdead"]})["reload"] is True
    # The served build -> no reload (versions match, nothing armed).
    assert wait({"b": [served]})["reload"] is False
    # No ?b= -> the build handshake does not force a reload; it falls back to the version logic.
    assert wait({})["reload"] is False
    # The reported build is recorded for diagnostics.
    app._drain_on_connect = True
    app._sync_wait({"b": ["deadbeefdead"]})
    assert app._ext_build == "deadbeefdead"


def test_sync_wait_still_reloads_on_a_version_mismatch(tmp_path: Path) -> None:
    # The existing self-update is unchanged: a reported version other than the served one still forces a
    # reload, independent of the build handshake.
    app = _app(tmp_path, version="9.9.9")
    app._drain_on_connect = True
    data = json.loads(app._sync_wait({"v": ["0.0.1"]}).body)
    assert data["reload"] is True
