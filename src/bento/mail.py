# SPDX-License-Identifier: AGPL-3.0-or-later
"""The mail backend -- Bento's view of Gmail, and the only thing that writes to it.

Phase 1 reaches Gmail through an MCP gateway that already holds the credentials
(DESIGN.md §4.1): Bento calls the gateway's Gmail tools rather than minting its own
OAuth client. The gateway speaks MCP over streamable HTTP, so this module carries a
small JSON-RPC client (no heavyweight SDK, so the shipped image stays minimal) and a
parser for the gateway's text tool output.

The split that matters for the constitution's A2 line survives here: the model (in
``agent``) only produces draft *text*; it never holds a gateway credential. This
module is the one that reads threads, writes the draft, and applies the label.

The gateway's Gmail tools return human-formatted text, not JSON, so the parsing is
deliberate and tested against captured real output. ``get_gmail_thread_content`` is
unreliable on some profiles (it 404s where message reads succeed), so a thread is
assembled from its individual messages, which always read.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from typing import Any, Protocol

import httpx

from .labels import Label
from .message import Message

_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")
_ANGLE_RE = re.compile(r"<([^>]+)>")

# The MCP spec revision this client speaks (a protocol identifier, not a date).
_MCP_PROTOCOL_VERSION = "2025-06-18"


class MailError(Exception):
    """A gateway call failed, or returned a tool-level error."""


# --------------------------------------------------------------------------- #
# The data Bento reads out of Gmail.
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class Hit:
    """One search result: the ids needed to fetch and to thread a reply."""

    message_id: str
    thread_id: str


@dataclass(frozen=True)
class FetchedMessage:
    """A Gmail message with the headers *and* the body the drafter needs.

    Unlike the header-only ``Message`` the triage core classifies from, the drafter
    must read the body to summarise and reply. ``projection`` reduces this back to a
    ``Message`` for the rule engine and the recipient gate, which never see the body.
    """

    id: str
    thread_id: str
    subject: str = ""
    sender: str = ""  # bare, lower-cased address
    sender_name: str = ""
    to: tuple[str, ...] = ()
    cc: tuple[str, ...] = ()
    date: datetime | None = None
    rfc_message_id: str = ""  # the RFC 5322 Message-ID header, for In-Reply-To
    list_id: str | None = None
    precedence: str | None = None
    has_list_unsubscribe: bool = False
    body: str = ""

    def projection(self) -> Message:
        """The header-only view the deterministic triage layers classify from."""
        return Message(
            id=self.id,
            thread_id=self.thread_id,
            sender=self.sender,
            to=self.to,
            cc=self.cc,
            subject=self.subject,
            list_id=self.list_id,
            precedence=self.precedence,
            has_list_unsubscribe=self.has_list_unsubscribe,
            in_inbox=True,
            labels=frozenset(),
        )


@dataclass
class Thread:
    """A conversation, assembled from the messages Bento could read for it."""

    thread_id: str
    messages: list[FetchedMessage] = field(default_factory=list)

    @property
    def sorted_messages(self) -> list[FetchedMessage]:
        """Oldest to newest; messages with no parseable date sort last-known-order."""
        epoch = datetime.fromtimestamp(0, tz=UTC)
        return sorted(self.messages, key=lambda m: m.date or epoch)

    @property
    def latest(self) -> FetchedMessage:
        return self.sorted_messages[-1]

    @property
    def subject(self) -> str:
        return self.latest.subject


@dataclass(frozen=True)
class DraftSpec:
    """Everything needed to write one reply draft on a thread."""

    thread_id: str
    to: str
    subject: str
    body: str
    in_reply_to: str = ""


# --------------------------------------------------------------------------- #
# Parsers for the gateway's text tool output.
# --------------------------------------------------------------------------- #


def _bare_address(value: str) -> tuple[str, str]:
    """Return (bare_lower_address, display_name) from a ``Name <a@b>`` header value."""
    angle = _ANGLE_RE.search(value)
    if angle and "@" in angle.group(1):
        addr = angle.group(1).strip().lower()
        name = value[: angle.start()].strip().strip('"').strip()
        return addr, name
    m = _EMAIL_RE.search(value)
    return (m.group(0).lower() if m else value.strip().lower()), ""


def _addresses(value: str) -> tuple[str, ...]:
    """All bare, lower-cased addresses in a To:/Cc: header value, in order."""
    seen: list[str] = []
    for m in _EMAIL_RE.finditer(value):
        addr = m.group(0).lower()
        if addr not in seen:
            seen.append(addr)
    return tuple(seen)


def parse_search(text: str) -> list[Hit]:
    """Parse ``search_gmail_messages`` formatted output into message/thread ids.

    The tool emits ``Message ID: X`` then ``Thread ID: Y`` per result, in order, so
    the two id streams zip together. An empty search yields no hits.
    """
    msg_ids = re.findall(r"Message ID:\s*([A-Za-z0-9]+)", text)
    thread_ids = re.findall(r"Thread ID:\s*([A-Za-z0-9]+)", text)
    hits: list[Hit] = []
    for mid, tid in zip(msg_ids, thread_ids, strict=False):
        hits.append(Hit(message_id=mid, thread_id=tid))
    return hits


def _parse_message_block(block: str, fallback_id: str = "") -> FetchedMessage:
    lines = block.splitlines()
    headers: dict[str, str] = {}
    body_lines: list[str] = []
    gmail_id = fallback_id
    in_body = False
    for raw in lines:
        if in_body:
            body_lines.append(raw)
            continue
        line = raw.rstrip("\r")
        if line.strip() == "--- BODY ---":
            in_body = True
            continue
        if line.startswith("Message ID:"):
            gmail_id = line.split(":", 1)[1].strip()
            continue
        m = re.match(r"^([A-Za-z][A-Za-z0-9\-]*):\s*(.*)$", line)
        if m:
            key = m.group(1).lower()
            # keep the first occurrence of each header
            headers.setdefault(key, m.group(2).strip())

    body = "\n".join(body_lines).strip()
    # Strip a trailing block separator left by splitting a multi-message batch.
    body = re.sub(r"\n?-{3,}\s*$", "", body).rstrip()

    sender, sender_name = _bare_address(headers.get("from", ""))
    date = None
    if headers.get("date"):
        try:
            date = parsedate_to_datetime(headers["date"])
        except (TypeError, ValueError):
            date = None
    precedence = headers.get("precedence")
    return FetchedMessage(
        id=gmail_id,
        thread_id="",  # filled in by the caller, which knows the search mapping
        subject=headers.get("subject", ""),
        sender=sender,
        sender_name=sender_name,
        to=_addresses(headers.get("to", "")),
        cc=_addresses(headers.get("cc", "")),
        date=date,
        rfc_message_id=headers.get("message-id", ""),
        list_id=headers.get("list-id"),
        precedence=precedence.lower() if precedence else None,
        has_list_unsubscribe="list-unsubscribe" in headers,
        body=body,
    )


def parse_messages(text: str) -> list[FetchedMessage]:
    """Parse ``get_gmail_messages_content_batch`` / single-message output.

    Batch output opens with ``Retrieved N messages:`` and separates per-message
    blocks that each begin ``Message ID: <id>``. A single-message read has no such
    header line, so the whole text is one block.
    """
    text = re.sub(r"^Retrieved \d+ messages?:\s*", "", text.strip())
    if "Message ID:" in text:
        # Split on the per-message marker, keeping each block's id.
        parts = re.split(r"(?m)^(?=Message ID:\s*[A-Za-z0-9]+\s*$)", text)
        blocks = [p for p in parts if p.strip()]
        return [_parse_message_block(b) for b in blocks]
    return [_parse_message_block(text)] if text.strip() else []


# --------------------------------------------------------------------------- #
# The MCP gateway client and the Mail interface.
# --------------------------------------------------------------------------- #


class McpClient:
    """A minimal MCP streamable-HTTP JSON-RPC client -- just what Bento calls.

    One session per client: ``initialize`` once, then ``tools/call`` with the
    returned session id. Responses come back as JSON or as a single SSE ``message``
    event; both are handled. This is a client only; no server machinery is imported.
    """

    def __init__(self, url: str, token: str, *, timeout: float = 120.0) -> None:
        self._url = url
        self._timeout = timeout
        self._headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {token}",
        }
        self._client: httpx.Client | None = None
        self._session_id: str | None = None
        self._rpc_id = 0

    def __enter__(self) -> McpClient:
        self.connect()
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def connect(self) -> None:
        self._client = httpx.Client(timeout=self._timeout)
        resp, _ = self._request(
            "initialize",
            {
                "protocolVersion": _MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "bento", "version": "0.1.0"},
            },
        )
        self._session_id = resp.headers.get("mcp-session-id")
        self._post("notifications/initialized", {}, with_id=False)

    def close(self) -> None:
        if self._client is not None:
            self._client.close()
            self._client = None

    def call_tool(self, name: str, arguments: dict[str, Any]) -> str:
        """Call a gateway tool and return its text content, raising on any error."""
        _, result = self._request("tools/call", {"name": name, "arguments": arguments})
        content = result.get("content") or []
        text = "".join(part.get("text", "") for part in content if isinstance(part, dict))
        if result.get("isError") or text.startswith("Error calling tool"):
            raise MailError(f"gateway tool {name} failed: {text[:300]}")
        return text

    # -- internals --

    def _request(
        self, method: str, params: dict[str, Any]
    ) -> tuple[httpx.Response, dict[str, Any]]:
        """Post an id-bearing JSON-RPC request and return the response and its result."""
        resp = self._post(method, params, with_id=True)
        return resp, self._parse_rpc(resp)

    def _post(self, method: str, params: dict[str, Any], *, with_id: bool) -> httpx.Response:
        if self._client is None:
            raise MailError("MCP client is not connected")
        headers = dict(self._headers)
        if self._session_id:
            headers["Mcp-Session-Id"] = self._session_id
        body: dict[str, Any] = {"jsonrpc": "2.0", "method": method, "params": params}
        if with_id:
            self._rpc_id += 1
            body["id"] = self._rpc_id
        try:
            resp = self._client.post(self._url, headers=headers, json=body)
        except httpx.HTTPError as exc:
            raise MailError(f"gateway request failed: {exc}") from exc
        if resp.status_code >= 400:
            raise MailError(f"gateway returned HTTP {resp.status_code}: {resp.text[:200]}")
        return resp

    @staticmethod
    def _parse_rpc(resp: httpx.Response) -> dict[str, Any]:
        if not resp.content:
            return {}
        payload = _decode_rpc_body(resp)
        if payload is None:
            return {}
        if "error" in payload:
            raise MailError(f"gateway JSON-RPC error: {payload['error']}")
        result = payload.get("result", {})
        return result if isinstance(result, dict) else {}


def _decode_rpc_body(resp: httpx.Response) -> dict[str, Any] | None:
    """Decode a JSON-RPC response that is either JSON or a single SSE event."""
    if "text/event-stream" in resp.headers.get("content-type", ""):
        decoded: dict[str, Any] | None = None
        for line in resp.text.splitlines():
            if line.startswith("data:"):
                try:
                    parsed = json.loads(line[5:].strip())
                except json.JSONDecodeError:
                    continue
                if isinstance(parsed, dict):
                    decoded = parsed
        return decoded
    try:
        body = resp.json()
    except json.JSONDecodeError as exc:
        raise MailError(f"gateway returned non-JSON body: {resp.text[:200]}") from exc
    return body if isinstance(body, dict) else None


class Mail(Protocol):
    """The mailbox operations the pre-drafter needs. One backend implements it."""

    def ensure_label(self, name: str) -> str: ...
    def search(self, query: str, limit: int) -> list[Hit]: ...
    def fetch_threads(self, hits: list[Hit]) -> list[Thread]: ...
    def create_draft(self, spec: DraftSpec) -> str: ...
    def tag(self, message_id: str, label_id: str) -> None: ...


class McpMail:
    """The MCP-gateway mail backend (DESIGN.md §4.1)."""

    def __init__(self, client: McpClient) -> None:
        self._client = client
        self._label_ids: dict[str, str] | None = None

    def _labels(self) -> dict[str, str]:
        if self._label_ids is None:
            text = self._client.call_tool(
                "list_gmail_labels", {"compact": True, "include_system": False}
            )
            label_payload = json.loads(text)
            self._label_ids = {lbl["name"]: lbl["id"] for lbl in label_payload.get("labels", [])}
        return self._label_ids

    def ensure_label(self, name: str) -> str:
        labels = self._labels()
        if name in labels:
            return labels[name]
        self._client.call_tool("manage_gmail_label", {"action": "create", "name": name})
        self._label_ids = None  # force a refresh so we pick up the new id
        labels = self._labels()
        if name not in labels:
            raise MailError(f"created label {name!r} but it did not appear")
        return labels[name]

    def search(self, query: str, limit: int) -> list[Hit]:
        text = self._client.call_tool("search_gmail_messages", {"query": query, "page_size": limit})
        return parse_search(text)

    def fetch_threads(self, hits: list[Hit]) -> list[Thread]:
        """Read every hit's message and group them into threads by thread id."""
        if not hits:
            return []
        by_message = {h.message_id: h.thread_id for h in hits}
        text = self._client.call_tool(
            "get_gmail_messages_content_batch",
            {"message_ids": [h.message_id for h in hits], "format": "full"},
        )
        threads: dict[str, Thread] = {}
        for msg in parse_messages(text):
            thread_id = by_message.get(msg.id, msg.thread_id or msg.id)
            placed = FetchedMessage(**{**msg.__dict__, "thread_id": thread_id})
            threads.setdefault(thread_id, Thread(thread_id=thread_id)).messages.append(placed)
        return list(threads.values())

    def create_draft(self, spec: DraftSpec) -> str:
        args: dict[str, Any] = {
            "subject": spec.subject,
            "body": spec.body,
            "thread_id": spec.thread_id,
            "to": spec.to,
            "quote_original": True,
        }
        if spec.in_reply_to:
            args["in_reply_to"] = spec.in_reply_to
        return self._client.call_tool("draft_gmail_message", args)

    def tag(self, message_id: str, label_id: str) -> None:
        self._client.call_tool(
            "modify_gmail_message_labels",
            {"message_id": message_id, "add_label_ids": [label_id]},
        )


def reply_subject(subject: str) -> str:
    """A reply subject: the original with exactly one ``Re:`` prefix."""
    stripped = re.sub(r"^(?:re:\s*)+", "", subject.strip(), flags=re.IGNORECASE)
    return f"Re: {stripped}" if stripped else "Re:"


def build_draft_spec(thread: Thread, body: str) -> DraftSpec:
    """Turn a drafted reply body into a draft on the thread's latest message."""
    latest = thread.latest
    return DraftSpec(
        thread_id=thread.thread_id,
        to=latest.sender,
        subject=reply_subject(latest.subject),
        body=body,
        in_reply_to=latest.rfc_message_id,
    )


# Exported so ``Label`` is importable from here for callers assembling projections.
__all__ = [
    "DraftSpec",
    "FetchedMessage",
    "Hit",
    "Label",
    "Mail",
    "MailError",
    "McpClient",
    "McpMail",
    "Thread",
    "build_draft_spec",
    "parse_messages",
    "parse_search",
    "reply_subject",
]
