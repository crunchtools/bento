# SPDX-License-Identifier: AGPL-3.0-or-later
"""B9: a platform's own phrase search lists its hits even when Bento holds only their preview.

Gmail matches a phrase on the full message body. For a message older than Bento's window, the
search-results scrape carries only a snippet, so Bento stores the hit preview-only (empty body)
until a later body backfill. Its local FTS then can't re-match a phrase buried deep in the body --
but the platform already vouched the phrase is in it, so the hit must list regardless.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from bento.eml import IngestMessage
from bento.store import Store
from bento.webserver import BentoApp

_ACCOUNT = "you@example.com"
# The phrase lives ONLY deep in the old body Gmail matched -- never in the subject or the preview Bento keeps.
_DEEP_PHRASE = "polar vortex contingency"


@pytest.fixture
def app(tmp_path: Path) -> BentoApp:
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("<html><body>Bento</body></html>", encoding="utf-8")
    (web / "app.js").write_text("// bento", encoding="utf-8")
    ext = tmp_path / "ext"
    ext.mkdir()
    (ext / "manifest.json").write_text("{}", encoding="utf-8")
    store = Store(":memory:")
    store.upsert_account("gmail", _ACCOUNT)
    store.update_account(store.get_account(_ACCOUNT).id, status="approved", enabled=True)
    return BentoApp(store, web_dir=web, extension_dir=ext, version="9.9.9")


def _search_ingest(app: BentoApp, query: str, messages: list[dict]) -> int:
    """Ingest a batch the way the worker posts a platform phrase search: view "search", the phrase along."""
    body = json.dumps({"account": _ACCOUNT, "messages": messages, "view": "search", "search_query": query}).encode()
    return app.handle("POST", "/api/ingest", None, body).status


def test_platform_search_hit_lists_even_when_only_its_preview_is_stored(app: BentoApp) -> None:
    if not app._store._fts:
        pytest.skip("text search needs FTS5, absent in this build")
    # The hit as the search-results scrape hands it over: a preview snippet and NO body (gmailRow sends
    # body_text ""). Neither the subject nor the preview holds the phrase -- only the unfetched body does.
    status = _search_ingest(
        app,
        _DEEP_PHRASE,
        [
            {
                "from_name": "Ops",
                "from_address": "ops@example.com",
                "subject": "Winter plan",
                "snippet": "A note from the 2011 winter planning thread.",
                "body_text": "",
                "source_message_id": "deep1",
                "source_thread_id": "TD",
            }
        ],
    )
    assert status == 200
    data = json.loads(app.handle("GET", "/api/threads?q=" + _DEEP_PHRASE.replace(" ", "%20"), None, b"").body)
    assert data["search"] is True
    subjects = [t["subject"] for t in data["threads"]]
    # Fails on 7a643b8: the preview-only row's stored text lacks the phrase, so local FTS never lists it.
    assert "Winter plan" in subjects


def test_a_non_search_batch_records_no_hits(app: BentoApp) -> None:
    # The same preview-only row ingested from an ordinary view is NOT a vouched hit: nothing records it,
    # so a phrase it doesn't actually contain must not list it (the recording is scoped to real searches).
    if not app._store._fts:
        pytest.skip("text search needs FTS5, absent in this build")
    body = json.dumps(
        {
            "account": _ACCOUNT,
            "view": "all",
            "messages": [
                {
                    "from_address": "ops@example.com",
                    "subject": "Winter plan",
                    "snippet": "A note from the winter planning thread.",
                    "body_text": "",
                    "source_message_id": "deep2",
                    "source_thread_id": "TE",
                }
            ],
        }
    ).encode()
    assert app.handle("POST", "/api/ingest", None, body).status == 200
    data = json.loads(app.handle("GET", "/api/threads?q=" + _DEEP_PHRASE.replace(" ", "%20"), None, b"").body)
    assert [t["subject"] for t in data["threads"]] == []


def test_search_hits_are_bounded_to_recent_queries() -> None:
    # The hit table is transient UI state: re-running a search re-fills it, so only the most recent few
    # phrases are kept. Recording many distinct phrases evicts the oldest rather than growing unbounded.
    from bento.store.messages import _MAX_SEARCH_HIT_QUERIES

    store = Store(":memory:")
    try:
        for n in range(_MAX_SEARCH_HIT_QUERIES + 10):
            msg = IngestMessage(
                source="gmail",
                source_message_id=f"m{n}",
                source_thread_id=f"t{n}",
                subject=f"Subject {n}",
                from_address="sender@example.com",
                snippet="preview",
            )
            store.upsert_messages(_ACCOUNT, [msg], search_query=f"phrase number {n}")
        kept = store._conn.execute("SELECT COUNT(DISTINCT query) FROM search_hits").fetchone()[0]
        assert kept == _MAX_SEARCH_HIT_QUERIES
        # The earliest phrase is gone; the latest is kept.
        present = {str(r[0]) for r in store._conn.execute("SELECT DISTINCT query FROM search_hits")}
        assert "phrase number 0" not in present
        assert f"phrase number {_MAX_SEARCH_HIT_QUERIES + 9}" in present
    finally:
        store.close()
