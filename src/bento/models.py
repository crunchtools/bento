# SPDX-License-Identifier: AGPL-3.0-or-later
"""Discover and probe the Anthropic models this deployment can actually call on Vertex.

Everything here DEGRADES and NEVER raises: a refused listing falls back to a built-in candidate
list, and a model that can't be reached is reported ``no_access`` rather than erroring. The result
feeds the Settings model picker (which model summarises, which drafts) and the role defaults in
``summarize.py``.

Listing uses the Vertex REST publisher endpoint with the mounted ADC; probing makes a MINIMAL
Vertex call per candidate (token count, or a 1-token message) to tell "served here" from the
``claude-sonnet-5-5`` 404 case. Results are cached 24h per (project, region); ``recheck`` bypasses.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.request
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from typing import Protocol

    from anthropic.types import MessageParam

    class _AdcCredentials(Protocol):
        # What _adc_token uses off google-auth's Credentials; google-auth ships no annotation for
        # refresh, so this names the capability instead of calling an unannotated method under --strict.
        token: str | None

        def refresh(self, request: object) -> None: ...


log = logging.getLogger("bento.models")

# Built-in candidates used when the REST listing is refused (Enterprise projects often disallow it),
# and merged with whatever the listing returns. Current Haiku/Sonnet/Opus ids, newest first.
CANDIDATE_FALLBACK: tuple[str, ...] = (
    "claude-haiku-5-5",
    "claude-sonnet-5-5",
    "claude-opus-5-5",
    "claude-sonnet-4-6",
    "claude-haiku-4-5",
    # claude-opus-4-8 is what this seat's Vertex project actually serves (ANTHROPIC_DEFAULT_OPUS_MODEL);
    # the publisher listing isn't populating the set here, so it must be a candidate for the Drafter.
    "claude-opus-4-8",
)

# The publisher-listing endpoint and probing both need a concrete region; "global" (the summariser's
# default routing) is not a valid host for the REST listing, so fall back to a real one for listing.
_LISTING_FALLBACK_REGION = "us-east5"

_CACHE_TTL_SECONDS = 24 * 60 * 60
_TOKENS_PER_MILLION = 1_000_000
_HTTP_TIMEOUT_SECONDS = 15
_lock = threading.Lock()
# (project, region) -> {"at": iso, "mono": float, "models": [ {id,name,tier,status}, ... ]}
_cache: dict[tuple[str, str], dict[str, Any]] = {}

# ---- provider classifier (the single source of truth, fail-closed) -------------------------
#
# Which AI provider an account's mail is allowed to reach. This is the ONE place that decides,
# and it fails CLOSED: only the explicit personal allowlist is OpenRouter; EVERYTHING else --
# @redhat.com, every Slack account, any unknown or future account -- is Vertex. Leaking Red Hat
# content to OpenRouter is the bad failure, so an account is personal only when it is named.
# The built-in fallback is EMPTY (fail-closed); the real allowlist comes from settings.
PERSONAL_ACCOUNTS_DEFAULT: tuple[str, ...] = ()

# The one fixed Google Messages account (SMS/RCS). Texts are private data, so for this source the
# bad failure is REVERSED from the Red Hat case: leaking a text to a WORK model (Vertex) is the bad
# failure, so the Messages account is personal BY DESIGN -- always OpenRouter, never Vertex -- and
# fails closed to NO AI (no summary) when OpenRouter is unconfigured, exactly like any personal
# account with no key (see read_openrouter_key). The scraper hard-codes this same account id.
MESSAGES_ACCOUNT = "messages"

# The one fixed Facebook Messenger account. Modelled on MESSAGES_ACCOUNT: a Messenger chat is private
# data, so leaking it to a WORK model (Vertex) is the bad failure -- this account is personal BY
# DESIGN (always OpenRouter, never Vertex) and fails closed to NO AI when OpenRouter is unconfigured.
# The scraper (messenger-content.js) hard-codes this same account id.
MESSENGER_ACCOUNT = "messenger"

# The six quick reactions Messenger's "Messages reactions" menu offers, as the bare emoji its <img alt>
# carries (the heart is U+2764 with NO variation selector-16). A react is accepted only for one of these,
# so a bad emoji never queues. Kept in step with messenger-content.js MESSENGER_REACTIONS.
MESSENGER_REACTIONS: tuple[str, ...] = ("❤", "😆", "😮", "😢", "😡", "👍")

# The six Google Messages offers above a text, written the same way (a bare heart). Its laugh is a different one.
MESSAGES_REACTIONS: tuple[str, ...] = ("👍", "❤", "😂", "😮", "😢", "😡")

# The six offered on a Slack message. Slack has thousands; these are the common work ones, written as Bento
# stores Slack's own (this heart carries its variation selector). background.js names each one for Slack.
SLACK_REACTIONS: tuple[str, ...] = ("👍", "❤️", "😂", "🎉", "👀", "✅")

# The six Bento offers on a LinkedIn message, as the bare emoji (the heart is U+2764 with NO variation
# selector). LinkedIn takes any emoji; linkedin-actions.js finds each of these in its quick row or emoji
# keyboard. Kept in step with app-thread.js. Like Slack, one person may add several different reactions.
LINKEDIN_REACTIONS: tuple[str, ...] = ("👍", "❤", "👏", "😂", "😮", "😊")

# Why Scott can't take back or change a reaction Gmail has had.
GMAIL_REACTION_SENT = "Gmail can't remove a sent reaction"
# The same, when nothing said whether it got there (a2926).
GMAIL_REACTION_MAYBE_SENT = "Gmail may already have your reaction, and can't change it"

# The one fixed LinkedIn account. Modelled on MESSENGER_ACCOUNT: a LinkedIn chat is private data,
# personal BY DESIGN (always OpenRouter, never Vertex) and routes to the personal summary provider,
# failing closed to NO AI when OpenRouter is unconfigured. The scraper (linkedin-content.js)
# hard-codes this same account id.
LINKEDIN_ACCOUNT = "linkedin"


def personal_accounts(settings: dict[str, Any]) -> set[str]:
    """The allowlist of OpenRouter (personal) accounts, lower-cased. ``settings['openrouter_accounts']``
    when it's a list (even empty -> no personal accounts, the safe end); otherwise the built-in
    default (empty -> all Vertex). A present-but-empty list is honoured: it means "all Vertex"."""
    raw = settings.get("openrouter_accounts") if isinstance(settings, dict) else None
    if isinstance(raw, list):
        return {str(a).strip().lower() for a in raw if isinstance(a, str) and a.strip()}
    return {a.lower() for a in PERSONAL_ACCOUNTS_DEFAULT}


def is_personal(address: str, settings: dict[str, Any]) -> bool:
    """True only when ``address`` is on the explicit personal allowlist -> OpenRouter-only, OR it is
    the fixed Messages, Messenger or LinkedIn account (texts and chats are personal by design). Every
    other account (Red Hat, Slack, unknown, future) is False -> Vertex-only. Fail-closed."""
    addr = (address or "").strip().lower()
    return addr in (MESSAGES_ACCOUNT, MESSENGER_ACCOUNT, LINKEDIN_ACCOUNT) or addr in personal_accounts(settings)


def provider_for(address: str, settings: dict[str, Any]) -> str:
    """The provider an account's mail may reach: 'openrouter' for allowlisted personal accounts,
    'vertex' for everything else. The one routing decision; callers must not second-guess it."""
    return "openrouter" if is_personal(address, settings) else "vertex"


# ---- OpenRouter (personal accounts only) ---------------------------------------------------
#
# The Bento OpenRouter key is delivered to this path from OpenBao (kv dolza/bento/openrouter_api_key),
# $10/month cap. Read per request with an mtime cache so a rotated key is picked up without a
# restart. No key -> personal accounts simply get NO AI (never a Vertex fallback).
OPENROUTER_KEY_PATH = "/run/secrets/bento/openrouter_api_key"
OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models"
# OpenRouter is OpenAI-compatible; personal summaries/drafts/briefs POST here (see summarize.py).
OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions"

_key_cache: dict[str, Any] = {"mtime": None, "key": ""}
# OpenRouter model listing cache (no project/region dimension): {"at","mono","models"}.
_or_cache: dict[str, Any] = {}


def read_openrouter_key(path: str = OPENROUTER_KEY_PATH) -> str:
    """The OpenRouter API key from the mounted secret, "" when the file is absent or empty. Cached
    by mtime so a rotated key is picked up without a restart and we don't stat+read on every call."""
    try:
        mtime = os.stat(path).st_mtime
    except OSError:
        with _lock:
            _key_cache["mtime"], _key_cache["key"] = None, ""
        return ""
    with _lock:
        if _key_cache["mtime"] == mtime:
            cached_key: str = _key_cache["key"]
            return cached_key
    try:
        with open(path, encoding="utf-8") as fh:
            key = fh.read().strip()
    except OSError:
        key = ""
    with _lock:
        _key_cache["mtime"], _key_cache["key"] = mtime, key
    return key


def _per_million(raw: Any) -> float:
    """OpenRouter prices are USD-per-token strings; convert to USD per million tokens. 0.0 on junk."""
    try:
        return round(float(raw) * _TOKENS_PER_MILLION, 4)
    except (TypeError, ValueError):
        return 0.0


def _or_tier(prompt_price_per_m: float) -> str:
    """A $/$$/$$$ cost tier from an OpenRouter prompt price (USD per million tokens)."""
    if prompt_price_per_m <= 0:
        return "$$"
    if prompt_price_per_m < 1.5:
        return "$"
    if prompt_price_per_m < 6.0:
        return "$$"
    return "$$$"


def list_openrouter_models(recheck: bool = False) -> list[dict[str, Any]]:
    """The OpenRouter model picker list for personal accounts: Anthropic + Gemini text models with
    ``{id, name, tier, status, prompt_price, completion_price}``. The public listing needs no key;
    ``status`` is 'available' only when the Bento key is present (so a keyless deployment shows the
    models but marks them unusable). Cached 24h; ``recheck`` forces a refresh. Never raises."""
    with _lock:
        hit: list[dict[str, Any]] | None = _or_cache.get("models")
        if hit is not None and not recheck and (time.monotonic() - _or_cache["mono"]) < _CACHE_TTL_SECONDS:
            return hit
    key_present = bool(read_openrouter_key())
    models: list[dict[str, Any]] = []
    try:
        req = urllib.request.Request(OPENROUTER_MODELS_URL, headers={"Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=_HTTP_TIMEOUT_SECONDS) as resp:  # noqa: S310 -- fixed https host
            payload = json.loads(resp.read().decode("utf-8"))
        for entry in payload.get("data", []) if isinstance(payload, dict) else []:
            if not isinstance(entry, dict):
                continue
            mid = str(entry.get("id", ""))
            if not mid.startswith(("anthropic/", "google/gemini-")):
                continue
            arch_raw = entry.get("architecture")
            arch = arch_raw if isinstance(arch_raw, dict) else {}
            out_mods = arch.get("output_modalities")
            if isinstance(out_mods, list) and "text" not in out_mods:
                continue  # keep text-output models only (skip image-only generators)
            pricing_raw = entry.get("pricing")
            pricing = pricing_raw if isinstance(pricing_raw, dict) else {}
            prompt_price = _per_million(pricing.get("prompt"))
            completion_price = _per_million(pricing.get("completion"))
            models.append(
                {
                    "id": mid,
                    "name": str(entry.get("name") or mid),
                    "tier": _or_tier(prompt_price),
                    "status": "available" if key_present else "no_access",
                    "prompt_price": prompt_price,
                    "completion_price": completion_price,
                }
            )
    except (urllib.error.URLError, ValueError, OSError) as exc:
        log.warning("models: OpenRouter listing failed (%s)", exc)
    models.sort(key=lambda m: m["id"])
    with _lock:
        _or_cache.update({"at": datetime.now(UTC).isoformat(), "mono": time.monotonic(), "models": models})
    return models


def tier(model_id: str) -> str:
    """A relative cost tier from the model family: Haiku cheapest, Opus dearest."""
    mid = (model_id or "").lower()
    if "haiku" in mid:
        return "$"
    if "opus" in mid:
        return "$$$"
    if "sonnet" in mid:
        return "$$"
    return "$$"


def _family(model_id: str) -> str:
    mid = (model_id or "").lower()
    for fam in ("haiku", "sonnet", "opus"):
        if fam in mid:
            return fam
    return ""


def _version_key(model_id: str) -> tuple[int, ...]:
    """A sortable version tuple from the numeric chunks of an id, e.g. 'claude-sonnet-4-6' -> (4, 6).
    Newer ids sort higher. Unparseable -> (0,)."""
    nums = re.findall(r"\d+", model_id or "")
    return tuple(int(n) for n in nums) if nums else (0,)


def _humanize(model_id: str) -> str:
    """A readable label from an id: 'claude-sonnet-4-6' -> 'Claude Sonnet 4.6'."""
    mid = model_id or ""
    mid = mid.removeprefix("claude-")
    parts = mid.split("-")
    words: list[str] = []
    nums: list[str] = []
    for p in parts:
        if p.isdigit():
            nums.append(p)
        else:
            words.append(p.capitalize())
    label = "Claude " + " ".join(words) if words else model_id
    if nums:
        label += " " + ".".join(nums)
    return label.strip()


def _adc_token() -> str:
    """A bearer token from the mounted ADC for the Vertex REST listing. "" on any failure."""
    try:
        import google.auth  # noqa: PLC0415 -- lazy; ships with anthropic[vertex]
        from google.auth.transport.requests import Request  # noqa: PLC0415

        raw_creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
        creds: _AdcCredentials = raw_creds
        creds.refresh(Request())
    except Exception as exc:
        log.info("models: ADC token unavailable (%s); using candidate fallback", exc)
        return ""
    else:
        return creds.token or ""


def list_candidate_models(project: str, region: str) -> list[str]:  # noqa: ARG001 — project kept for API symmetry; publisher listing is region-scoped
    """Model ids to offer: the Vertex publisher listing merged with the built-in fallback, deduped,
    newest-first-ish. Any failure degrades to the fallback list alone. Never raises."""
    listed: list[str] = []
    region_for_listing = region if region and region != "global" else _LISTING_FALLBACK_REGION
    token = _adc_token()
    if token:
        url = f"https://{region_for_listing}-aiplatform.googleapis.com/v1beta1/publishers/anthropic/models"
        try:
            req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token})
            with urllib.request.urlopen(req, timeout=_HTTP_TIMEOUT_SECONDS) as resp:  # noqa: S310 -- fixed https host
                payload = json.loads(resp.read().decode("utf-8"))
            for entry in payload.get("publisherModels", []) if isinstance(payload, dict) else []:
                name = entry.get("name", "") if isinstance(entry, dict) else ""
                # "publishers/anthropic/models/claude-sonnet-4-6" -> leaf id
                leaf = name.rsplit("/", 1)[-1].strip()
                if leaf and leaf.startswith("claude"):
                    listed.append(leaf)
        except (urllib.error.URLError, ValueError, OSError) as exc:
            log.warning("models: publisher listing refused (%s); using candidate fallback", exc)

    # Merge listing + fallback, dedup preserving first-seen, then sort newest-first within family.
    merged: list[str] = []
    seen: set[str] = set()
    for mid in [*listed, *CANDIDATE_FALLBACK]:
        if mid not in seen:
            seen.add(mid)
            merged.append(mid)
    merged.sort(key=lambda m: (_family(m), _version_key(m)), reverse=True)
    return merged


def probe_model(project: str, region: str, model_id: str) -> str:
    """ "available" if this project/region can actually call the model, else "no_access". A minimal
    call: token count first, falling back to a 1-token message. Never raises."""
    try:
        from anthropic import AnthropicVertex  # noqa: PLC0415 -- lazy by design
    except Exception as exc:
        log.info("models: anthropic SDK unavailable (%s)", exc)
        return "no_access"
    reg = (region or "").strip() or "global"
    try:
        client = AnthropicVertex(project_id=project, region=reg)
    except Exception as exc:
        log.info("models: vertex client build failed (%s)", exc)
        return "no_access"
    probe_msg: list[MessageParam] = [{"role": "user", "content": "hi"}]
    # Prefer count_tokens (no generation). If the SDK/endpoint doesn't support it, that raises for a
    # reason unrelated to access, so fall back to a definitive 1-token create before giving up.
    try:
        counter = getattr(client.messages, "count_tokens", None)
        if counter is not None:
            counter(model=model_id, messages=probe_msg)
            return "available"
    except Exception as exc:
        if _is_access_error(exc):
            return "no_access"
        # else: count_tokens not usable here -> fall through to the create probe.
    try:
        client.messages.create(model=model_id, max_tokens=1, messages=probe_msg)
    except Exception as exc:
        # Any create failure means this project/region can't call the model -> no_access (the
        # definitive probe). Surfaced here so ops can tell a genuine denial from a transient
        # transport error, matching the other probe paths; the degrade itself is by design.
        log.info("models: probe create failed for %s (%s); reporting no_access", model_id, exc)
        return "no_access"
    else:
        return "available"


def _is_access_error(exc: Exception) -> bool:
    """True when an exception clearly means the model isn't granted here (404/permission), as
    opposed to an unrelated SDK/transport problem."""
    text = f"{type(exc).__name__}: {exc}".lower()
    return any(s in text for s in ("not_found", "notfound", "404", "permission", "403", "denied"))


def get_models(settings: dict[str, Any], account: str | None = None, recheck: bool = False) -> list[dict[str, Any]]:
    """The model picker list for ``account``: OpenRouter's Anthropic+Gemini list for an allowlisted
    personal account, the deployment's Vertex list for everything else (and for ``account=None``, the
    role-default lookups). ``[{id, name, tier, status, ...}, ...]``, cached 24h; ``recheck`` refreshes.
    Never raises -- the provider follows ``provider_for``, so a personal account can only ever be
    shown OpenRouter models and a non-personal one only Vertex models."""
    if account is not None and is_personal(account, settings):
        return list_openrouter_models(recheck=recheck)
    base_raw = settings.get("model")
    base = base_raw if isinstance(base_raw, dict) else {}
    from .summarize import DEFAULT_PROJECT, DEFAULT_REGION  # noqa: PLC0415 -- avoid import cycle

    project = (base.get("project") or "").strip() or DEFAULT_PROJECT
    region = (base.get("region") or "").strip() or DEFAULT_REGION
    key = (project, region)
    with _lock:
        hit = _cache.get(key)
        if hit and not recheck and (time.monotonic() - hit["mono"]) < _CACHE_TTL_SECONDS:
            cached_models: list[dict[str, Any]] = hit["models"]
            return cached_models
    models: list[dict[str, Any]] = []
    for mid in list_candidate_models(project, region):
        models.append(
            {
                "id": mid,
                "name": _humanize(mid),
                "tier": tier(mid),
                "status": probe_model(project, region, mid),
            }
        )
    with _lock:
        _cache[key] = {
            "at": datetime.now(UTC).isoformat(),
            "mono": time.monotonic(),
            "models": models,
        }
    return models


def last_checked(settings: dict[str, Any], account: str | None = None) -> str:
    """ISO time the list for ``account``'s provider was last built, or "". OpenRouter for an
    allowlisted personal account, this deployment's Vertex (project, region) otherwise."""
    if account is not None and is_personal(account, settings):
        with _lock:
            return str(_or_cache.get("at", ""))
    base_raw = settings.get("model")
    base = base_raw if isinstance(base_raw, dict) else {}
    from .summarize import DEFAULT_PROJECT, DEFAULT_REGION  # noqa: PLC0415

    project = (base.get("project") or "").strip() or DEFAULT_PROJECT
    region = (base.get("region") or "").strip() or DEFAULT_REGION
    with _lock:
        hit = _cache.get((project, region))
        return hit["at"] if hit else ""


def newest_available(models: list[dict[str, Any]], family: str) -> str | None:
    """The newest ``available`` model id of a family ("haiku"/"sonnet"/"opus"), or None."""
    fam = (family or "").lower()
    candidates = [str(m["id"]) for m in models if m.get("status") == "available" and _family(m.get("id", "")) == fam]
    if not candidates:
        return None
    candidates.sort(key=_version_key, reverse=True)
    return candidates[0]


def default_model_for_role(settings: dict[str, Any], role: str) -> str | None:
    """The role's default model when none is configured: newest available Haiku for the summarizer,
    newest available Sonnet for the drafter. None when probing can't help (caller keeps its own
    fallback). Uses the cached list, so it's cheap after the first probe."""
    family = "haiku" if role == "summarizer" else "sonnet" if role == "drafter" else ""
    if not family:
        return None
    try:
        return newest_available(get_models(settings), family)
    except Exception as exc:
        log.info("models: default resolution failed for role %r (%s)", role, exc)
        return None
