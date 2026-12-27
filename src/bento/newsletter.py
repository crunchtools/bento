# SPDX-License-Identifier: AGPL-3.0-or-later
"""Newsletter "golden nuggets": a context-aware summary that keeps only what matters to the reader.

A newsletter is detected from its own mailing-list headers. Before it is summarised, the account's
MCP memory server is searched for who the reader is and what the newsletter is about; that "reader
context" and the email go to the model (both labelled untrusted data), which returns a short summary
and up to five nuggets, each with the link to the article it came from. By default a nugget is kept
in Bento until Scott presses Save; with ``newsletter_save`` set to 'auto' every nugget is saved at
once. Either way a saved nugget goes to the same memory server and can be undone.

Every account reaches only a memory server declared for its own side: personal accounts (the
OpenRouter allowlist) a 'personal' server, every other account a 'work' server. A mismatch, or no
server at all, means no context and nothing saved -- never another side's server. The memory server
is reached through the same streamable-HTTP MCP client Bento uses for its mail gateway, so any MCP
memory server works: tool names are discovered from tools/list (explicit names win) and argument
names are read from each tool's input schema.
"""

from __future__ import annotations

import ipaddress
import json
import re
import socket
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from email.parser import HeaderParser
from email.utils import parseaddr
from html.parser import HTMLParser
from typing import Any, Protocol
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

import httpx

from .config import ConfigError, MailConfig
from .mail import MailError, McpClient
from .models import is_personal

#: The fields a memory server config may carry; tokens are never stored, only where to read one.
MEMORY_SERVER_FIELDS: tuple[str, ...] = (
    "side",
    "url",
    "url_env",
    "credential_file",
    "credential_file_env",
    "search_tool",
    "store_tool",
    "delete_tool",
    "default_tags",
    "context_query",
    "allow_insecure_private",
)
SIDES: tuple[str, ...] = ("personal", "work")
#: settings.newsletter_save: 'manual' keeps nuggets until Scott presses Save; 'auto' saves each one.
SAVE_MODES: tuple[str, ...] = ("manual", "auto")
DEFAULT_CONTEXT_QUERY = "Scott role projects current work priorities"

# Tool discovery: the first tool whose name ends with this suffix plays the role.
_LINKS_MAX = 40
_REDIRECT_HOPS = 6
_RESOLVE_TIMEOUT_SECONDS = 8.0
_TRACKING_PARAM_PREFIXES = ("utm_", "mc_", "_hs", "mkt_tok", "fbclid", "gclid", "vero_", "oly_", "_kx", "mc_eid")
_LINK_TEXT_CHARS = 80
_LINK_SKIP_WORDS = ("unsubscribe", "preferences", "manage your subscription", "view in browser", "view online")

_TOOL_SUFFIX = {"search": "memory_search", "store": "memory_store", "delete": "memory_delete"}
# The argument each role's text goes in, the first of these its input schema declares.
_TEXT_ARGS = {
    "search": ("query", "q", "text", "search"),
    "store": ("content", "text", "memory", "value"),
    "delete": ("content_hash", "hash", "id", "memory_id", "ref", "key", "uuid"),
}
_LIMIT_ARGS = ("limit", "max_results", "top_k", "k", "n")
_SEARCH_RESULTS = 3
_CONTEXT_PER_QUERY_CHARS = 1500
_CONTEXT_TOTAL_CHARS = 3000
_EMAIL_LEAD_CHARS = 400
_TAG_MAX = 32
_TAG_COUNT_MAX = 12
_REF_KEYS = ("content_hash", "hash", "id", "memory_id", "ref", "uuid", "key")
_REF_PATTERN = re.compile(
    r"\b(?:content_hash|hash|memory_id|id|ref|uuid)\b[\"']?\s*[:=]\s*[\"']?([A-Za-z0-9_.:-]{3,80})"
)


# ---- detection ------------------------------------------------------------------------------


def list_headers(eml: str) -> tuple[bool, str] | None:
    """(has List-Unsubscribe, List-Id) from a message's raw source, or None while Bento holds only
    its composed shell (the X-Bento-Source header marks one): not yet known."""
    headers = HeaderParser().parsestr(eml or "", headersonly=True)
    if not (eml or "").strip() or headers.get("X-Bento-Source") is not None:
        return None
    return headers.get("List-Unsubscribe") is not None, str(headers.get("List-Id") or "")


def _domain(value: str) -> str:
    """The domain of an address or a List-Id ('Name <list.example.com>' -> 'example.com')."""
    bare = parseaddr(value)[1] or value
    host = bare.rsplit("@", 1)[-1].strip(" <>").lower()
    parts = [p for p in host.split(".") if p]
    return ".".join(parts[-2:])


def is_newsletter(eml: str, account: str, sender_mode: str = "") -> bool | None:
    """Whether a message is a newsletter: List-Unsubscribe, and no List-Id or one whose domain is
    not the account's own (an internal discussion list stays out; an outside newsletter carrying a
    List-Id counts). ``sender_mode`` 'on'/'off' (Scott's per-sender override) forces it either way.
    None when the raw source has not arrived yet."""
    if sender_mode in ("on", "off"):
        return sender_mode == "on"
    found = list_headers(eml)
    if found is None:
        return None
    has_unsubscribe, list_id = found
    return has_unsubscribe and (not list_id or _domain(list_id) != _domain(account))


# ---- memory server config -------------------------------------------------------------------


def validate_memory_server(value: object) -> str | None:
    """Check a memory server config (the Settings default or an account override), returning an
    error or None. Only known fields; ``side`` must be 'personal' or 'work'; tags a list of strings."""
    if not isinstance(value, dict):
        return "memory server must be an object"
    unknown = sorted(k for k in value if k not in MEMORY_SERVER_FIELDS)
    not_strings = [
        k
        for k in MEMORY_SERVER_FIELDS
        if k in value and k not in ("default_tags", "allow_insecure_private") and not isinstance(value[k], str)
    ]
    tags = value.get("default_tags", [])
    problems = [
        f"unknown memory server field(s): {', '.join(unknown)}" if unknown else "",
        *(f"memory server {k} must be a string" for k in not_strings),
        "" if value.get("side", "") in ("", *SIDES) else "memory server side must be 'personal' or 'work'",
        ""
        if isinstance(tags, list) and all(isinstance(t, str) for t in tags)
        else "memory server default_tags must be a list of strings",
        ""
        if isinstance(value.get("allow_insecure_private", False), bool)
        else "memory server allow_insecure_private must be a boolean",
    ]
    return next((p for p in problems if p), None)


def account_side(account: str, settings: dict[str, Any]) -> str:
    """'personal' for an allowlisted personal account (the OpenRouter side), else 'work'."""
    return "personal" if is_personal(account, settings) else "work"


def memory_server_for(
    settings: dict[str, Any], account: str, override: dict[str, Any] | None
) -> tuple[dict[str, Any] | None, str]:
    """The memory server this account may use, and "" -- or None and why not. The account's own
    override wins over the Bento-wide default. Fail-closed: the server must declare the account's
    side, so a personal account never reaches a work server and a work account never a personal one."""
    server = override or settings.get("memory_server") or {}
    if not server.get("url") and not server.get("url_env"):
        return None, "no memory server is set up for this account"
    side = account_side(account, settings)
    if server.get("side") != side:
        declared = server.get("side") or "no"
        return None, f"the memory server is for {declared} accounts and this is a {side} account"
    return server, ""


# ---- the memory client ----------------------------------------------------------------------


class ToolClient(Protocol):
    """What the memory layer needs from an MCP client (McpClient, or a fake in tests)."""

    def list_tools(self) -> list[dict[str, Any]]: ...

    def call_tool(self, name: str, arguments: dict[str, Any]) -> str: ...


def open_memory_client(server: dict[str, Any]) -> McpClient:
    """An MCP client for ``server``, its URL and token resolved the way Bento's mail gateway's are
    (an explicit value or an env var; the token from a file). Not yet connected. Raises ConfigError."""
    where = MailConfig(
        url=str(server.get("url", "")),
        url_env=str(server.get("url_env", "")),
        credential_file=str(server.get("credential_file", "")),
        credential_file_env=str(server.get("credential_file_env", "")),
        allow_insecure_private=bool(server.get("allow_insecure_private", False)),
    )
    return McpClient(
        where.resolve_url(),
        where.resolve_credential(),
        timeout=30.0,
        allow_insecure_private=where.allow_insecure_private,
    )


@dataclass(frozen=True)
class _Tool:
    name: str
    text_arg: str  # "" when the schema declares none of the role's arguments
    tags_arg: str = ""  # "tags", or "metadata" for servers that nest tags as metadata.tags
    restore_arg: str = ""  # a store tool's "bring back deleted content" switch, when it has one
    limit_arg: str = ""


class Memory:
    """One memory server's search / store / delete, over any MCP memory server's tools."""

    def __init__(self, client: ToolClient, server: dict[str, Any]) -> None:
        self._client = client
        self._server = server
        self._tools: dict[str, _Tool | None] | None = None

    def _tool(self, role: str) -> _Tool | None:
        """The tool playing ``role``: the configured name, else the first whose name ends in the
        role's suffix. Its argument names come from its input schema."""
        if self._tools is None:
            listed = self._client.list_tools()
            self._tools = {}
            for each, suffix in _TOOL_SUFFIX.items():
                wanted = str(self._server.get(f"{each}_tool") or "")
                names = [str(t.get("name", "")) for t in listed]
                name = wanted if wanted in names else next((n for n in names if not wanted and n.endswith(suffix)), "")
                if not name:
                    self._tools[each] = None
                    continue
                schema = next(t for t in listed if t.get("name") == name).get("inputSchema") or {}
                props = schema.get("properties") or {}
                nested = "tags" in ((props.get("metadata") or {}).get("properties") or {})
                self._tools[each] = _Tool(
                    name=name,
                    text_arg=next((a for a in _TEXT_ARGS[each] if a in props), "" if props else _TEXT_ARGS[each][0]),
                    tags_arg="tags" if "tags" in props else "metadata" if nested else "",
                    restore_arg="restore_deleted" if "restore_deleted" in props else "",
                    limit_arg=next((a for a in _LIMIT_ARGS if a in props), ""),
                )
        return self._tools.get(role)

    def search(self, query: str) -> str:
        """The top few results for ``query`` as text, capped; "" when the server has no search tool."""
        tool = self._tool("search")
        if tool is None:
            return ""
        args: dict[str, Any] = {tool.text_arg or _TEXT_ARGS["search"][0]: query}
        if tool.limit_arg:
            args[tool.limit_arg] = _SEARCH_RESULTS
        return _top_results(self._client.call_tool(tool.name, args))[:_CONTEXT_PER_QUERY_CHARS]

    def store(self, content: str, tags: list[str]) -> str:
        """Save ``content``; returns the memory's id for Undo, or "" when the server gave none usable.
        Raises MailError when the server has no store tool or refuses."""
        tool = self._tool("store")
        if tool is None:
            raise MailError("the memory server has no store tool")
        args: dict[str, Any] = {tool.text_arg or _TEXT_ARGS["store"][0]: content}
        if tool.tags_arg:
            args[tool.tags_arg] = {"tags": tags} if tool.tags_arg == "metadata" else tags
        if tool.restore_arg:
            # Every store is Scott's choice (his Save, or auto-save he turned on), so a nugget he
            # unsaved and saves again comes back rather than being refused as deleted.
            args[tool.restore_arg] = True
        return memory_ref(self._client.call_tool(tool.name, args))

    def delete(self, ref: str) -> None:
        """Delete the memory ``ref``. Raises MailError when there is no delete tool or it refuses."""
        tool = self._tool("delete")
        if tool is None:
            raise MailError("the memory server has no delete tool")
        # A delete tool's other arguments are filters; never call it without the one naming the memory.
        if not tool.text_arg or not ref:
            raise MailError("the memory server's delete tool takes no memory id Bento knows")
        self._client.call_tool(tool.name, {tool.text_arg: ref})


def _top_results(text: str) -> str:
    """A search reply's first few results as plain lines: JSON results by their text field, any
    other reply as-is."""
    try:
        parsed = json.loads(text)
    except ValueError:
        return text.strip()
    if isinstance(parsed, dict):
        parsed = next(
            (parsed[k] for k in ("results", "memories", "items") if isinstance(parsed.get(k), list)), [parsed]
        )
    if not isinstance(parsed, list):
        return text.strip()
    lines = []
    for item in parsed[:_SEARCH_RESULTS]:
        body = item.get("content") or item.get("text") or item.get("memory") if isinstance(item, dict) else item
        lines.append(f"- {body}")
    return "\n".join(lines)


def memory_ref(text: str) -> str:
    """The id a store tool returned, from a JSON reply ({id|memory_id|ref|uuid|key}) or an
    'id: ...' phrase; "" when there is none to undo by."""
    try:
        parsed = json.loads(text)
    except ValueError:
        parsed = None
    if isinstance(parsed, list) and parsed:
        parsed = parsed[0]
    if isinstance(parsed, dict):
        found = next((parsed[k] for k in _REF_KEYS if isinstance(parsed.get(k), (str, int))), "")
        if found != "":
            return str(found)
    match = _REF_PATTERN.search(text or "")
    return match.group(1) if match else ""


def sanitize_tags(tags: list[object]) -> list[str]:
    """Tags lowercased to [a-z0-9-], each capped at _TAG_MAX, empties and duplicates dropped."""
    out: list[str] = []
    for tag in tags:
        clean = re.sub(r"-{2,}", "-", re.sub(r"[^a-z0-9-]", "-", str(tag).lower())).strip("-")[:_TAG_MAX]
        if clean and clean not in out:
            out.append(clean)
    return out[:_TAG_COUNT_MAX]


# ---- the digest -----------------------------------------------------------------------------


@dataclass(frozen=True)
class NewsletterMessage:
    """What a newsletter digest needs from one stored message."""

    message_id: str
    account: str
    sender: str
    subject: str
    date: str
    body: str
    links: tuple[tuple[str, str], ...] = ()  # (anchor text, URL) from the HTML body, in order


@dataclass
class Digest:
    """A newsletter's summary, its nuggets (each with its save outcome), and a note for the UI."""

    summary: str
    nuggets: list[dict[str, str]]
    note: str = ""


#: summarize.summarize_newsletter's shape: (settings, account, email text, reader context, model).
NewsletterSummarizer = Callable[[dict[str, Any], str, str, str, str], dict[str, Any] | None]
#: summarize.summarize_message's shape: (settings, account, subject, body, model).
PlainSummarizer = Callable[[dict[str, Any], str, str, str, str], str]


@dataclass(frozen=True)
class NewsletterDigester:
    """Digests newsletters and undoes saved nuggets for one settings snapshot. ``summarize`` and
    ``fallback`` are summarize.summarize_newsletter and summarize_message, so the account's provider
    routing is theirs, unchanged; ``connect`` opens an MCP client (a fake in tests)."""

    settings: dict[str, Any]
    summarize: NewsletterSummarizer
    fallback: PlainSummarizer
    connect: Callable[[dict[str, Any]], Any] = open_memory_client

    def digest(self, message: NewsletterMessage, override: dict[str, Any] | None, model: str) -> Digest:
        """Summarise one newsletter with reader context from the account's memory server and save
        its nuggets there. A reply that isn't the expected JSON falls back to a plain summary and
        saves nothing; an unusable memory server means no context and nothing saved, with the reason."""
        server, reason = memory_server_for(self.settings, message.account, override)
        if server is None:
            return self._without_memory(message, model, reason)
        try:
            with self.connect(server) as client:
                memory = Memory(client, server)
                result = self.summarize(
                    self.settings,
                    message.account,
                    _email_text(message),
                    _reader_context(memory, server, message),
                    model,
                )
                if result is None:
                    return self._plain(message, model)
                nuggets = _prepare_nuggets(message, result["nuggets"])
                if self.settings.get("newsletter_save") == "auto":
                    nuggets = [_save_nugget(memory, server, n) for n in nuggets]
                return Digest(result["summary"], nuggets)
        except (MailError, ConfigError) as exc:
            return self._without_memory(message, model, f"the memory server couldn't be reached ({exc})")

    def save(self, account: str, override: dict[str, Any] | None, nugget: dict[str, Any]) -> dict[str, Any]:
        """Save one kept nugget ({memory_text, tags}) to the account's memory server, returning it
        with memory_ref and saved_at, or with the error it wasn't saved for."""
        server, reason = memory_server_for(self.settings, account, override)
        if server is None:
            return {**nugget, "error": reason}
        try:
            with self.connect(server) as client:
                return _save_nugget(Memory(client, server), server, nugget)
        except (MailError, ConfigError) as exc:
            return {**nugget, "error": f"the memory server couldn't be reached ({exc})"}

    def undo(self, account: str, override: dict[str, Any] | None, ref: str) -> str:
        """Delete a saved nugget from the account's memory server. "" on success, else why not."""
        server, reason = memory_server_for(self.settings, account, override)
        if server is None:
            return reason
        try:
            with self.connect(server) as client:
                Memory(client, server).delete(ref)
        except (MailError, ConfigError) as exc:
            return f"the memory server refused the delete ({exc})"
        return ""

    def _without_memory(self, message: NewsletterMessage, model: str, reason: str) -> Digest:
        """No usable memory server: summarise without reader context and save nothing, saying why."""
        result = self.summarize(self.settings, message.account, _email_text(message), "", model)
        if result is None:
            return self._plain(message, model)
        nuggets = [{**n, "error": reason} for n in _prepare_nuggets(message, result["nuggets"])]
        return Digest(result["summary"], nuggets, f"Nuggets can't be saved: {reason}.")

    def _plain(self, message: NewsletterMessage, model: str) -> Digest:
        """The model's reply wasn't usable newsletter JSON: a normal summary, nothing saved."""
        summary = self.fallback(self.settings, message.account, message.subject, message.body, model)
        return Digest(summary, [], "No nuggets: the summary came back in the wrong shape.")


def _email_text(message: NewsletterMessage) -> str:
    links = "\n".join(f"[{i}] {text} <{url}>" for i, (text, url) in enumerate(message.links, 1))
    return f"Subject: {message.subject}\n\n{message.body}" + (f"\n\nLINKS:\n{links}" if links else "")


class _LinkCollector(HTMLParser):
    """Each http(s) anchor's href and visible text, in document order."""

    def __init__(self) -> None:
        super().__init__()
        self.links: list[tuple[str, str]] = []
        self._href = ""
        self._text: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "a":
            self._href = next((v or "" for k, v in attrs if k == "href"), "").strip()
            self._text = []

    def handle_data(self, chunk: str) -> None:
        if self._href:
            self._text.append(chunk)

    def handle_endtag(self, tag: str) -> None:
        if tag == "a" and self._href:
            self.links.append((" ".join("".join(self._text).split()), self._href))
            self._href = ""


def article_links(html: str) -> tuple[tuple[str, str], ...]:
    """The links a newsletter's HTML points readers at, for nuggets to cite: http(s) only, each URL
    once, without unsubscribe and preference links, capped so the prompt stays small."""
    collector = _LinkCollector()
    collector.feed(html or "")
    out: dict[str, str] = {}
    for text, url in collector.links:
        lowered = f"{text} {url}".lower()
        if not url.startswith(("http://", "https://")) or any(w in lowered for w in _LINK_SKIP_WORDS):
            continue
        if url not in out or (text and not out[url]):
            out[url] = text[:_LINK_TEXT_CHARS]
    return tuple((text, url) for url, text in out.items())[:_LINKS_MAX]


def _reader_context(memory: Memory, server: dict[str, Any], message: NewsletterMessage) -> str:
    """What the memory server knows about the reader and about this newsletter's topic, capped."""
    about_reader = memory.search(str(server.get("context_query") or DEFAULT_CONTEXT_QUERY))
    lead = " ".join(message.body.split())[:_EMAIL_LEAD_CHARS]
    about_topic = memory.search(f"{message.subject} {lead}".strip())
    return "\n".join(part for part in (about_reader, about_topic) if part)[:_CONTEXT_TOTAL_CHARS]


def _public_host(host: str) -> bool:
    """True when every address ``host`` resolves to is on the public internet. Newsletter links are
    untrusted, so Bento never follows one to its own network, the gateway, or a loopback."""
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        return False
    return bool(infos) and all(ipaddress.ip_address(info[4][0]).is_global for info in infos)


def strip_tracking(url: str) -> str:
    """``url`` without campaign-tracking query parameters (utm_* and kin) or a fragment."""
    parts = urlsplit(url)
    kept = [
        (k, v)
        for k, v in parse_qsl(parts.query, keep_blank_values=True)
        if not k.lower().startswith(_TRACKING_PARAM_PREFIXES)
    ]
    return urlunsplit(parts._replace(query=urlencode(kept), fragment=""))


def resolve_article_url(url: str, transport: httpx.BaseTransport | None = None) -> str:
    """The real article behind a newsletter's click-tracking link: its redirects followed one hop at
    a time, never to a non-public address, then tracking parameters stripped. A hop that fails stops
    the walk at the last address reached. This is a click as far as the sender can tell, so it runs
    only when Scott saves a nugget."""
    current = url
    with httpx.Client(follow_redirects=False, timeout=_RESOLVE_TIMEOUT_SECONDS, transport=transport) as client:
        for _ in range(_REDIRECT_HOPS):
            parts = urlsplit(current)
            if parts.scheme not in ("http", "https") or not _public_host(parts.hostname or ""):
                break
            try:
                with client.stream("GET", current) as resp:
                    location = resp.headers.get("location", "") if resp.is_redirect else ""
            except httpx.HTTPError:
                break
            if not location:
                break
            current = urljoin(current, location)
    return strip_tracking(current)


def _prepare_nuggets(message: NewsletterMessage, nuggets: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Each nugget, not yet saved, with its article URL (the link the model cited) and the text a
    save stores: the fact, where it came from, the article, and why it matters."""
    out = []
    for nugget in nuggets:
        cited = nugget.get("link", 0)
        url = message.links[cited - 1][1] if 0 < cited <= len(message.links) else ""
        article = f"; article: {url}" if url else ""
        memory_text = (
            f"{nugget['text']} (from {message.sender}, {message.subject}, {message.date}{article}; "
            f"why: {nugget['why']})"
        )
        out.append(
            {
                **nugget,
                "url": url,
                "memory_text": memory_text,
                "memory_ref": "",
                "saved_at": "",
                "error": "",
            }
        )
    return out


def _save_nugget(memory: Memory, server: dict[str, Any], nugget: dict[str, Any]) -> dict[str, Any]:
    """Store one nugget: it comes back with its memory_ref ("" when the server gave none) and
    saved_at, or with the error it wasn't saved for."""
    tags = sanitize_tags([*server.get("default_tags", []), "bento", "newsletter", *nugget.get("tags", [])])
    try:
        ref = memory.store(nugget.get("memory_text") or nugget["text"], tags)
    except MailError as exc:
        return {**nugget, "error": str(exc)}
    return {**nugget, "memory_ref": ref, "saved_at": datetime.now(UTC).isoformat(), "error": ""}
