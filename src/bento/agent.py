# SPDX-License-Identifier: AGPL-3.0-or-later
"""The agent runner -- summarise a thread and draft a reply in the user's voice.

This is the one part that calls Claude. The default path is the user's own Vertex
project via Application Default Credentials (no API key); the fallback is the
Anthropic API with a key (DESIGN.md §4.2). Either way the model does one thing:
read the thread and return draft *text*. It holds no mailbox credential and never
sends -- the mail backend writes the draft, and a human sends it (constitution A2).

Phase 1 is summarise -> draft. Research (memory, MCP context) is Phase 2/5; the
interface already returns a summary so that growth is additive.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Protocol

from anthropic import Anthropic, AnthropicVertex

from .config import ModelConfig
from .mail import Thread

# Keep the prompt bounded: a long quoted history adds cost without changing a reply.
_MAX_BODY_CHARS = 6000
# Cap how much earlier-message context the prompt carries, so a long thread cannot
# produce an unbounded prompt: how many prior messages, and chars per snippet.
_MAX_EARLIER_MESSAGES = 20
_EARLIER_SNIPPET_CHARS = 300

_SYSTEM = """You are Bento, an assistant that pre-writes email replies for {owner} to \
review. You never send mail; a human reviews and sends every draft, so write a \
complete reply ready to send as-is.

Write in this voice: {voice}.

Rules:
- Reply only to the latest message; do not summarise the whole thread back to them.
- Be specific and brief. No filler, no "I hope this email finds you well".
- Do not invent facts, commitments, dates, or numbers you were not given. If a point \
needs information you do not have, write a natural placeholder in [square brackets].
- Write the body only: no subject line, and no signature (Gmail adds the signature).

Output exactly these two sections and nothing else:
SUMMARY: <one sentence: what the sender wants and what a reply must do>
REPLY:
<the draft reply body>"""


@dataclass(frozen=True)
class DraftResult:
    """A drafted reply: the model's one-line summary and the reply body text."""

    summary: str
    reply: str


class Drafter(Protocol):
    """Anything that reads a thread and returns draft reply text (a real model, a fake)."""

    def draft(self, thread: Thread, voice: str, owner: str) -> DraftResult:
        """Summarise ``thread`` and return a reply drafted in ``voice`` for ``owner``."""
        ...


def render_thread(thread: Thread) -> str:
    """Render a thread for the model: context oldest-first, latest message in full."""
    msgs = thread.sorted_messages
    latest = msgs[-1]
    lines = [f"Subject: {latest.subject}", ""]
    # Oldest-first context, but only the most recent N earlier messages so a long
    # thread cannot blow up the prompt.
    earlier = msgs[:-1][-_MAX_EARLIER_MESSAGES:]
    for m in earlier:
        who = m.sender_name or m.sender
        snippet = m.body.strip().replace("\n", " ")
        lines.append(f"[earlier] {who}: {snippet[:_EARLIER_SNIPPET_CHARS]}")
    if earlier:
        lines.append("")
    who = latest.sender_name or latest.sender
    lines.append(f"Latest message from {who} <{latest.sender}>:")
    lines.append(latest.body.strip()[:_MAX_BODY_CHARS])
    return "\n".join(lines)


def parse_output(text: str) -> DraftResult:
    """Split the model's ``SUMMARY:`` / ``REPLY:`` sections, tolerating drift."""
    summary = ""
    reply = text.strip()
    lower = text.lower()
    reply_at = lower.find("reply:")
    if reply_at != -1:
        head = text[:reply_at]
        reply = text[reply_at + len("reply:") :].strip()
        sum_at = head.lower().find("summary:")
        if sum_at != -1:
            summary = head[sum_at + len("summary:") :].strip()
    return DraftResult(summary=summary, reply=reply)


class ClaudeDrafter:
    """Drives a Claude Messages client. The transport is injected, so the Vertex and
    Anthropic backends share one agent loop and tests use a fake client."""

    def __init__(self, client: Any, model: str, *, max_tokens: int = 1024) -> None:
        self._client = client
        self._model = model
        self._max_tokens = max_tokens

    def draft(self, thread: Thread, voice: str, owner: str) -> DraftResult:
        """Call the model on the rendered thread and parse out the summary and reply."""
        system = _SYSTEM.format(owner=owner, voice=voice)
        message = self._client.messages.create(
            model=self._model,
            max_tokens=self._max_tokens,
            system=system,
            messages=[{"role": "user", "content": render_thread(thread)}],
        )
        text = "".join(
            block.text for block in message.content if getattr(block, "type", "") == "text"
        )
        return parse_output(text)


def build_drafter(config: ModelConfig) -> ClaudeDrafter:
    """Construct the configured model backend: Claude on the user's own Vertex via
    ADC (no API key), or the Anthropic API with a key."""
    if config.backend == "vertex":
        client: Any = AnthropicVertex(
            project_id=config.resolve_vertex_project(),
            region=config.vertex_region,
        )
    elif config.backend == "anthropic":
        client = Anthropic(api_key=config.resolve_anthropic_key())
    else:
        raise ValueError(f"unknown model backend: {config.backend!r}")
    return ClaudeDrafter(client, config.model, max_tokens=config.max_tokens)
