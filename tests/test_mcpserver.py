# SPDX-License-Identifier: AGPL-3.0-or-later
"""The MCP server: JSON-RPC over the store, read-only."""

from __future__ import annotations

import json

import pytest

from bento.eml import IngestMessage
from bento.mcpserver import McpServer
from bento.store import Store


@pytest.fixture
def server() -> McpServer:
    store = Store(":memory:")
    store.upsert_messages(
        "you@example.com",
        [
            IngestMessage(
                from_name="Alice",
                from_address="a@example.com",
                subject="Lunch?",
                body_text="Are you free?",
                source_thread_id="T1",
            ),
        ],
    )
    return McpServer(store, version="9.9.9")


def _req(method: str, params: dict | None = None, req_id: int | None = 1) -> dict:
    msg: dict = {"jsonrpc": "2.0", "method": method}
    if req_id is not None:
        msg["id"] = req_id
    if params is not None:
        msg["params"] = params
    return msg


def test_initialize_echoes_protocol_and_names_server(server: McpServer) -> None:
    resp = server.handle(_req("initialize", {"protocolVersion": "2025-06-18"}))
    assert resp is not None
    assert resp["result"]["protocolVersion"] == "2025-06-18"
    assert resp["result"]["serverInfo"] == {"name": "bento", "version": "9.9.9"}


def test_notification_gets_no_response(server: McpServer) -> None:
    assert server.handle(_req("notifications/initialized", req_id=None)) is None


def test_tools_list(server: McpServer) -> None:
    resp = server.handle(_req("tools/list"))
    names = {t["name"] for t in resp["result"]["tools"]}
    assert names == {"list_threads", "get_thread", "list_label_conversations", "summarize_label"}


def test_call_list_threads(server: McpServer) -> None:
    resp = server.handle(_req("tools/call", {"name": "list_threads", "arguments": {}}))
    payload = json.loads(resp["result"]["content"][0]["text"])
    assert payload["count"] == 1
    assert payload["threads"][0]["subject"] == "Lunch?"


def test_get_thread_summary_falls_back_to_text(server: McpServer) -> None:
    tid = server.handle(_req("tools/call", {"name": "list_threads", "arguments": {}}))
    listed = json.loads(tid["result"]["content"][0]["text"])["threads"][0]["thread_id"]
    resp = server.handle(_req("tools/call", {"name": "get_thread", "arguments": {"thread_id": listed}}))
    text = resp["result"]["content"][0]["text"]
    assert "No model summary yet" in text
    assert "Are you free?" in text


def test_get_thread_raw_returns_eml(server: McpServer) -> None:
    listed_resp = server.handle(_req("tools/call", {"name": "list_threads", "arguments": {}}))
    listed = json.loads(listed_resp["result"]["content"][0]["text"])["threads"][0]["thread_id"]
    resp = server.handle(_req("tools/call", {"name": "get_thread", "arguments": {"thread_id": listed, "raw": True}}))
    assert resp["result"]["content"][0]["text"].startswith("From:")


def _thread_id(server: McpServer) -> str:
    listed = server.handle(_req("tools/call", {"name": "list_threads", "arguments": {}}))
    return json.loads(listed["result"]["content"][0]["text"])["threads"][0]["thread_id"]


def _get_thread_text(server: McpServer, args: dict) -> str:
    resp = server.handle(_req("tools/call", {"name": "get_thread", "arguments": args}))
    return resp["result"]["content"][0]["text"]


@pytest.fixture
def server_with_summary() -> McpServer:
    """A store holding one thread whose single message carries a model summary."""
    store = Store(":memory:")
    store.upsert_messages(
        "you@example.com",
        [
            IngestMessage(
                from_name="Alice",
                from_address="a@example.com",
                subject="Lunch?",
                body_text="Are you free for lunch on Tuesday?",
                source_thread_id="T1",
            ),
        ],
    )
    thread = store.list_threads(10)[0]
    detail = store.get_thread(thread.thread_id)
    assert detail is not None
    # Stamp a model summary onto the message so get_thread reports a thread summary.
    assert store.set_message_summary(detail.messages[0].message_id, "SUMMARY: Alice asks about lunch Tuesday.")
    return McpServer(store, version="9.9.9")


def test_get_thread_raw_true_returns_joined_eml_source(server: McpServer) -> None:
    """raw=True (the real boolean) returns the .eml source, not a summary/snippet."""
    text = _get_thread_text(server, {"thread_id": _thread_id(server), "raw": True})
    assert text.startswith("From:")
    assert "Subject: Lunch?" in text
    assert "No model summary yet" not in text


def test_get_thread_omitted_raw_returns_summary_when_present(server_with_summary: McpServer) -> None:
    """raw omitted returns the stored summary when one exists."""
    text = _get_thread_text(server_with_summary, {"thread_id": _thread_id(server_with_summary)})
    assert text == "SUMMARY: Alice asks about lunch Tuesday."


def test_get_thread_raw_string_false_does_not_return_eml(server_with_summary: McpServer) -> None:
    """raw='false' is a truthy non-bool: the strict fix must treat it as NOT raw, so it returns
    the summary path and never dumps the .eml source."""
    text = _get_thread_text(server_with_summary, {"thread_id": _thread_id(server_with_summary), "raw": "false"})
    assert text == "SUMMARY: Alice asks about lunch Tuesday."
    assert not text.startswith("From:")
    assert "X-Bento-Source" not in text


def test_get_thread_raw_int_one_does_not_return_eml(server_with_summary: McpServer) -> None:
    """raw=1 is truthy but not the boolean True: strict fix returns the summary, never the .eml."""
    text = _get_thread_text(server_with_summary, {"thread_id": _thread_id(server_with_summary), "raw": 1})
    assert text == "SUMMARY: Alice asks about lunch Tuesday."
    assert not text.startswith("From:")


def test_get_thread_raw_string_false_falls_back_to_snippet_when_no_summary(server: McpServer) -> None:
    """raw='false' with no summary yet takes the snippet-fallback path (with its note), NOT the raw
    .eml -- proving the loose coercion no longer leaks the unredacted source."""
    text = _get_thread_text(server, {"thread_id": _thread_id(server), "raw": "false"})
    assert "No model summary yet" in text
    assert "Are you free?" in text
    assert "X-Bento-Source" not in text


def test_get_thread_raw_true_with_no_summary_still_returns_eml(server: McpServer) -> None:
    """raw=True with no summary yet returns the .eml source (the genuine opt-in path)."""
    text = _get_thread_text(server, {"thread_id": _thread_id(server), "raw": True})
    assert text.startswith("From:")


def test_get_thread_requires_id(server: McpServer) -> None:
    resp = server.handle(_req("tools/call", {"name": "get_thread", "arguments": {}}))
    assert resp["error"]["code"] == -32602


def test_get_thread_unknown_thread_errors(server: McpServer) -> None:
    resp = server.handle(_req("tools/call", {"name": "get_thread", "arguments": {"thread_id": "nope"}}))
    assert resp["error"]["code"] == -32602


def test_unknown_method_is_method_not_found(server: McpServer) -> None:
    resp = server.handle(_req("frobnicate"))
    assert resp["error"]["code"] == -32601


def test_unknown_tool_errors(server: McpServer) -> None:
    resp = server.handle(_req("tools/call", {"name": "danger", "arguments": {}}))
    assert resp["error"]["code"] == -32602


def test_non_object_request_is_invalid(server: McpServer) -> None:
    resp = server.handle(["not", "a", "request"])
    assert resp["error"]["code"] == -32600


def test_wrong_jsonrpc_version_is_invalid_request(server: McpServer) -> None:
    resp = server.handle({"jsonrpc": "1.0", "id": 1, "method": "ping"})
    assert resp["error"]["code"] == -32600


def test_non_object_params_is_invalid_params(server: McpServer) -> None:
    resp = server.handle({"jsonrpc": "2.0", "id": 1, "method": "ping", "params": ["x"]})
    assert resp["error"]["code"] == -32602
