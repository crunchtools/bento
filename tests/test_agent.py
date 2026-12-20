# SPDX-License-Identifier: AGPL-3.0-or-later
from datetime import datetime

import pytest

from bento.agent import ClaudeDrafter, build_drafter, parse_output, render_thread
from bento.config import ModelConfig

from ._draft_fakes import fetched, thread_of

EARLIER = datetime.fromisoformat("2026-01-01T00:00:00+00:00")
LATER = datetime.fromisoformat("2026-02-01T00:00:00+00:00")


def test_parse_output_splits_sections():
    out = parse_output("SUMMARY: they want the deck\nREPLY:\nHere you go.\n\nScott")
    assert out.summary == "they want the deck"
    assert out.reply == "Here you go.\n\nScott"


def test_parse_output_fallback_without_markers():
    out = parse_output("Just a bare reply with no markers.")
    assert out.summary == ""
    assert out.reply == "Just a bare reply with no markers."


def test_parse_output_reply_only():
    out = parse_output("REPLY:\nbody only")
    assert out.summary == ""
    assert out.reply == "body only"


def test_render_thread_latest_full_earlier_truncated():
    early = fetched(
        "m1",
        thread="t1",
        sender="a@x.com",
        sender_name="Ann",
        body="x" * 500,
        when=EARLIER,
    )
    late = fetched(
        "m2",
        thread="t1",
        sender="b@x.com",
        sender_name="Bob",
        subject="Re: Plans",
        body="This is the latest message in full.",
        when=LATER,
    )
    rendered = render_thread(thread_of(early, late))
    assert "Subject: Re: Plans" in rendered
    assert "[earlier] Ann:" in rendered
    assert "This is the latest message in full." in rendered
    assert "Latest message from Bob <b@x.com>:" in rendered
    # The earlier message is truncated to 300 chars, so the full 500 never appears.
    assert "x" * 500 not in rendered


class _Block:
    def __init__(self, text):
        self.type = "text"
        self.text = text


class _Message:
    def __init__(self, blocks):
        self.content = blocks


class _Messages:
    def __init__(self):
        self.last_kwargs = None

    def create(self, **kwargs):
        self.last_kwargs = kwargs
        return _Message([_Block("SUMMARY: s\nREPLY:\nDrafted reply.")])


class _FakeAnthropic:
    def __init__(self):
        self.messages = _Messages()


def test_claude_drafter_calls_model_and_parses():
    fake = _FakeAnthropic()
    drafter = ClaudeDrafter(fake, "claude-x", max_tokens=321)
    result = drafter.draft(thread_of(fetched("m1", body="Need help?")), "warm", "owner@example.com")
    assert result.summary == "s"
    assert result.reply == "Drafted reply."
    assert fake.messages.last_kwargs["model"] == "claude-x"
    assert fake.messages.last_kwargs["max_tokens"] == 321
    assert "warm" in fake.messages.last_kwargs["system"]
    assert fake.messages.last_kwargs["messages"][0]["role"] == "user"


# --- build_drafter backend selection ----------------------------------------


def test_build_drafter_selects_vertex(monkeypatch):
    created = {}

    class _FakeVertex:
        def __init__(self, project_id, region):
            created["args"] = (project_id, region)

    monkeypatch.setattr("bento.agent.AnthropicVertex", _FakeVertex)
    drafter = build_drafter(
        ModelConfig(backend="vertex", vertex_project="proj-1", vertex_region="us-east5", model="m")
    )
    assert isinstance(drafter, ClaudeDrafter)
    assert created["args"] == ("proj-1", "us-east5")
    assert drafter._model == "m"


def test_build_drafter_selects_anthropic(monkeypatch, tmp_path):
    key = tmp_path / "k"
    key.write_text("sk-ant-xyz\n")
    created = {}

    class _FakeAnthropicClient:
        def __init__(self, api_key):
            created["api_key"] = api_key

    monkeypatch.setattr("bento.agent.Anthropic", _FakeAnthropicClient)
    build_drafter(ModelConfig(backend="anthropic", anthropic_api_key_file=str(key)))
    assert created["api_key"] == "sk-ant-xyz"


def test_build_drafter_unknown_backend_raises():
    with pytest.raises(ValueError, match="unknown model backend"):
        build_drafter(ModelConfig(backend="telepathy"))
