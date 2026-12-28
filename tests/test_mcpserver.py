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
