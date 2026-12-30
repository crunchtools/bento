# SPDX-License-Identifier: AGPL-3.0-or-later
"""Provider classifier and model discovery. Every network path is mocked -- no egress -- and the
contract under test is that failures DEGRADE (fall back / report no_access) rather than raise.
"""

from __future__ import annotations

import io
import json
import urllib.error
from collections.abc import Callable
from typing import Any
from unittest.mock import Mock

import pytest

from bento import models

PERSONAL = "alice@example.com"
REDHAT = "worker@example.com"
OTHER = "user@example.com"
# A fake ADC access-token value; named so it reads as test data, not a credential.
_FAKE_ADC_VALUE = "fake-adc-value"


class _FakeResponse:
    """A minimal context-manager stand-in for urlopen's return."""

    def __init__(self, payload: Any) -> None:
        self._raw = json.dumps(payload).encode("utf-8")

    def __enter__(self) -> io.BytesIO:
        return io.BytesIO(self._raw)

    def __exit__(self, *_exc: object) -> None:
        return None


def _fake_urlopen(payload: Any) -> Callable[..., _FakeResponse]:
    def opener(*_a: Any, **_k: Any) -> _FakeResponse:
        return _FakeResponse(payload)

    return opener


def _raising_urlopen(*_a: Any, **_k: Any) -> Any:
    raise urllib.error.URLError("no network")


# ---- provider classifier ---------------------------------------------------------------------


def test_is_personal_only_for_allowlisted() -> None:
    settings = {"openrouter_accounts": [PERSONAL]}
    assert models.is_personal(PERSONAL, settings) is True
    assert models.is_personal(PERSONAL.upper(), settings) is True  # case-insensitive
    assert models.is_personal(REDHAT, settings) is False
    assert models.is_personal(OTHER, settings) is False


def test_empty_allowlist_means_all_vertex() -> None:
    settings = {"openrouter_accounts": []}
    assert models.is_personal(PERSONAL, settings) is False
    assert models.personal_accounts(settings) == set()


def test_missing_allowlist_falls_back_closed() -> None:
    # No key at all -> the built-in default (empty) -> everything is Vertex.
    assert models.is_personal(PERSONAL, {}) is False


def test_provider_for_routes_personal_and_default() -> None:
    settings = {"openrouter_accounts": [PERSONAL]}
    assert models.provider_for(PERSONAL, settings) == "openrouter"
    assert models.provider_for(REDHAT, settings) == "vertex"
    assert models.provider_for(OTHER, settings) == "vertex"
    assert models.provider_for("", settings) == "vertex"


# ---- OpenRouter model listing ----------------------------------------------------------------


def test_list_openrouter_models_parses_and_filters(monkeypatch: pytest.MonkeyPatch) -> None:
    payload = {
        "data": [
            {
                "id": "anthropic/claude-haiku-5.5",
                "name": "Claude Haiku 5.5",
                "pricing": {"prompt": "0.0000008", "completion": "0.000004"},
                "architecture": {"output_modalities": ["text"]},
            },
            {
                "id": "google/gemini-2.5-flash",
                "name": "Gemini 2.5 Flash",
                "pricing": {"prompt": "0.000003", "completion": "0.000009"},
            },
            {"id": "openai/gpt-4o", "name": "GPT-4o"},  # non-Anthropic/Gemini -> dropped
            {
                "id": "google/gemini-image",
                "name": "Gemini Image",
                "architecture": {"output_modalities": ["image"]},  # image-only -> dropped
            },
        ]
    }
    monkeypatch.setattr(models, "read_openrouter_key", lambda *_a, **_k: "fake-key-xyz")
    monkeypatch.setattr(models.urllib.request, "urlopen", _fake_urlopen(payload))
    out = models.list_openrouter_models(recheck=True)
    ids = [m["id"] for m in out]
    assert ids == ["anthropic/claude-haiku-5.5", "google/gemini-2.5-flash"]  # sorted, filtered
    haiku = out[0]
    assert haiku["status"] == "available"  # key present
    assert haiku["prompt_price"] == pytest.approx(0.8)  # per-million conversion
    assert haiku["tier"] == "$"


def test_list_openrouter_models_marks_no_access_without_key(monkeypatch: pytest.MonkeyPatch) -> None:
    payload = {"data": [{"id": "anthropic/claude-haiku-5.5", "name": "H"}]}
    monkeypatch.setattr(models, "read_openrouter_key", lambda *_a, **_k: "")
    monkeypatch.setattr(models.urllib.request, "urlopen", _fake_urlopen(payload))
    out = models.list_openrouter_models(recheck=True)
    assert out and out[0]["status"] == "no_access"


def test_list_openrouter_models_degrades_on_network_error(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(models, "read_openrouter_key", lambda *_a, **_k: "fake-key-xyz")
    monkeypatch.setattr(models.urllib.request, "urlopen", _raising_urlopen)
    out = models.list_openrouter_models(recheck=True)  # must not raise
    assert out == []


# ---- Vertex ADC token ------------------------------------------------------------------------


def test_adc_token_success(monkeypatch: pytest.MonkeyPatch) -> None:
    import google.auth
    import google.auth.transport.requests as gatr

    class _Creds:
        token = _FAKE_ADC_VALUE

        def refresh(self, _request: object) -> None:
            return None

    monkeypatch.setattr(google.auth, "default", lambda *_a, **_k: (_Creds(), "proj"))
    monkeypatch.setattr(gatr, "Request", object)
    assert models._adc_token() == _FAKE_ADC_VALUE


def test_adc_token_degrades_to_empty_on_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    import google.auth

    def boom(*_a: object, **_k: object) -> Any:
        raise RuntimeError("no ADC mounted")

    monkeypatch.setattr(google.auth, "default", boom)
    assert models._adc_token() == ""  # degrades, never raises


# ---- Vertex candidate listing ----------------------------------------------------------------


def test_list_candidate_models_merges_listing_and_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    payload = {
        "publisherModels": [
            {"name": "publishers/anthropic/models/claude-sonnet-9-9"},
            {"name": "publishers/anthropic/models/claude-haiku-5-5"},  # dup of a fallback id
        ]
    }
    monkeypatch.setattr(models, "_adc_token", lambda: "fake-token-xyz")
    monkeypatch.setattr(models.urllib.request, "urlopen", _fake_urlopen(payload))
    out = models.list_candidate_models("proj", "us-east5")
    assert "claude-sonnet-9-9" in out  # the listed id
    assert out.count("claude-haiku-5-5") == 1  # deduped against fallback
    for fb in models.CANDIDATE_FALLBACK:
        assert fb in out  # fallback always merged in


def test_list_candidate_models_degrades_to_fallback_on_error(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(models, "_adc_token", lambda: "fake-token-xyz")
    monkeypatch.setattr(models.urllib.request, "urlopen", _raising_urlopen)
    out = models.list_candidate_models("proj", "us-east5")  # must not raise
    assert set(out) == set(models.CANDIDATE_FALLBACK)


def test_list_candidate_models_no_token_uses_fallback_only(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(models, "_adc_token", lambda: "")

    def no_http(*_a: Any, **_k: Any) -> Any:  # pragma: no cover - must not be reached
        raise AssertionError("no listing call expected without a token")

    monkeypatch.setattr(models.urllib.request, "urlopen", no_http)
    out = models.list_candidate_models("proj", "global")
    assert set(out) == set(models.CANDIDATE_FALLBACK)


# ---- Vertex probe ----------------------------------------------------------------------------


def _fake_vertex_client(*, count_ok: bool, access_error: bool) -> Mock:
    """A stand-in AnthropicVertex whose messages.count_tokens / .create return or raise to match the
    probe outcome under test. Mock side effects keep the behaviour declarative -- no hand-written
    conditional fakes."""
    messages = Mock()
    if count_ok:
        messages.count_tokens.return_value = object()
    else:
        messages.count_tokens.side_effect = RuntimeError(
            "404 not_found" if access_error else "count_tokens unsupported"
        )
    if access_error:
        messages.create.side_effect = RuntimeError("permission denied")
    else:
        messages.create.return_value = object()
    client = Mock()
    client.messages = messages
    return client


def _patch_vertex(monkeypatch: pytest.MonkeyPatch, *, count_ok: bool, access_error: bool) -> None:
    import anthropic

    def factory(*_a: Any, **_k: Any) -> Mock:
        return _fake_vertex_client(count_ok=count_ok, access_error=access_error)

    monkeypatch.setattr(anthropic, "AnthropicVertex", factory)


def test_probe_model_available_via_count_tokens(monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_vertex(monkeypatch, count_ok=True, access_error=False)
    assert models.probe_model("proj", "us-east5", "claude-haiku-5-5") == "available"


def test_probe_model_no_access_on_404(monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_vertex(monkeypatch, count_ok=False, access_error=True)
    assert models.probe_model("proj", "us-east5", "claude-sonnet-5-5") == "no_access"


def test_probe_model_falls_back_to_create_when_count_unsupported(monkeypatch: pytest.MonkeyPatch) -> None:
    # count_tokens raises a non-access error -> fall through to create, which succeeds -> available.
    _patch_vertex(monkeypatch, count_ok=False, access_error=False)
    assert models.probe_model("proj", "us-east5", "claude-haiku-5-5") == "available"


def test_probe_model_no_access_when_client_build_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    import anthropic

    def boom(*_a: Any, **_k: Any) -> Any:
        raise RuntimeError("bad project")

    monkeypatch.setattr(anthropic, "AnthropicVertex", boom)
    assert models.probe_model("proj", "us-east5", "claude-haiku-5-5") == "no_access"


@pytest.mark.parametrize("account", ["linkedin", " LinkedIn "])
def test_linkedin_chats_are_personal_and_never_reach_the_work_provider(account: str) -> None:
    assert models.is_personal(account, {}) is True
    assert models.provider_for(account, {}) == models.provider_for("messenger", {})
    assert models.provider_for(account, {}) != models.provider_for(REDHAT, {})
