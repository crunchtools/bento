# SPDX-License-Identifier: AGPL-3.0-or-later
"""A minimal MCP server over the local store (constitution K1).

MCP is Bento's native agent interface: the web UI is a second face over the same core
(the spec's §5.6). An agent reads Bento *instead of* Gmail -- ``list_threads`` returns
the inbox, and ``get_thread`` returns a summary by default and the raw ``.eml`` only on
request, so an agent spends few tokens unless it reaches for the source.

This is a small, honest Streamable-HTTP transport: JSON-RPC 2.0 over an HTTP POST, with
``application/json`` responses. Both tools are **read-only**; this server holds no
mailbox credential and can write nothing. The HTTP layer (``webserver``) owns the
socket; this module is pure request-in, response-out, so it tests without a port.
"""

from __future__ import annotations

import json
from typing import Any

from .store import Store

PROTOCOL_VERSION = "2025-06-18"
SERVER_NAME = "bento"

# JSON-RPC 2.0 error codes (the spec's reserved range).
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602

_TOOLS: list[dict[str, Any]] = [
    {
        "name": "list_threads",
        "description": (
            "List the inbox: one entry per thread, newest first, with sender, subject "
            "and date. Read this instead of paging Gmail."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "limit": {
                    "type": "integer",
                    "description": "Maximum threads to return (1-1000, default 200).",
                }
            },
        },
    },
    {
        "name": "get_thread",
        "description": (
            "Get one thread by its id. Returns a summary by default; pass raw=true to "
            "get the original message source (.eml). Prefer the summary to save tokens."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "thread_id": {"type": "string", "description": "The thread id."},
                "raw": {
                    "type": "boolean",
                    "description": "Return the original .eml source instead of the summary.",
                },
            },
            "required": ["thread_id"],
        },
    },
    {
        "name": "list_label_conversations",
        "description": (
            "List every conversation carrying one label, merged across Gmail and Slack and all "
            "accounts, newest first, with source, account, participants and a snippet. The "
            "cross-source history of a label."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "The full label path, e.g. 'organizations/Customers/Example Corp'.",
                },
                "limit": {
                    "type": "integer",
                    "description": "Max conversations (1-1000, default 500).",
                },
            },
            "required": ["path"],
        },
    },
    {
        "name": "summarize_label",
        "description": (
            "Summarise all conversations carrying one label, across Gmail and Slack. Routes to the "
            "allowed AI provider fail-closed: any Red Hat or Slack content (or a mixed set) is "
            "summarised on Vertex only, never OpenRouter."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "The full label path."},
            },
            "required": ["path"],
        },
    },
]


class McpError(Exception):
    """A JSON-RPC error with a code, surfaced as an ``error`` object."""

    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class McpServer:
    """Dispatches one JSON-RPC message against the store."""

    def __init__(self, store: Store, *, version: str) -> None:
        self._store = store
        self._version = version

    def handle(self, request: object) -> dict[str, Any] | None:
        """Handle one decoded JSON-RPC message. Returns the response object, or ``None``
        for a notification (which the transport answers with 202 and no body)."""
        if not isinstance(request, dict):
            return _error_response(None, INVALID_REQUEST, "invalid request")
        req_id = request.get("id")
        is_notification = "id" not in request
        params = request.get("params")

        # One envelope pass (K1 strict input validation), so a malformed notification is
        # dropped silently while a malformed request gets a single error response.
        if request.get("jsonrpc") != "2.0":
            envelope_error: tuple[int, str] | None = (INVALID_REQUEST, 'jsonrpc must be "2.0"')
        elif not isinstance(request.get("method"), str):
            envelope_error = (INVALID_REQUEST, "missing method")
        elif params is not None and not isinstance(params, dict):
            envelope_error = (INVALID_PARAMS, "params must be an object")
        else:
            envelope_error = None
        if envelope_error is not None:
            code, message = envelope_error
            return None if is_notification else _error_response(req_id, code, message)

        dispatch_params: dict[str, Any] = params if isinstance(params, dict) else {}
        try:
            result = self._dispatch(str(request["method"]), dispatch_params)
        except McpError as exc:
            return None if is_notification else _error_response(req_id, exc.code, exc.message)
        return None if is_notification else {"jsonrpc": "2.0", "id": req_id, "result": result}

    def _dispatch(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        # Methods that take no arguments and return a fixed result; the two that read
        # params (initialize, tools/call) are dispatched below with their real signatures.
        fixed: dict[str, dict[str, Any]] = {
            "notifications/initialized": {},
            "notifications/cancelled": {},
            "ping": {},
            "tools/list": {"tools": _TOOLS},
        }
        if method in fixed:
            return fixed[method]
        if method == "initialize":
            return self._initialize(params)
        if method == "tools/call":
            return self._call_tool(params)
        raise McpError(METHOD_NOT_FOUND, f"method not found: {method}")

    def _initialize(self, params: dict[str, Any]) -> dict[str, Any]:
        requested = params.get("protocolVersion")
        return {
            "protocolVersion": requested if isinstance(requested, str) else PROTOCOL_VERSION,
            "capabilities": {"tools": {}},
            "serverInfo": {"name": SERVER_NAME, "version": self._version},
        }

    def _call_tool(self, params: dict[str, Any]) -> dict[str, Any]:
        args = params.get("arguments") or {}
        if not isinstance(args, dict):
            raise McpError(INVALID_PARAMS, "arguments must be an object")
        tools = {
            "list_threads": self._tool_list_threads,
            "get_thread": self._tool_get_thread,
            "list_label_conversations": self._tool_list_label_conversations,
            "summarize_label": self._tool_summarize_label,
        }
        tool = tools.get(params.get("name", ""))
        if tool is None:
            raise McpError(INVALID_PARAMS, f"unknown tool: {params.get('name')!r}")
        return tool(args)

    def _tool_list_threads(self, args: dict[str, Any]) -> dict[str, Any]:
        raw_limit = args.get("limit", 200)
        limit = raw_limit if isinstance(raw_limit, int) and not isinstance(raw_limit, bool) else 200
        threads = [
            {
                "thread_id": row.thread_id,
                "from": row.from_name or row.from_address,
                "subject": row.subject,
                "date": row.date,
                "message_count": row.message_count,
            }
            for row in self._store.list_threads(limit)
        ]
        return _text_result(json.dumps({"threads": threads, "count": len(threads)}, indent=2))

    def _tool_get_thread(self, args: dict[str, Any]) -> dict[str, Any]:
        thread_id = args.get("thread_id")
        if not isinstance(thread_id, str) or not thread_id:
            raise McpError(INVALID_PARAMS, "thread_id is required")
        detail = self._store.get_thread(thread_id)
        if detail is None:
            raise McpError(INVALID_PARAMS, f"no such thread: {thread_id}")
        want_raw = args.get("raw", False) is True
        if want_raw:
            body = "\n\n".join(m.eml for m in detail.messages)
            return _text_result(body)
        if detail.summary:
            return _text_result(detail.summary)
        # No summariser has run yet (a later slice): fall back to the captured snippets,
        # so the tool is useful today without ever claiming a summary it does not have.
        lines = [f"Subject: {detail.subject}", f"Messages: {len(detail.messages)}", ""]
        lines += [f"- {m.from_name or m.from_address}: {(m.body_text or '').strip()[:280]}" for m in detail.messages]
        note = "(No model summary yet; showing captured text. Pass raw=true for the source.)"
        return _text_result("\n".join(lines) + "\n\n" + note)

    def _label_items(self, path: str, limit: int) -> list[dict[str, Any]]:
        """The conversations carrying a label, as plain dicts for a tool result or a summary prompt."""
        return [
            {
                "thread_id": row.thread_id,
                "source": row.source,
                "account": row.account,
                "subject": row.subject,
                # ISO 8601 for both sources (row.date is a Gmail display / Slack epoch string).
                "date": row.timestamp or row.date,
                "participants": list(row.participants),
                "snippet": row.snippet,
            }
            for row in self._store.threads_for_label_path(path, limit)
        ]

    def _tool_list_label_conversations(self, args: dict[str, Any]) -> dict[str, Any]:
        path = args.get("path")
        if not isinstance(path, str) or not path:
            raise McpError(INVALID_PARAMS, "path is required")
        raw_limit = args.get("limit", 500)
        limit = raw_limit if isinstance(raw_limit, int) and not isinstance(raw_limit, bool) else 500
        items = self._label_items(path, limit)
        return _text_result(json.dumps({"label": path, "conversations": items, "count": len(items)}, indent=2))

    def _tool_summarize_label(self, args: dict[str, Any]) -> dict[str, Any]:
        path = args.get("path")
        if not isinstance(path, str) or not path:
            raise McpError(INVALID_PARAMS, "path is required")
        items = self._label_items(path, 500)
        if not items:
            return _text_result("No conversations carry that label.")
        # Provider rule, fail-closed: a set is summarised on Vertex unless EVERY account in it is a
        # personal (OpenRouter) account -- so any Red Hat or Slack conversation, or a mixed set, goes
        # to Vertex and never to OpenRouter. The representative account passed to summarize_label forces
        # that provider; _generate re-checks the classifier on both branches.
        from .models import provider_for  # noqa: PLC0415 -- lazy, avoids import cycle
        from .summarize import summarize_label  # noqa: PLC0415 -- lazy, avoids import cost

        settings = self._store.get_settings()
        accounts = {it["account"] for it in items if it.get("account")}
        providers = {provider_for(a, settings) for a in accounts}
        required = "openrouter" if providers == {"openrouter"} else "vertex"
        rep = next((a for a in accounts if provider_for(a, settings) == required), "")
        if not rep:
            return _text_result("Summary unavailable (no eligible account for the required provider).")
        summary = summarize_label(settings, rep, path, items)
        if not summary:
            return _text_result("Summary unavailable (the required provider has no model configured or reachable).")
        return _text_result(summary)


def _text_result(text: str) -> dict[str, Any]:
    return {"content": [{"type": "text", "text": text}], "isError": False}


def _error_response(req_id: object, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}
