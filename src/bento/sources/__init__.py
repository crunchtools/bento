# SPDX-License-Identifier: AGPL-3.0-or-later
"""The source registry: the one place that knows the five sources by their descriptors.

``KNOWN_SOURCES`` and ``DEFAULT_SOURCE`` live here now (``bento.eml`` re-exports them for
its existing importers). ``capability(source, action)`` is the fail-closed lookup the
server and the web UI read instead of testing source names. ``register()`` exists for
tests (the sixth, test-only source, plan §4.4) and refuses an id already present.
"""

from __future__ import annotations

from ._contract import (
    BASIC,
    CATALOGUE,
    ENHANCED,
    Placement,
    Recovery,
    SourceDescriptor,
    Tier,
)
from .gmail import GMAIL
from .linkedin import LINKEDIN
from .messages import MESSAGES
from .messenger import MESSENGER
from .slack import SLACK

#: The five built-in sources, in inbox order. Fixed: the registry below may grow (a
#: test-only sixth source), but these five never change -- importers rely on it.
KNOWN_SOURCES: tuple[str, ...] = ("gmail", "slack", "messages", "messenger", "linkedin")
DEFAULT_SOURCE = "gmail"

#: The live registry, keyed by id. Seeded with the five built-ins; ``register()`` adds more.
SOURCES: dict[str, SourceDescriptor] = {}


def register(descriptor: SourceDescriptor) -> SourceDescriptor:
    """Add a descriptor to the registry. Refuses an id already registered."""
    if descriptor.id in SOURCES:
        raise ValueError(f"source {descriptor.id!r} is already registered")
    SOURCES[descriptor.id] = descriptor
    return descriptor


for _d in (GMAIL, SLACK, MESSAGES, MESSENGER, LINKEDIN):
    register(_d)


def capability(source_id: str, action: str) -> Tier:
    """The tier ``source_id`` declares for ``action`` -- ``n/a`` for an unknown source or
    action, so a stray name fails closed (plan §3.1)."""
    descriptor = SOURCES.get(source_id)
    if descriptor is None:
        return "n/a"
    return descriptor.tier(action)


def fixed_account_url(source_id: str) -> str:
    """The page a single-account source syncs from, fixed when the account is created; ``''`` for a
    multi-account source (gmail, slack) that learns its URL from the first identifying tab. Reproduces
    the old ``ACCOUNT_URL_SPECS[...]['fixed']`` exactly from the descriptor (spec 003 §4.2, S10/D4)."""
    descriptor = SOURCES.get(source_id)
    if descriptor is None:
        return ""
    return "" if descriptor.multi_account else descriptor.url_example


def all_sources() -> list[SourceDescriptor]:
    """Every registered descriptor, built-ins first in inbox order."""
    ordered = [SOURCES[s] for s in KNOWN_SOURCES if s in SOURCES]
    extra = [d for sid, d in SOURCES.items() if sid not in KNOWN_SOURCES]
    return ordered + extra


__all__ = [
    "BASIC",
    "CATALOGUE",
    "DEFAULT_SOURCE",
    "ENHANCED",
    "KNOWN_SOURCES",
    "SOURCES",
    "Placement",
    "Recovery",
    "SourceDescriptor",
    "Tier",
    "all_sources",
    "capability",
    "fixed_account_url",
    "register",
]
