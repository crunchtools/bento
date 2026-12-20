# SPDX-License-Identifier: AGPL-3.0-or-later
"""The deterministic rule engine -- Bento's first and cheapest layer.

Most mail is settled without a model: auto-notices, newsletters, list traffic,
calendar noise, moderation requests. Those decisions are *rules*, not judgment,
so they live as data in a YAML file and are evaluated by this pure, ordered
matcher. The repo ships only fictional example rules (constitution P4); the real
rules for a live mailbox are private host config (P2/P3).

A rule either settles a message (returns a ``Label``), explicitly defers it to
model judgment (``SEND_TO_JUDGMENT``), or does not match (``None``). Rows are
tried top to bottom; the first full match wins, so specific rows precede general
ones in the file.
"""

from __future__ import annotations

import os
from collections.abc import Callable
from dataclasses import dataclass
from fnmatch import fnmatch
from pathlib import Path
from typing import Any

import yaml

from .labels import NAME_TO_LABEL, Label
from .message import Message
from .verdict import SEND_TO_JUDGMENT


def _domain_of(address: str) -> str:
    _, _, domain = address.partition("@")
    return domain.lower()


def _domain_matches(address: str, suffix: str) -> bool:
    domain = _domain_of(address)
    suffix = suffix.lower().lstrip(".")
    return domain == suffix or domain.endswith("." + suffix)


@dataclass(frozen=True)
class Rule:
    """One deterministic row: a conjunction of predicates and a resulting label.

    ``result`` is a ``Label`` (settle) or the ``SEND_TO_JUDGMENT`` sentinel
    (match, but hand to the model -- e.g. a trusted Jira direct-notification type
    that only ever routes to judgment, never straight to an action).
    """

    name: str
    when: dict[str, Any]
    result: Label | str

    def __post_init__(self) -> None:
        unknown = set(self.when) - _PREDICATES
        if unknown:
            raise ValueError(f"rule {self.name!r} has unknown predicates: {sorted(unknown)}")
        if not self.when:
            raise ValueError(f"rule {self.name!r} has no predicates; it would match everything")

    def matches(self, message: Message) -> bool:
        """True when every predicate in ``when`` holds for ``message`` (a conjunction)."""
        return all(_CHECKS[predicate](value, message) for predicate, value in self.when.items())


def _newsletter_signal(value: Any, m: Message) -> bool:
    signal = m.has_list_unsubscribe and m.list_id is None
    return signal is bool(value)


# Each predicate is a (value, message) -> bool check. Dispatching through this
# table keeps matching flat and makes the predicate set a single source of truth.
_CHECKS: dict[str, Callable[[Any, Message], bool]] = {
    "sender_equals": lambda v, m: m.sender.lower() == str(v).lower(),
    "sender_domain": lambda v, m: _domain_matches(m.sender.lower(), str(v)),
    "sender_glob": lambda v, m: fnmatch(m.sender.lower(), str(v).lower()),
    "subject_prefix": lambda v, m: any(m.subject.lower().startswith(str(p).lower()) for p in v),
    "subject_contains": lambda v, m: any(str(p).lower() in m.subject.lower() for p in v),
    "is_list_mail": lambda v, m: m.is_list_mail() is bool(v),
    "has_list_unsubscribe_no_list_id": _newsletter_signal,
    "precedence_in": lambda v, m: (m.precedence or "").lower() in {str(p).lower() for p in v},
}

# The predicate vocabulary is exactly the dispatch table's keys.
_PREDICATES = frozenset(_CHECKS)


def parse_rules(raw: list[dict[str, Any]]) -> list[Rule]:
    """Build ``Rule`` objects from parsed YAML, validating as we go."""
    rules: list[Rule] = []
    for i, row in enumerate(raw):
        try:
            name = row["name"]
            when = row["when"]
            then = row["then"]
        except KeyError as exc:
            raise ValueError(f"rule #{i} is missing {exc}") from exc
        result: Label | str
        if then == SEND_TO_JUDGMENT:
            result = SEND_TO_JUDGMENT
        elif then in NAME_TO_LABEL:
            result = NAME_TO_LABEL[then]
        else:
            raise ValueError(f"rule {name!r} has unknown 'then': {then!r}")
        rules.append(Rule(name=name, when=when, result=result))
    return rules


@dataclass(frozen=True)
class RuleOutcome:
    """The engine's answer: what, and which row produced it (for the audit log)."""

    result: Label | str | None  # Label, SEND_TO_JUDGMENT, or None (no match)
    rule_name: str | None


class RuleEngine:
    """Evaluates an ordered list of rules against a message, first match wins."""

    def __init__(self, rules: list[Rule]) -> None:
        self._rules = rules

    @classmethod
    def from_raw(cls, raw: list[dict[str, Any]]) -> RuleEngine:
        """Build an engine from parsed YAML rows, validating each into a ``Rule``."""
        return cls(parse_rules(raw))

    def classify(self, message: Message) -> RuleOutcome:
        """Return the first matching rule's outcome, or an empty outcome if none match."""
        for rule in self._rules:
            if rule.matches(message):
                return RuleOutcome(result=rule.result, rule_name=rule.name)
        return RuleOutcome(result=None, rule_name=None)


def load_rules_file(path: str | os.PathLike[str]) -> RuleEngine:
    """Load an ordered rule list from a YAML file with a top-level ``rules:`` key.

    The public repo ships only the fictional ``examples/rules.example.yaml`` (P4);
    a live mailbox points its config at its own private rules.
    """
    p = Path(os.path.expanduser(str(path)))
    parsed = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
    rules_section = parsed.get("rules", parsed) if isinstance(parsed, dict) else parsed
    rule_list = rules_section if isinstance(rules_section, list) else None
    if rule_list is None:
        raise ValueError(f"{p}: expected a top-level 'rules:' list")
    return RuleEngine.from_raw(rule_list)
