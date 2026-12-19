# SPDX-License-Identifier: AGPL-3.0-or-later
import json

import httpx
import pytest

from bento.mail import Hit, MailError, McpClient, McpMail

from ._draft_fakes import BATCH_RESPONSES, FakeClient


def _client_with(handler) -> McpClient:
    client = McpClient("http://gw/mcp", "tok")
    client._client = httpx.Client(transport=httpx.MockTransport(handler))
    client._session_id = "sess-1"
    return client


def _rpc_result(content_text, *, is_error=False):
    return {
        "jsonrpc": "2.0",
        "id": 1,
        "result": {"content": [{"type": "text", "text": content_text}], "isError": is_error},
    }


def _assert_tool_call(request, tool_name):
    """A MockTransport handler must see a well-formed tools/call for ``tool_name``."""
    assert str(request.url) == "http://gw/mcp"
    body = json.loads(request.content)
    assert body["method"] == "tools/call"
    assert body["params"]["name"] == tool_name


def test_call_tool_json_response():
    def handler(request):
        assert request.headers["Mcp-Session-Id"] == "sess-1"
        assert request.headers["Authorization"] == "Bearer tok"
        _assert_tool_call(request, "x")
        return httpx.Response(200, json=_rpc_result("hello world"))

    assert _client_with(handler).call_tool("x", {}) == "hello world"


def test_call_tool_sse_response():
    def handler(request):
        _assert_tool_call(request, "x")
        body = "event: message\ndata: " + json.dumps(_rpc_result("sse text")) + "\n\n"
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=body)

    assert _client_with(handler).call_tool("x", {}) == "sse text"


def test_call_tool_is_error_raises():
    def handler(request):
        _assert_tool_call(request, "x")
        return httpx.Response(200, json=_rpc_result("kaboom", is_error=True))

    with pytest.raises(MailError):
        _client_with(handler).call_tool("x", {})


def test_call_tool_error_text_raises():
    def handler(request):
        _assert_tool_call(request, "x")
        return httpx.Response(200, json=_rpc_result("Error calling tool 'x': 404 not found"))

    with pytest.raises(MailError):
        _client_with(handler).call_tool("x", {})


def test_http_500_raises():
    def handler(request):
        _assert_tool_call(request, "x")
        return httpx.Response(500, text="boom")

    with pytest.raises(MailError):
        _client_with(handler).call_tool("x", {})


def test_jsonrpc_error_raises():
    def handler(request):
        _assert_tool_call(request, "x")
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "error": {"code": -1}})

    with pytest.raises(MailError):
        _client_with(handler).call_tool("x", {})


# --- McpMail against a fake client -----------------------------------------


def test_search_delegates_and_parses():
    fake = FakeClient(responses={"search_gmail_messages": BATCH_RESPONSES["search"]})
    hits = McpMail(fake).search("in:inbox", 10)
    assert len(hits) == 2
    name, args = fake.calls[0]
    assert name == "search_gmail_messages"
    assert args == {"query": "in:inbox", "page_size": 10}


def test_fetch_threads_groups_by_thread():
    fake = FakeClient(responses={"get_gmail_messages_content_batch": BATCH_RESPONSES["batch"]})
    hits = [
        Hit(message_id="1a28e7d4510e4752", thread_id="tHENRY"),
        Hit(message_id="1a28a190a9816f5c", thread_id="tKANE"),
    ]
    threads = McpMail(fake).fetch_threads(hits)
    ids = sorted(t.thread_id for t in threads)
    assert ids == ["tHENRY", "tKANE"]
    henry = next(t for t in threads if t.thread_id == "tHENRY")
    assert henry.latest.sender == "henry.trowbridge2@gmail.com"


def test_fetch_threads_empty_hits_skips_call():
    fake = FakeClient()
    assert McpMail(fake).fetch_threads([]) == []
    assert fake.calls == []


def test_ensure_label_existing():
    fake = FakeClient(labels={"Bento/Drafted": "Label_7"})
    assert McpMail(fake).ensure_label("Bento/Drafted") == "Label_7"
    assert all(name != "manage_gmail_label" for name, _ in fake.calls)


def test_ensure_label_creates_then_refreshes():
    fake = FakeClient(labels={})
    label_id = McpMail(fake).ensure_label("Bento/Drafted")
    assert label_id == fake.labels["Bento/Drafted"]
    assert any(name == "manage_gmail_label" for name, _ in fake.calls)


def test_create_draft_passes_reply_fields():
    from bento.mail import DraftSpec

    fake = FakeClient(responses={"draft_gmail_message": "Draft created: r9"})
    spec = DraftSpec(
        thread_id="t1", to="x@y.com", subject="Re: Hi", body="hello", in_reply_to="<m@y.com>"
    )
    assert McpMail(fake).create_draft(spec) == "Draft created: r9"
    name, args = fake.calls[0]
    assert name == "draft_gmail_message"
    assert args["thread_id"] == "t1"
    assert args["to"] == "x@y.com"
    assert args["subject"] == "Re: Hi"
    assert args["body"] == "hello"
    assert args["in_reply_to"] == "<m@y.com>"
    assert args["quote_original"] is True


def test_tag_adds_label():
    fake = FakeClient()
    McpMail(fake).tag("m1", "Label_D")
    name, args = fake.calls[0]
    assert name == "modify_gmail_message_labels"
    assert args == {"message_id": "m1", "add_label_ids": ["Label_D"]}
