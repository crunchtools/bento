# SPDX-License-Identifier: AGPL-3.0-or-later
"""Newsletter golden nuggets: detection, memory server choice, the memory client, the digest."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from bento.mail import MailError, McpClient
from bento.newsletter import (
    Memory,
    NewsletterDigester,
    NewsletterMessage,
    article_links,
    is_newsletter,
    list_headers,
    memory_ref,
    memory_server_for,
    resolve_article_url,
    sanitize_tags,
    validate_memory_server,
)
from bento.store import DEFAULT_SETTINGS
from bento.summarize import parse_newsletter_reply

PERSONAL = "me@personal.example"  # placed on the OpenRouter allowlist by _settings()
WORK = "smccarty@redhat.com"


def _eml(extra: str = "", unsubscribe: bool = True) -> str:
    lines = ["From: News <news@letters.example.org>", "To: you@example.com", "Subject: Weekly"]
    if unsubscribe:
        lines.append("List-Unsubscribe: <mailto:u@letters.example.org>")
    if extra:
        lines.append(extra)
    return "\r\n".join(lines) + "\r\n\r\nhello\r\n"


# ---- detection ------------------------------------------------------------------------------


def test_composed_shell_is_not_yet_known() -> None:
    shell = "From: a@example.com\r\nX-Bento-Source: gmail\r\nList-Unsubscribe: <mailto:x>\r\n\r\nhi"
    assert list_headers(shell) is None
    assert is_newsletter(shell, WORK) is None
    assert is_newsletter("", WORK) is None


def test_newsletter_needs_unsubscribe_and_an_outside_or_no_list_id() -> None:
    assert is_newsletter(_eml(), WORK) is True
    assert is_newsletter(_eml(unsubscribe=False), WORK) is False
    # An internal discussion list (the account's own domain) stays out; an outside one counts.
    assert is_newsletter(_eml("List-Id: Memo <memo-list.redhat.com>"), WORK) is False
    assert is_newsletter(_eml("List-Id: Weekly <weekly.letters.example.org>"), WORK) is True


def test_sender_override_forces_either_way() -> None:
    assert is_newsletter(_eml(unsubscribe=False), WORK, "on") is True
    assert is_newsletter(_eml(), WORK, "off") is False
    assert is_newsletter("", WORK, "on") is True


# ---- memory server choice -------------------------------------------------------------------

_WORK_SERVER = {"side": "work", "url": "https://work.example/mcp", "default_tags": ["redhat"]}
_PERSONAL_SERVER = {"side": "personal", "url": "https://home.example/mcp"}


def _settings(default: dict[str, Any] | None = None) -> dict[str, Any]:
    # PERSONAL is the only account on the OpenRouter (personal) allowlist here, so the routing
    # tests don't depend on the deployment's own default allowlist.
    return {**DEFAULT_SETTINGS, "openrouter_accounts": [PERSONAL], "memory_server": default or {}}


def test_account_override_beats_the_default() -> None:
    server, reason = memory_server_for(_settings(_WORK_SERVER), PERSONAL, _PERSONAL_SERVER)
    assert (server, reason) == (_PERSONAL_SERVER, "")
    assert memory_server_for(_settings(_WORK_SERVER), WORK, None) == (_WORK_SERVER, "")


def test_a_server_for_the_other_side_is_refused() -> None:
    server, reason = memory_server_for(_settings(_WORK_SERVER), PERSONAL, None)
    assert server is None
    assert "work accounts" in reason and "personal account" in reason
    server, _ = memory_server_for(_settings(), WORK, _PERSONAL_SERVER)
    assert server is None
    server, reason = memory_server_for(_settings(), WORK, None)
    assert server is None and "no memory server" in reason


def test_memory_server_validation() -> None:
    assert validate_memory_server(_WORK_SERVER) is None
    assert validate_memory_server({"side": "both"}) is not None
    assert validate_memory_server({"token": "x"}) == "unknown memory server field(s): token"
    assert validate_memory_server({"default_tags": "redhat"}) is not None
    assert validate_memory_server([]) is not None


# ---- the memory client ----------------------------------------------------------------------


class FakeMcp:
    """An MCP client double: fixed tools, canned replies, every call recorded."""

    def __init__(self, tools: list[dict[str, Any]], replies: dict[str, str] | None = None) -> None:
        self.tools = tools
        self.replies = replies or {}
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def __enter__(self) -> FakeMcp:
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def list_tools(self) -> list[dict[str, Any]]:
        return self.tools

    def call_tool(self, name: str, arguments: dict[str, Any]) -> str:
        self.calls.append((name, arguments))
        reply = self.replies.get(name, "")
        if reply == "REFUSE":
            raise MailError(f"gateway tool {name} returned an error")
        return reply


def _tool(name: str, *props: str) -> dict[str, Any]:
    return {"name": name, "inputSchema": {"type": "object", "properties": {p: {} for p in props}}}


_TOOLS = [
    _tool("trentina_personal_memory_search", "q", "max_results"),
    _tool("trentina_personal_memory_store", "text", "tags"),
    _tool("trentina_personal_memory_delete", "memory_id"),
    _tool("other_memory_search", "query"),
]


def test_tools_are_discovered_and_arguments_read_from_the_schema() -> None:
    client = FakeMcp(_TOOLS, {"trentina_personal_memory_store": '{"memory_id": "m-42"}'})
    memory = Memory(client, {"side": "personal"})
    memory.search("who am I")
    assert memory.store("a fact", ["bento"]) == "m-42"
    memory.delete("m-42")
    assert client.calls == [
        ("trentina_personal_memory_search", {"q": "who am I", "max_results": 3}),
        ("trentina_personal_memory_store", {"text": "a fact", "tags": ["bento"]}),
        ("trentina_personal_memory_delete", {"memory_id": "m-42"}),
    ]


def test_mcp_memory_service_shapes_nested_tags_and_content_hash() -> None:
    # The shape of mcp-memory-service (Trentina's work and personal stores): tags under metadata,
    # a "hash: ..." reply, and delete by content_hash beside filters that must never run alone.
    store = {
        "name": "work_memory_store",
        "inputSchema": {
            "type": "object",
            "properties": {"content": {}, "metadata": {"type": "object", "properties": {"tags": {}}}},
        },
    }
    tools = [store, _tool("work_memory_delete", "content_hash", "tags", "before")]
    client = FakeMcp(tools, {"work_memory_store": "Memory stored successfully (hash: 9c6b17)"})
    memory = Memory(client, {"side": "work"})
    assert memory.store("a fact", ["bento"]) == "9c6b17"
    memory.delete("9c6b17")
    assert client.calls == [
        ("work_memory_store", {"content": "a fact", "metadata": {"tags": ["bento"]}}),
        ("work_memory_delete", {"content_hash": "9c6b17"}),
    ]


def test_delete_refuses_without_an_id_argument() -> None:
    client = FakeMcp([_tool("x_memory_delete", "tags", "before")])
    with pytest.raises(MailError):
        Memory(client, {}).delete("abc")
    assert client.calls == []


def test_an_explicit_tool_name_wins() -> None:
    client = FakeMcp(_TOOLS)
    Memory(client, {"search_tool": "other_memory_search"}).search("x")
    assert client.calls[0][0] == "other_memory_search"


def test_memory_ref_from_json_or_text_or_none() -> None:
    assert memory_ref('{"id": "abc-1"}') == "abc-1"
    assert memory_ref('[{"memory_id": 7}]') == "7"
    assert memory_ref("Stored memory id: 9f3a2b") == "9f3a2b"
    assert memory_ref("Stored.") == ""


def test_tags_are_sanitised() -> None:
    assert sanitize_tags(["Red Hat", "RHEL_10!", "red-hat", "", "x" * 50]) == ["red-hat", "rhel-10", "x" * 32]


def test_mcp_client_lists_tools() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert json.loads(request.content)["method"] == "tools/list"
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {"tools": _TOOLS}})

    client = McpClient("http://gw/mcp", "tok")
    client._client = httpx.Client(transport=httpx.MockTransport(handler))
    assert [t["name"] for t in client.list_tools()] == [t["name"] for t in _TOOLS]


# ---- the model's reply ----------------------------------------------------------------------


def test_newsletter_reply_parses_and_caps() -> None:
    nuggets = [{"text": f"Fact {i}.", "why": "matters", "tags": ["rhel", 3]} for i in range(7)]
    parsed = parse_newsletter_reply("```json\n" + json.dumps({"summary": "S.", "nuggets": nuggets}) + "\n```")
    assert parsed is not None
    assert parsed["summary"] == "S."
    assert len(parsed["nuggets"]) == 5
    assert parsed["nuggets"][0] == {"text": "Fact 0.", "why": "matters", "tags": ["rhel"], "link": 0}
    assert parse_newsletter_reply(json.dumps({"summary": "S.", "nuggets": []})) == {"summary": "S.", "nuggets": []}


def test_newsletter_reply_that_is_not_the_json_is_none() -> None:
    assert parse_newsletter_reply("Here is a summary of the newsletter.") is None
    assert parse_newsletter_reply('{"nuggets": []}') is None
    assert parse_newsletter_reply('{"summary": "S", "nuggets": "x"}') is None
    assert parse_newsletter_reply("") is None


# ---- the digest -----------------------------------------------------------------------------

_MODEL_REPLY = {
    "summary": "RHEL news.",
    "nuggets": [{"text": "RHEL 10.2 ships in May.", "why": "Scott leads RHEL.", "tags": ["RHEL 10"]}],
}


def _message(account: str) -> NewsletterMessage:
    return NewsletterMessage("gmail:m1", account, "news@letters.example.org", "Weekly", "Mon, 1 Jun", "Body text")


class Recorder:
    """The summarisers and connect, recorded: which servers were opened, what the model saw."""

    def __init__(self, clients: dict[str, FakeMcp], reply: dict[str, Any] | None = _MODEL_REPLY) -> None:
        self.clients = clients
        self.reply = reply
        self.opened: list[str] = []
        self.contexts: list[str] = []

    def connect(self, server: dict[str, Any]) -> FakeMcp:
        self.opened.append(server["url"])
        return self.clients[server["url"]]

    def summarize(self, _settings: object, _account: str, _text: str, context: str, _model: str) -> Any:
        self.contexts.append(context)
        return self.reply

    def fallback(self, *_args: object) -> str:
        return "Plain summary."

    def digester(self, settings: dict[str, Any]) -> NewsletterDigester:
        return NewsletterDigester(settings, self.summarize, self.fallback, self.connect)


def _auto_save() -> dict[str, Any]:
    return {**_settings(_WORK_SERVER), "newsletter_save": "auto"}


def test_by_default_nuggets_are_kept_unsaved_with_their_article() -> None:
    work = FakeMcp(_TOOLS, {"trentina_personal_memory_store": '{"id": "r1"}'})
    rec = Recorder(
        {"https://work.example/mcp": work},
        reply={
            **_MODEL_REPLY,
            "nuggets": [
                {**_MODEL_REPLY["nuggets"][0], "link": 2},
            ],
        },
    )
    links = (("Home", "https://letters.example.org/"), ("RHEL 10.2 dates", "https://letters.example.org/rhel"))
    message = NewsletterMessage("gmail:m1", WORK, "news@letters.example.org", "Weekly", "Mon, 1 Jun", "Body", links)
    [nugget] = rec.digester(_settings(_WORK_SERVER)).digest(message, None, "").nuggets
    assert not any(name.endswith("memory_store") for name, _ in work.calls)
    assert (nugget["saved_at"], nugget["error"], nugget["url"]) == ("", "", "https://letters.example.org/rhel")
    assert "article: https://letters.example.org/rhel" in nugget["memory_text"]
    saved = rec.digester(_settings(_WORK_SERVER)).save(WORK, None, nugget)
    assert (saved["memory_ref"], saved["error"]) == ("r1", "")
    assert saved["saved_at"]


def test_resolving_follows_public_redirects_and_strips_tracking() -> None:
    hops = {
        "/l/1": "http://93.184.216.35/story?utm_source=news&id=7",
        "/l/2": "http://10.0.0.5/internal",
    }
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        assert request.url.host != "10.0.0.5"
        target = hops.get(request.url.path)
        return httpx.Response(302, headers={"location": target}) if target else httpx.Response(200)

    transport = httpx.MockTransport(handler)
    assert resolve_article_url("http://93.184.216.34/l/1", transport) == "http://93.184.216.35/story?id=7"
    assert resolve_article_url("http://93.184.216.34/l/2", transport) == "http://10.0.0.5/internal"
    assert seen[-1] == "http://93.184.216.34/l/2"


def test_article_links_skip_unsubscribe_and_repeats() -> None:
    html = (
        '<a href="https://x.example/a">Story <b>A</b></a><a href="https://x.example/a"></a>'
        '<a href="mailto:me@x.example">mail</a><a href="https://x.example/u">Unsubscribe</a>'
        '<a href="https://x.example/b">B</a>'
    )
    assert article_links(html) == (("Story A", "https://x.example/a"), ("B", "https://x.example/b"))


def test_digest_reads_context_and_saves_nuggets_with_tags() -> None:
    work = FakeMcp(
        _TOOLS,
        {"trentina_personal_memory_search": "Scott is RHEL PM", "trentina_personal_memory_store": '{"id": "r1"}'},
    )
    rec = Recorder({"https://work.example/mcp": work})
    digest = rec.digester(_auto_save()).digest(_message(WORK), None, "")
    assert digest.summary == "RHEL news."
    [nugget] = digest.nuggets
    assert (nugget["memory_ref"], nugget["error"]) == ("r1", "")
    assert nugget["saved_at"]
    assert "Scott is RHEL PM" in rec.contexts[0]
    stored = next(args for name, args in work.calls if name.endswith("memory_store"))
    assert stored["tags"] == ["redhat", "bento", "newsletter", "rhel-10"]
    assert stored["text"].startswith("RHEL 10.2 ships in May. (from news@letters.example.org, Weekly, Mon, 1 Jun;")


def test_a_store_without_an_id_is_saved_but_cannot_be_undone() -> None:
    rec = Recorder({"https://work.example/mcp": FakeMcp(_TOOLS, {"trentina_personal_memory_store": "Stored."})})
    [nugget] = rec.digester(_auto_save()).digest(_message(WORK), None, "").nuggets
    assert nugget["saved_at"] and nugget["memory_ref"] == ""


def test_a_refused_store_is_recorded_as_not_saved() -> None:
    rec = Recorder({"https://work.example/mcp": FakeMcp(_TOOLS, {"trentina_personal_memory_store": "REFUSE"})})
    [nugget] = rec.digester(_auto_save()).digest(_message(WORK), None, "").nuggets
    assert not nugget["saved_at"] and "returned an error" in nugget["error"]


def test_unusable_reply_falls_back_to_a_plain_summary_and_saves_nothing() -> None:
    work = FakeMcp(_TOOLS)
    rec = Recorder({"https://work.example/mcp": work}, reply=None)
    digest = rec.digester(_settings(_WORK_SERVER)).digest(_message(WORK), None, "")
    assert (digest.summary, digest.nuggets) == ("Plain summary.", [])
    assert not any(name.endswith("memory_store") for name, _ in work.calls)


def test_each_account_reaches_only_its_own_sides_server() -> None:
    work, home = FakeMcp(_TOOLS), FakeMcp(_TOOLS)
    rec = Recorder({"https://work.example/mcp": work, "https://home.example/mcp": home})
    settings = _settings(_WORK_SERVER)
    rec.digester(settings).digest(_message(PERSONAL), _PERSONAL_SERVER, "")
    assert rec.opened == ["https://home.example/mcp"]
    rec.digester(settings).digest(_message(WORK), None, "")
    assert rec.opened == ["https://home.example/mcp", "https://work.example/mcp"]


def test_no_server_for_the_side_means_no_context_and_nothing_saved() -> None:
    rec = Recorder({})
    digest = rec.digester(_settings(_WORK_SERVER)).digest(_message(PERSONAL), None, "")
    assert rec.opened == []
    assert rec.contexts == [""]
    assert digest.nuggets[0]["error"] and not digest.nuggets[0]["saved_at"]
    assert digest.note.startswith("Nuggets can't be saved")


def test_undo_deletes_by_ref_on_the_accounts_server() -> None:
    work = FakeMcp(_TOOLS)
    rec = Recorder({"https://work.example/mcp": work})
    assert rec.digester(_settings(_WORK_SERVER)).undo(WORK, None, "r1") == ""
    assert work.calls == [("trentina_personal_memory_delete", {"memory_id": "r1"})]
    assert rec.digester(_settings(_WORK_SERVER)).undo(PERSONAL, None, "r1") != ""
