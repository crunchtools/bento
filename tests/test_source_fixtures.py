# SPDX-License-Identifier: AGPL-3.0-or-later
"""The JS tests mirror each source's declaration (``SourceDescriptor.to_api()``) so the web code
can be unit-tested under node without a server. That mirror used to be hand-written object literals
in ``tests/js/app.test.js`` / ``tests/js/compose.test.js`` and drifted silently from the real
descriptors (e.g. LinkedIn's fixture said ``label: "n/a"`` long after a2852 made it ``bento``).

Now there is ONE source of truth: ``tests/js/sources.api.json``, generated from ``SOURCES`` here and
loaded by the JS tests. This test fails the moment a descriptor changes without the file being
regenerated, so the mirror can never drift again. Regenerate with::

    uv run python -m tests.test_source_fixtures
"""

from __future__ import annotations

import json
from pathlib import Path

from bento.sources import KNOWN_SOURCES, SOURCES

#: The committed mirror the JS tests read (``require("./sources.api.json")``).
SOURCES_API_PATH = Path(__file__).parent / "js" / "sources.api.json"


def build_sources_api() -> dict[str, object]:
    """Every known source's ``to_api()`` shape, keyed by id — exactly what ``GET /api/sources``
    serves and what the web reads per source."""
    return {sid: SOURCES[sid].to_api() for sid in KNOWN_SOURCES}


def _canonical(api: dict[str, object]) -> str:
    """The on-disk form: stable key order and indentation so a drift shows as a readable diff."""
    return json.dumps(api, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def test_sources_api_json_is_current() -> None:
    want = _canonical(build_sources_api())
    got = SOURCES_API_PATH.read_text(encoding="utf-8")
    assert got == want, (
        f"{SOURCES_API_PATH.name} is stale: a source descriptor changed but the JS mirror was not "
        "regenerated. Run `uv run python -m tests.test_source_fixtures` and commit the result."
    )


if __name__ == "__main__":
    SOURCES_API_PATH.write_text(_canonical(build_sources_api()), encoding="utf-8")
    print(f"wrote {SOURCES_API_PATH}")
