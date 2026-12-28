# SPDX-License-Identifier: AGPL-3.0-or-later
"""The privacy-critical provider routing: @redhat.com never reaches OpenRouter.

Every test monkeypatches the two provider-call functions so NOTHING hits the network; each records
which provider it was asked for and returns a marker string. The point under test is
``summarize._generate``'s fail-closed routing (via ``models.provider_for`` / ``is_personal``):
a personal (allowlisted) account only ever reaches OpenRouter, everything else only ever Vertex,
and a classifier/branch disagreement yields "" rather than the wrong provider.
"""

from __future__ import annotations

from typing import Any

import pytest

from bento import summarize

PERSONAL = "alice@example.com"
REDHAT = "worker@example.com"
OTHER = "user@example.com"

# Settings whose allowlist makes PERSONAL the only OpenRouter account; everything else is Vertex.
SETTINGS: dict[str, Any] = {"openrouter_accounts": [PERSONAL]}


@pytest.fixture
def record_providers(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Replace both provider calls with recorders. Returns the list of providers actually invoked."""
    called: list[str] = []

    def fake_vertex(*_a: Any, **_k: Any) -> str:
        called.append("vertex")
        return "VERTEX_OUTPUT"

    def fake_openrouter(*_a: Any, **_k: Any) -> str:
        called.append("openrouter")
        return "OPENROUTER_OUTPUT"

    monkeypatch.setattr(summarize, "_vertex_generate", fake_vertex)
    monkeypatch.setattr(summarize, "_openrouter_generate", fake_openrouter)
    return called


def test_redhat_account_routes_to_vertex_never_openrouter(record_providers: list[str]) -> None:
    out = summarize.summarize_message(SETTINGS, REDHAT, "Subject", "a Red Hat body")
    assert out == "VERTEX_OUTPUT"
    assert record_providers == ["vertex"]
    assert "openrouter" not in record_providers


def test_personal_allowlisted_account_routes_to_openrouter(record_providers: list[str]) -> None:
    out = summarize.summarize_message(SETTINGS, PERSONAL, "Subject", "a personal body")
    assert out == "OPENROUTER_OUTPUT"
    assert record_providers == ["openrouter"]


def test_unknown_account_routes_to_vertex(record_providers: list[str]) -> None:
    out = summarize.summarize_message(SETTINGS, OTHER, "Subject", "some body")
    assert out == "VERTEX_OUTPUT"
    assert record_providers == ["vertex"]


def test_generate_routes_via_account_for_each_role(record_providers: list[str]) -> None:
    # draft_reply uses the 'drafter' role but the same router; a Red Hat draft stays on Vertex.
    out = summarize.draft_reply(SETTINGS, REDHAT, "reply", "Subject", "thread body")
    assert out == "VERTEX_OUTPUT"
    assert record_providers == ["vertex"]


def test_failclosed_provider_says_openrouter_but_not_personal_returns_empty(
    record_providers: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    """If provider_for says 'openrouter' yet is_personal is False (a misconfiguration), _generate
    must return "" and call NEITHER provider -- never leak to OpenRouter."""
    # Patch the names _generate imports lazily from .models.
    from bento import models

    monkeypatch.setattr(models, "provider_for", lambda *_a, **_k: "openrouter")
    monkeypatch.setattr(models, "is_personal", lambda *_a, **_k: False)
    out = summarize.summarize_message(SETTINGS, REDHAT, "Subject", "body")
    assert out == ""
    assert record_providers == []


def test_failclosed_provider_says_vertex_but_is_personal_returns_empty(
    record_providers: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    """If provider_for says 'vertex' yet is_personal is True, _generate must return "" and call
    NEITHER provider -- never summarise a personal account on Vertex."""
    from bento import models

    monkeypatch.setattr(models, "provider_for", lambda *_a, **_k: "vertex")
    monkeypatch.setattr(models, "is_personal", lambda *_a, **_k: True)
    out = summarize.summarize_message(SETTINGS, PERSONAL, "Subject", "body")
    assert out == ""
    assert record_providers == []


def test_openrouter_generate_returns_empty_without_key(monkeypatch: pytest.MonkeyPatch) -> None:
    """_openrouter_generate with no configured key returns "" and makes no HTTP call -- so a
    personal account with no key gets NO AI (and, per the router, never a Vertex fallback)."""
    from bento import models

    monkeypatch.setattr(models, "read_openrouter_key", lambda *_a, **_k: "")

    def explode(*_a: Any, **_k: Any) -> Any:  # pragma: no cover - must never be reached
        raise AssertionError("no network call expected when the key is missing")

    monkeypatch.setattr(summarize.urllib.request, "urlopen", explode)
    out = summarize._openrouter_generate(SETTINGS, "summarizer", "sys", "user", 100)
    assert out == ""


def test_personal_with_no_key_gets_no_ai_and_never_vertex(monkeypatch: pytest.MonkeyPatch) -> None:
    """End to end: a personal account with no OpenRouter key yields "" and never touches Vertex."""
    from bento import models

    monkeypatch.setattr(models, "read_openrouter_key", lambda *_a, **_k: "")

    def no_vertex(*_a: Any, **_k: Any) -> str:  # pragma: no cover - must never be reached
        raise AssertionError("personal account must never reach Vertex")

    monkeypatch.setattr(summarize, "_vertex_generate", no_vertex)

    def explode(*_a: Any, **_k: Any) -> Any:  # pragma: no cover
        raise AssertionError("no network call expected")

    monkeypatch.setattr(summarize.urllib.request, "urlopen", explode)
    out = summarize.summarize_message(SETTINGS, PERSONAL, "Subject", "body")
    assert out == ""
