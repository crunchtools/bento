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
import tomllib
from pathlib import Path

_REPO = Path(__file__).resolve().parent.parent


def _pyproject_version() -> str:
    doc = tomllib.loads((_REPO / "pyproject.toml").read_text("utf-8"))
    return doc["project"]["version"]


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
