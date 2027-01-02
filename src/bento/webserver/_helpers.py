# SPDX-License-Identifier: AGPL-3.0-or-later
"""Pure, free-function helpers shared by the web server's route modules."""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from email.parser import HeaderParser
from email.utils import getaddresses
from typing import Any, TypedDict, cast
from urllib.parse import unquote

from bento.newsletter import (
    SAVE_MODES,
    account_side,
    memory_server_for,
    validate_memory_server,
)
from bento.sources import SOURCES
from bento.sources._contract import Placement
from bento.store import (
    Account,
    LabelRow,
    StoredMessage,
)

from ._constants import (
    _AVATAR_FETCH_TIMEOUT,
    _AVATAR_MAX_BYTES,
    _AVATAR_TTL,
    _COMPRESSIBLE_TYPES,
    _SYSTEM_FOLDER_VIEW_LABELS,
    GZIP_MIN_BYTES,
)

#: A parked source control the extension never collects (it is disconnected or has stopped polling)
#: is dropped after this many seconds, so repeated control requests cannot grow the queue without end.
_CONTROL_TTL_SECONDS = 120.0


def _prune_controls(controls: dict[str, dict[str, object]], now: float) -> dict[str, dict[str, object]]:
    """The pending controls still within their TTL (``now`` is a monotonic clock). Keyed by account,
    so the queue holds at most one control per account and is bounded regardless of how many a
    disconnected client enqueues."""
    return {acct: c for acct, c in controls.items() if now - cast(float, c["parked_at"]) <= _CONTROL_TTL_SECONDS}


def _version_tuple(s: str) -> tuple[int, ...]:
    """A dotted version string to a comparable int tuple; non-numeric parts become 0."""
    out: list[int] = []
    for part in (s or "").split("."):
        try:
            out.append(int(part))
        except ValueError:
            out.append(0)
    return tuple(out)


def _version_lt(a: str, b: str) -> bool:
    """True when version a is strictly older than b (semver-ish, numeric compare, zero-padded)."""
    ta, tb = _version_tuple(a), _version_tuple(b)
    width = max(len(ta), len(tb))
    ta += (0,) * (width - len(ta))
    tb += (0,) * (width - len(tb))
    return ta < tb


def _accepts_gzip(accept_encoding: str | None) -> bool:
    """Whether a client's Accept-Encoding header asks for gzip (and has not disabled it with q=0)."""
    for part in (accept_encoding or "").split(","):
        token = part.strip().lower()
        if not token:
            continue
        coding, _, params = token.partition(";")
        if coding.strip() not in ("gzip", "*"):
            continue
        q = 1.0
        for param in params.split(";"):
            name, _, value = param.strip().partition("=")
            if name.strip() == "q":
                try:
                    q = float(value)
                except ValueError:
                    q = 0.0
        if q > 0:
            return True
    return False


def _is_compressible(content_type: str, body_len: int) -> bool:
    """Whether a response of this content type and size is worth gzipping."""
    base = content_type.split(";", maxsplit=1)[0].strip().lower()
    return base in _COMPRESSIBLE_TYPES and body_len >= GZIP_MIN_BYTES


def _merge_vary(existing: str | None, token: str) -> str:
    """Add ``token`` to a Vary header, keeping any values already there (case-insensitive, no dup)."""
    values = [v.strip() for v in (existing or "").split(",") if v.strip()]
    if not any(v.lower() == token.lower() for v in values):
        values.append(token)
    return ", ".join(values)


def _static_cache_control(rel: str) -> str:
    """Cache policy for a /static/<rel> asset. Vendored, version-stable assets (the PatternFly
    bundle and everything under assets/ -- fonts, icons, logos) are safe to cache for a year and
    never revalidate: a dependency bump ships a new container and a new service-worker precache.
    Bento's own HTML/JS/CSS changes every release and is NOT fingerprinted, so it must revalidate
    (no-cache) to avoid serving a stale shell after a deploy."""
    normalized = rel.lstrip("/")
    if normalized == "patternfly.min.css" or normalized.startswith("assets/"):
        return "public, max-age=31536000, immutable"
    return "no-cache"


@dataclass
class Response:
    """What a route produces; the handler writes it verbatim."""

    status: int
    body: bytes
    content_type: str = "application/json"
    extra_headers: dict[str, str] = field(default_factory=dict)


def _json(status: int, payload: object, origin: str | None = None) -> Response:
    return Response(status, json.dumps(payload).encode("utf-8"), "application/json", _cors_headers(origin))


def _messages_removal_floor(raw: object) -> str | None:
    """The Messages inbox-truth removal floor as a UTC ISO-8601 string, from the epoch-seconds value the
    extension sends (the oldest drawn conversation's time, already rounded up). None for anything missing
    or unusable, so the caller degrades to an add-only pass rather than sweep a list it cannot trust.
    Matches the `datetime.fromtimestamp(ts, UTC).isoformat()` shape store.py stamps into ts_utc, so the
    string compares correctly against it."""
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    if raw <= 0:
        return None
    try:
        return datetime.fromtimestamp(float(raw), UTC).isoformat()
    except (OverflowError, OSError, ValueError):
        return None


def _resolve_chat_removal_floor(
    parsed: dict[str, object], source: str, removals: bool, window_floor: str
) -> tuple[bool, str]:
    """Resolve (removals, floor) for an inbox-truth sweep. For a DOM-scraped chat source (Messages,
    Messenger or LinkedIn) a removal pass must sweep only NEWER than the extension's drawn-list floor (the
    oldest drawn conversation, rounded up), so use the newer of that and the account's window floor; when
    no usable floor was sent, degrade to an add-only pass rather than risk emptying a virtualised list.
    Slack sends how far back it searched, which bounds a pass the same way: the lookback may have been
    raised since that search began, and what it never looked for must not be taken for gone. A no-op for
    every other source. Read off ``SourceDescriptor.placement`` (a2892), not a source name: a source
    resolves a client floor when it is one (``client_floor``) and that floor will be USED -- for the
    removal (``removals``) or for a window-floored ADD (a non-DOM source's add arm, ``not dom_list``)."""
    place = SOURCES[source].placement if source in SOURCES else Placement()
    if not (place.client_floor and (removals or not place.dom_list)):
        return removals, window_floor
    messages_floor = _messages_removal_floor(parsed.get("floor"))
    if messages_floor is None:
        return False, window_floor
    if messages_floor > window_floor:
        return removals, messages_floor
    return removals, window_floor


def _avatar_fresh(fetched_at: str) -> bool:
    """Whether a cached avatar's timestamp is within the TTL. A bad/absent timestamp is stale."""
    try:
        return datetime.now(UTC) - datetime.fromisoformat(fetched_at) < _AVATAR_TTL
    except (ValueError, TypeError):
        return False


def _fetch_avatar_bytes(url: str) -> tuple[bytes, str] | None:
    """Fetch an avatar's bytes from Slack's CDN. Returns ``(data, content_type)`` for a 2xx image, or
    None on any failure. Redirects are refused (so a CDN URL can't bounce the server to an internal
    host), the read is size-capped, and only an ``image/*`` response is accepted. Never raises."""

    class _NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *_args: object, **_kwargs: object) -> None:
            return None

    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(url, timeout=_AVATAR_FETCH_TIMEOUT) as resp:
            content_type = resp.headers.get("Content-Type", "").split(";")[0].strip().lower()
            if not content_type.startswith("image/"):
                return None
            image_bytes = resp.read(_AVATAR_MAX_BYTES + 1)
            if not image_bytes or len(image_bytes) > _AVATAR_MAX_BYTES:
                return None
            return image_bytes, content_type
    except (urllib.error.URLError, OSError, ValueError):
        return None


def _cors_headers(origin: str | None) -> dict[str, str]:
    """Allow the Chrome extension's own origin to call the local endpoints, and nothing
    else. A plain web page gets no CORS grant, so it cannot drive the local ingest."""
    if origin and origin.startswith("chrome-extension://"):
        return {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Vary": "Origin",
        }
    return {}


def _int_param(query: dict[str, list[str]], name: str, default: int) -> int:
    values = query.get(name)
    if not values:
        return default
    try:
        return int(values[0])
    except ValueError:
        return default


def _strings(value: object) -> list[str]:
    """The strings in a JSON list; nothing for anything else."""
    return [item for item in value if isinstance(item, str)] if isinstance(value, list) else []


def _str_param(query: dict[str, list[str]], name: str, default: str) -> str:
    values = query.get(name)
    return values[0] if values else default


def _size_words(size: int) -> str:
    """A file's size in words, "1.2 KB"; "" when it isn't known."""
    if size <= 0:
        return ""
    if size < 1024:
        return f"{size} B"
    kilobytes = size / 1024
    amount, unit = (kilobytes, "KB") if round(kilobytes, 1) < 1024 else (kilobytes / 1024, "MB")
    return f"{amount:.1f}".removesuffix(".0") + f" {unit}"


def _reported_turn(item: dict[str, object]) -> int | None:
    """Which hand-out of an action or send a report is for; None from an extension too old to say."""
    turn = item.get("turn")
    return turn if isinstance(turn, int) and not isinstance(turn, bool) else None


def _diag_shape(value: object) -> str:
    """A privacy-safe descriptor of one diag value for the server log. Scalars (bool/int/float/
    None) ARE the diagnostic signal, so they go in verbatim via repr; a string is reduced to its
    length (``str[42]``) and a list/dict to its length (``list[3]`` / ``dict[2]``), so a verbatim
    subject, address or body snippet never reaches the log. The docstring's "no message content"
    promise rides on this: only shapes and scalars are logged, never client-supplied text."""
    if isinstance(value, bool) or value is None or isinstance(value, (int, float)):
        return repr(value)
    if isinstance(value, str):
        return f"str[{len(value)}]"
    if isinstance(value, list):
        return f"list[{len(value)}]"
    if isinstance(value, dict):
        return f"dict[{len(value)}]"
    return type(value).__name__


def _json_object_body(body: bytes, origin: str | None) -> dict[str, object] | Response:
    """Parse a request body as a JSON object, or return the 400 Response to send back.
    Shared by the POST routes that take a JSON object (ingest, settings)."""
    try:
        payload = json.loads(body or b"{}")
    except json.JSONDecodeError:
        return _json(400, {"error": "invalid JSON"}, origin)
    if not isinstance(payload, dict):
        return _json(400, {"error": "body must be a JSON object"}, origin)
    return payload


def _report_results(body: bytes, origin: str | None) -> list[dict[str, Any]] | Response:
    """Parse a ``{"results": [...]}`` outcome-report body, returning the items worth acting
    on: dicts carrying a valid integer (not bool) ``id``. A non-list ``results`` is a 400.
    Shared opening of the send/action outcome endpoints."""
    parsed = _json_object_body(body, origin)
    if isinstance(parsed, Response):
        return parsed
    raw_results = parsed.get("results")
    if not isinstance(raw_results, list):
        return _json(400, {"error": "results must be a list"}, origin)
    return [
        item
        for item in raw_results
        if isinstance(item, dict) and not isinstance(item.get("id"), bool) and isinstance(item.get("id"), int)
    ]


def _validate_settings_partial(partial: dict[str, object]) -> str | None:  # noqa: C901, PLR0912, PLR0911 -- _validate_settings_partial checks each settings key independently
    """Check a partial settings object's shape, returning an error message or None.

    Only the provided keys are checked; a partial may carry any subset. Types must match
    the settings contract: boolean source toggles, string model fields, an integer
    ``sync_interval_seconds`` (a bool is not accepted for it)."""
    sources = partial.get("sources")
    if sources is not None:
        if not isinstance(sources, dict):
            return "sources must be an object"
        for key in ("gmail", "slack", "messages", "messenger", "linkedin"):
            if key in sources and not isinstance(sources[key], bool):
                return f"sources.{key} must be a boolean"
    model = partial.get("model")
    if model is not None:
        if not isinstance(model, dict):
            return "model must be an object"
        for key in ("backend", "project", "region", "model"):
            if key in model and not isinstance(model[key], str):
                return f"model.{key} must be a string"
        roles = model.get("roles")
        if roles is not None:
            if not isinstance(roles, dict):
                return "model.roles must be an object"
            for role_name, role_cfg in roles.items():
                if not isinstance(role_cfg, dict):
                    return f"model.roles.{role_name} must be an object"
                for rk, rv in role_cfg.items():
                    if not isinstance(rv, str):
                        return f"model.roles.{role_name}.{rk} must be a string"
    interval = partial.get("sync_interval_seconds")
    if interval is not None and (isinstance(interval, bool) or not isinstance(interval, int)):
        return "sync_interval_seconds must be an integer"
    window = partial.get("sync_window_days")
    if window is not None and (isinstance(window, bool) or not isinstance(window, int)):
        return "sync_window_days must be an integer"
    if isinstance(window, int) and not isinstance(window, bool) and window < 0:
        return "sync_window_days must be zero (all mail) or a positive number of days"
    memory_server = partial.get("memory_server")
    if memory_server is not None and validate_memory_server(memory_server):
        return validate_memory_server(memory_server)
    if "newsletter_save" in partial and partial["newsletter_save"] not in SAVE_MODES:
        return "newsletter_save must be 'manual' or 'auto'"
    allowlist = partial.get("openrouter_accounts")
    if allowlist is not None and (not isinstance(allowlist, list) or not all(isinstance(a, str) for a in allowlist)):
        return "openrouter_accounts must be a list of account address strings"
    self_avatar = partial.get("self_avatar")
    if self_avatar is not None:
        if not isinstance(self_avatar, dict):
            return "self_avatar must be an object"
        source = self_avatar.get("source")
        if source is not None and source not in ("name", "username", "manual"):
            return "self_avatar.source must be 'name', 'username' or 'manual'"
        if "letter" in self_avatar and not isinstance(self_avatar["letter"], str):
            return "self_avatar.letter must be a string"
    messages_mirror = partial.get("messages_mirror")
    if messages_mirror is not None:
        if not isinstance(messages_mirror, dict):
            return "messages_mirror must be an object"
        for key in ("enabled", "dry_run"):
            if key in messages_mirror and not isinstance(messages_mirror[key], bool):
                return f"messages_mirror.{key} must be a boolean"
    # messenger_mirror shares messages_mirror's optional {enabled, dry_run} boolean shape (S9a/D1).
    messenger_mirror = partial.get("messenger_mirror")
    if messenger_mirror is not None:
        if not isinstance(messenger_mirror, dict):
            return "messenger_mirror must be an object"
        for key in ("enabled", "dry_run"):
            if key in messenger_mirror and not isinstance(messenger_mirror[key], bool):
                return f"messenger_mirror.{key} must be a boolean"
    return None


def _account_provider(address: str, settings: dict[str, object]) -> str:
    """The provider this account's mail is allowed to reach, fail-closed. Thin wrapper over
    models.provider_for so the JSON layer has a single call; returns 'vertex' if the model deps
    can't be imported (the safe default)."""
    try:
        from bento.models import provider_for  # noqa: PLC0415 -- lazy, avoids import cost on hot paths
    except ImportError:
        return "vertex"
    return provider_for(address, settings)


def _openrouter_key_present() -> bool:
    """Whether the OpenRouter key is mounted. The Settings UI pairs this with ``provider`` to decide
    whether an OpenRouter account can summarise; without it the accounts list carried no key signal and
    a personal account wrongly showed 'add a key' with the Summary tab disabled. Fail-closed to False."""
    try:
        from bento.models import read_openrouter_key  # noqa: PLC0415 -- lazy, matches _account_provider
    except ImportError:
        return False
    return bool(read_openrouter_key())


def _recipients_json(eml: str, to_line: str) -> dict[str, list[dict[str, str]]]:
    """A message's To and Cc recipients as name/address pairs, read from its headers (the stored
    To line when its source carries none)."""
    headers = HeaderParser().parsestr(eml or "", headersonly=True)
    return {
        field: [
            {"name": name, "address": address} for name, address in getaddresses([str(value or "")]) if name or address
        ]
        for field, value in (("to", headers.get("To") or to_line), ("cc", headers.get("Cc")))
    }


def _own_unread(message: StoredMessage, account: str) -> bool:
    """Whether this is his own message, listed by Gmail but not read yet, so Bento can't tell who it went to. Every
    answer he sends is like that for its first seconds."""
    sent = _recipients_json(message.eml, message.to)
    return message.from_address.casefold() == account.casefold() and not any(sent.values())


def _reply_all_to(messages: list[StoredMessage], account: str) -> StoredMessage:
    """The message a Gmail Reply all answers: the latest, unless that is his own to one person, like a private answer
    to whoever wrote to the group. Then it is the group's message before it, or Reply all would reach one person."""
    for message in reversed(messages):
        sent = [person["address"] for people in _recipients_json(message.eml, message.to).values() for person in people]
        everyone = {address.casefold() for address in [message.from_address, *sent]} - {account.casefold()}
        if len(everyone) > 1 or not sent:  # with nobody read, the editor says the list may be short
            return message
        if message.from_address.casefold() != account.casefold():
            break
    return messages[-1]


def _reply_recipients(messages: list[StoredMessage], account: str, everyone: bool) -> dict[str, str]:
    """To and Cc for a reply in a Gmail conversation, as Gmail itself fills them in: the sender (or the Reply-To they
    asked for), and for Reply all everyone else on the message in Cc. A reply to one's own mail goes on to the
    people it went to. A reply goes to exactly these people, so nobody may be missing. His own message that isn't read
    yet names nobody to answer, so it is passed over, and the editor says to check the people (a2963). Reply all also
    says so when Bento hasn't read who else got the message it answers, and names that message, since Gmail has no
    Reply all under one that went to one person."""
    known = [message for message in messages if not _own_unread(message, account)] or messages
    message = _reply_all_to(known, account) if everyone else known[-1]

    def addresses(*pairs: list[dict[str, str]]) -> list[str]:
        return list(dict.fromkeys(p["address"] for people in pairs for p in people if "@" in p["address"]))

    sent = _recipients_json(message.eml, message.to)
    asked = HeaderParser().parsestr(message.eml or "", headersonly=True).get_all("Reply-To") or []
    reply_to = [address for _, address in getaddresses([str(value) for value in asked]) if "@" in address]
    mine = message.from_address.casefold() == account.casefold()
    to = addresses(sent["to"]) if mine else reply_to
    to = to or ([] if _own_unread(message, account) else [message.from_address])
    skip = {address.casefold() for address in [*to, account]}
    rest = addresses(sent["cc"]) if mine else addresses(sent["to"], sent["cc"])
    cc = [address for address in rest if address.casefold() not in skip] if everyone else []
    passed_over = any(_own_unread(m, account) for m in messages[messages.index(message) :])
    unread = {"recipients_unread": "yes"} if passed_over or (everyone and not any(sent.values())) else {}
    answers = {"reply_to_message_id": message.message_id.removeprefix("gmail:")} if everyone else {}
    return {"to": ", ".join(to), "cc": ", ".join(cc), **answers, **unread}


def _account_json(account: Account, settings: dict[str, object]) -> dict[str, object]:
    """One detected account for the Accounts API and the nav."""
    descriptor = SOURCES.get(account.kind)
    return {
        "id": account.id,
        "kind": account.kind,
        # ``driver`` is the public name for ``kind`` (spec 003 §3.3): the registered plugin this
        # account reads through. ``url`` is the page it syncs from ('' until learned); the pattern a
        # stored URL must match and an example of one are shown in Settings next to the field.
        "driver": account.kind,
        "url": account.url,
        "url_pattern": descriptor.url_pattern if descriptor else "",
        "url_example": descriptor.url_example if descriptor else "",
        "address": account.address,
        "display_name": account.display_name,
        "color": account.color,
        "enabled": account.enabled,
        # None = inherit the global window; 0 = all mail; N = days. The Settings page shows/edits this.
        "lookback_days": account.lookback_days,
        # The window that applies once inheritance is resolved; the Slack history search reads this.
        "lookback_days_effective": account.lookback_days
        if account.lookback_days is not None
        else settings.get("sync_window_days", 0),
        # Which reading tab opens first for this account's conversations. ``default_tab`` is the raw
        # setting ('' = inherit); ``default_tab_effective`` resolves the per-source default the UI uses.
        "default_tab": account.default_tab,
        "default_tab_effective": account.default_tab
        or ("original" if account.kind in ("slack", "messages", "messenger", "linkedin") else "summary"),
        # Per-account AI model overrides ('' = provider's role default). ``provider`` is derived from
        # the address fail-closed (personal allowlist -> OpenRouter, else Vertex); the picker loads the
        # matching model list from /api/models?account=, and a PATCH id must match this provider.
        "summarizer_model": account.summarizer_model,
        "drafter_model": account.drafter_model,
        "provider": _account_provider(account.address, settings),
        # Whether the OpenRouter key is mounted; the UI pairs this with ``provider`` to enable summaries
        # and the model dropdowns for a personal (OpenRouter) account.
        "openrouter_key_present": _openrouter_key_present(),
        # Newsletter nuggets: on since newsletter_enabled_at; the account's own memory server (None =
        # the Bento default); its side; and why no memory server can be used ('' = it can).
        "newsletter_nuggets": bool(account.newsletter_enabled_at),
        "newsletter_enabled_at": account.newsletter_enabled_at,
        "memory_server": account.memory_server,
        "memory_side": account_side(account.address, settings),
        "memory_status": memory_server_for(settings, account.address, account.memory_server)[1],
    }


class _AccountUpdateFields(TypedDict, total=False):
    """The validated keyword args for ``Store.update_account``: each key's type matches the
    matching ``update_account`` parameter so the ``**fields`` call type-checks."""

    enabled: bool
    display_name: str
    color: str
    lookback_days: int | None
    default_tab: str
    summarizer_model: str
    drafter_model: str
    status: str
    memory_server: object
    newsletter_enabled_at: str
    url: str


def _account_update_fields(parsed: dict[str, object]) -> tuple[_AccountUpdateFields, str | None]:  # noqa: C901, PLR0912, PLR0911, PLR0915 -- _account_update_fields validates each account PATCH key independently
    """Validate a PATCH /api/accounts body into keyword args for ``Store.update_account``, or
    return an error. Only the keys present are checked and passed through. An unknown key is a 400
    rather than silently ignored, so a client never reads a dropped field as accepted -- in
    particular ``provider`` is derived fail-closed from the address and cannot be set here."""
    writable = {
        "enabled",
        "display_name",
        "color",
        "lookback_days",
        "default_tab",
        "summarizer_model",
        "drafter_model",
        "status",
        "memory_server",
        "newsletter_nuggets",
        "url",
    }
    unknown = [k for k in parsed if k not in writable]
    if unknown:
        if "provider" in unknown:
            return {}, "provider is derived from the account and cannot be set"
        return {}, f"unknown field(s): {', '.join(sorted(unknown))}"
    fields: _AccountUpdateFields = {}
    if "enabled" in parsed:
        value = parsed["enabled"]
        if not isinstance(value, bool):
            return {}, "enabled must be a boolean"
        fields["enabled"] = value
    if "display_name" in parsed:
        value = parsed["display_name"]
        if not isinstance(value, str) or not value.strip():
            return {}, "display_name must be a non-empty string"
        fields["display_name"] = value.strip()
    if "color" in parsed:
        value = parsed["color"]
        if not isinstance(value, str):
            return {}, "color must be a string"
        fields["color"] = value
    if "lookback_days" in parsed:
        value = parsed["lookback_days"]
        # null clears the override (inherit the global default); an int >= 0 sets it (0 = all mail).
        if value is None:
            fields["lookback_days"] = None
        elif isinstance(value, bool) or not isinstance(value, int) or value < 0:
            return {}, "lookback_days must be null or a non-negative integer"
        else:
            fields["lookback_days"] = value
    if "default_tab" in parsed:
        value = parsed["default_tab"]
        # '' inherits the per-source default; 'summary'/'original' pin it.
        if value not in ("", "summary", "original"):
            return {}, "default_tab must be '', 'summary', or 'original'"
        fields["default_tab"] = value
    if "url" in parsed:
        value = parsed["url"]
        # '' clears the URL back to unlearned; a non-empty value must match the driver's pattern, which
        # needs the account's kind and so is checked in _account_update where the row has been loaded.
        if not isinstance(value, str):
            return {}, "url must be a string"
        fields["url"] = value.strip()
    for model_field in ("summarizer_model", "drafter_model"):
        if model_field in parsed:
            value = parsed[model_field]
            # '' uses the provider's role default; a model id pins it. The provider match (id shape
            # vs the account's provider) is enforced in _account_update, which knows the address.
            if not isinstance(value, str):
                return {}, f"{model_field} must be a string"
            fields[model_field] = value.strip()
    if "status" in parsed:
        value = parsed["status"]
        # Approving turns the account on (it starts syncing); dismissing keeps it off for good.
        # 'pending' is only ever set by detection, never by a client.
        if value not in ("approved", "dismissed"):
            return {}, "status must be 'approved' or 'dismissed'"
        fields["status"] = value
        fields["enabled"] = value == "approved"
    if "memory_server" in parsed:
        # null goes back to the Bento-wide default; an object is this account's own server.
        value = parsed["memory_server"]
        problem = None if value is None else validate_memory_server(value)
        if problem:
            return {}, problem
        fields["memory_server"] = value
    if "newsletter_nuggets" in parsed:
        value = parsed["newsletter_nuggets"]
        if not isinstance(value, bool):
            return {}, "newsletter_nuggets must be a boolean"
        # Turning it on stamps now: only newsletters dated after it are digested in the background.
        fields["newsletter_enabled_at"] = datetime.now(UTC).isoformat() if value else ""
    return fields, None


def _label_json(label: LabelRow) -> dict[str, object]:
    """A full label for the labels API and create/update replies, including its count."""
    return {
        "id": label.id,
        "name": label.name,
        "path": label.path,
        "parent_id": label.parent_id,
        "color": label.color,
        "count": label.count,
        # Per-account (labels_for_account): True when the label has no Gmail source here, so the
        # picker can mark it as Bento-only. False for the account-agnostic label lists.
        "local_only": label.local_only,
        # Per-account: True when the label has a Gmail source here but its Gmail id isn't learned yet
        # (an empty label), so the picker can say it won't reach Gmail until it has mail.
        "mirror_pending": label.mirror_pending,
    }


def _chip_json(label: LabelRow) -> dict[str, object]:
    """A label chip for enriching a thread row or a message: no count, no nesting id."""
    return {"id": label.id, "name": label.name, "path": label.path, "color": label.color}


def _label_update_fields(parsed: dict[str, object]) -> tuple[dict[str, object], str | None]:
    """Validate a PATCH /api/labels body into keyword arguments for ``Store.update_label``,
    or return an error message. Only the keys present are checked and passed through, so an
    omitted field is left unchanged; an explicit ``parent_id: null`` makes the label a root."""
    fields: dict[str, object] = {}
    if "name" in parsed:
        name = parsed["name"]
        if not isinstance(name, str) or not name.strip():
            return {}, "name must be a non-empty string"
        fields["name"] = name
    if "color" in parsed:
        color = parsed["color"]
        if not isinstance(color, str):
            return {}, "color must be a string"
        fields["color"] = color
    if "parent_id" in parsed:
        parent_id = parsed["parent_id"]
        if parent_id is not None and (isinstance(parent_id, bool) or not isinstance(parent_id, int)):
            return {}, "parent_id must be an integer or null"
        fields["parent_id"] = parent_id
    return fields, None


def _batch_view(payload: dict[str, object]) -> str:
    """The Gmail view an ingest batch was scraped from, normalised: the URL hash without its
    leading '#' and without a paging suffix (e.g. "#inbox/p2" -> "inbox", "#label/Events/p3" ->
    "label/Events", "sent"). Empty when the batch does not say."""
    view = payload.get("view")
    if not isinstance(view, str):
        return ""
    base = view.lstrip("#").strip()
    return re.sub(r"/p\d+$", "", base)


def _read_began_at(payload: dict[str, object]) -> str | None:
    """When the read behind this post began, by this server's clock, or None when the post doesn't say (a tab from
    before the extension reloaded). The browser may be on another computer whose clock runs ahead, so the read
    (``observed_at``) also counts as no later than it was before the post was sent (``sent_at``)."""
    try:
        observed, sent = (datetime.fromisoformat(str(payload.get(key))) for key in ("observed_at", "sent_at"))
        by_age = datetime.now(UTC) - max(sent - observed, timedelta(0))
        return min(observed, by_age).astimezone(UTC).isoformat(timespec="microseconds")
    except (ValueError, TypeError, OverflowError):
        return None


def _raw_source_labels(raw: object) -> list[str]:
    """The source_labels list on one raw ingest message (the Gmail labels on that row)."""
    if not isinstance(raw, dict):
        return []
    value = raw.get("source_labels")
    return [item for item in value if isinstance(item, str)] if isinstance(value, list) else []


def _unsent_slack_message(raw: object, default_source: str) -> bool:
    """Whether an ingested message is a Slack one under an id Slack never gives a message it has (digits.digits)."""
    if not isinstance(raw, dict) or (raw.get("source") or default_source) != "slack":
        return False
    given = raw.get("source_message_id")
    return isinstance(given, str) and bool(given) and not re.fullmatch(r"\d+\.\d+", given)


def _folded_view_label(view: str) -> str:
    """The label an older extension folds onto EVERY row it scraped in a given view -- the label's
    own path for a #label/X view, the reserved path for a system folder, "Category/X" for a category.
    We reject exactly this label at ingest: folding "the current view's label" is unsafe because
    Gmail moves the URL hash before the list re-renders, so a stale render stamps the view's label
    onto rows that aren't in it (5 inbox rows wrongly carried "Professional"). Per-row chips Gmail
    actually draws are kept; real label membership comes from the confirmed #search/label:X path.
    "" when the view has no folded label (inbox, search, all, unknown)."""
    if view.startswith("label/"):
        seg = re.sub(r"/p\d+$", "", view[len("label/") :])
        try:
            return unquote(seg)
        except (ValueError, TypeError):
            return seg
    if view in _SYSTEM_FOLDER_VIEW_LABELS:
        return _SYSTEM_FOLDER_VIEW_LABELS[view]
    if view.startswith("category/"):
        token = view[len("category/") :].split("/", maxsplit=1)[0]
        return "Category/" + token.capitalize() if token else ""
    return ""


def _inbox_membership(source: str, view: str, source_labels: list[str]) -> bool | None:
    """Whether a scraped message is in its account's inbox, mirroring Gmail. Slack messages
    are always in the inbox for now. A Gmail message is in the inbox if it carries the INBOX
    label or was seen in the inbox view; if it was seen in a specific non-inbox view (a label,
    search, sent, all...) it is not. An unknown view (the extension did not say) returns None,
    leaving the stored membership unchanged. Only a source that declares ``placement.server_view_membership``
    (Gmail) infers membership from the view; every other source is always in the inbox here (a2892)."""
    place = SOURCES[source].placement if source in SOURCES else Placement()
    if not place.server_view_membership:
        return True
    if "INBOX" in source_labels:
        return True
    if view == "inbox":
        return True
    # Gmail's inbox categories (#category/promotions ...) are tabs over the inbox, not separate
    # folders: a message seen in a category view is in the inbox.
    if view.startswith("category/"):
        return True
    if view == "":
        return None
    return False


def _int_list(value: object) -> list[int]:
    """The integers in a JSON list, ignoring anything else (and booleans, which are ints
    in Python but never a label id). A non-list is an empty list."""
    if not isinstance(value, list):
        return []
    return [item for item in value if isinstance(item, int) and not isinstance(item, bool)]
