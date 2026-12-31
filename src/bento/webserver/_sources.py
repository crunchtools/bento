# SPDX-License-Identifier: AGPL-3.0-or-later
"""Source registry and source-health endpoints.

``GET /api/sources`` serves the source descriptors (``bento.sources``) so the web UI can drive
its controls from the declaration instead of testing source names. ``POST /api/sources/health``
takes a tab's health report from the extension, and ``GET /api/sources/health`` serves the health
view to the web UI. A health report carries state words, counts, times and one plain ``last_error``
phrase -- never message content, and never a conversation URL (spec 003 §5).
"""

from __future__ import annotations

import re
import time
from typing import TYPE_CHECKING, cast

from bento.sources import SOURCES, all_sources
from bento.store import Account, SourceHealthReport

from ._helpers import Response, _json, _json_object_body, _prune_controls

if TYPE_CHECKING:
    from ._protocol import AppProtocol

    _Base = AppProtocol
else:
    _Base = object

#: The tab states a report may carry. Constrained so no free text reaches ``tab_state`` (spec §5).
_TAB_STATES: frozenset[str] = frozenset({"", "closed", "asleep", "frozen", "absent", "silent", "refused", "awake"})

#: The sign-in values a report may carry: yes, no, unknown, or "other" -- a tab signed in as a different
#: account than the one that syncs from its URL (Gmail's /u/N can follow sign-in order), so it isn't used.
_SIGNED_IN: frozenset[str] = frozenset({"", "yes", "no", "other"})

#: The auto-open states a report may carry (spec 003 §3.6); constrained like the other state words.
_OPEN_STATES: frozenset[str] = frozenset({"", "idle", "waiting", "gave_up"})

#: A plain error phrase is short; cap it so no large or free-form text is stored (spec §5). The
#: extension builds last_error from fixed phrases -- this only bounds a stale or odd caller.
_MAX_ERROR_LEN = 200

#: An ISO timestamp is short; cap next_open_at the way last_error is bounded, so no free text slips in.
_MAX_TS_LEN = 40

#: The source controls the web UI (Settings, usable from a phone) may ask for (spec 003 §3.6).
_KNOWN_CONTROLS: frozenset[str] = frozenset({"read_now", "wake", "reattach", "open_tab", "close_duplicates"})


def _control_refusal(action: str, account: Account) -> str | None:
    """Why the account's driver forbids this control, or None when it is allowed. Descriptor-driven:
    each guarded control reads a ``recovery`` field (never a source name), so the policy matches the
    extension's driver table exactly (spec 003 §3.6). ``read_now`` and ``reattach`` are always allowed."""
    recovery = SOURCES[account.kind].recovery
    label = SOURCES[account.kind].label
    # open_tab's first gate is the account's own URL, not a recovery field: nothing is opened for an
    # account that has not learned its page yet.
    if action == "open_tab" and account.url == "":
        return "this account is still learning its URL"
    guards: dict[str, tuple[bool, str]] = {
        "wake": (recovery.wake_tries == 0, f"{label} tabs are never reloaded"),
        "close_duplicates": (recovery.reattach_only, f"{label} must never have a second tab"),
        "open_tab": (not recovery.open_tab, f"{label} is never opened by Bento"),
    }
    forbidden, reason = guards.get(action, (False, ""))
    return reason if forbidden else None


def _health_report(payload: dict[str, object]) -> SourceHealthReport | str:
    """Validate a health report body into a :class:`SourceHealthReport`, or an error string. Types
    are checked and the state words constrained to their allowed sets, so the only free text that can
    be stored is ``last_error`` (spec §5)."""
    driver = payload.get("driver", "")
    url_key = payload.get("url_key", "")
    account = payload.get("account", "")
    tab_state = payload.get("tab_state", "")
    signed_in = payload.get("signed_in", "")
    last_error = payload.get("last_error", "")
    answering = payload.get("answering", False)
    duplicates = payload.get("duplicates", 0)
    open_attempts = payload.get("open_attempts", 0)
    open_state = payload.get("open_state", "")
    next_open_at = payload.get("next_open_at", "")
    checks = (
        (isinstance(driver, str) and bool(driver), "driver must be a non-empty string"),
        (isinstance(url_key, str), "url_key must be a string"),
        (isinstance(account, str), "account must be a string"),
        (isinstance(last_error, str), "last_error must be a string"),
        (isinstance(tab_state, str) and tab_state in _TAB_STATES, "tab_state must be one of the known tab states"),
        (isinstance(signed_in, str) and signed_in in _SIGNED_IN, "signed_in must be 'yes', 'no', 'other' or ''"),
        (isinstance(answering, bool), "answering must be a boolean"),
        (
            isinstance(duplicates, int) and not isinstance(duplicates, bool) and duplicates >= 0,
            "duplicates must be a non-negative integer",
        ),
        (
            isinstance(open_attempts, int) and not isinstance(open_attempts, bool) and open_attempts >= 0,
            "open_attempts must be a non-negative integer",
        ),
        (
            isinstance(open_state, str) and open_state in _OPEN_STATES,
            "open_state must be one of the known open states",
        ),
        (isinstance(next_open_at, str), "next_open_at must be a string"),
        (not isinstance(next_open_at, str) or len(next_open_at) <= _MAX_TS_LEN, "next_open_at is too long"),
        # A non-empty url_key must be the driver's own account-page URL, not a deeper path, and
        # last_error is length-bounded -- so no foreign URL or free-form text is stored (spec §5).
        (
            not isinstance(url_key, str)
            or url_key == ""
            or (
                isinstance(driver, str)
                and driver in SOURCES
                and re.match(SOURCES[driver].url_pattern, url_key) is not None
            ),
            "url_key must be the account's page URL, not a deeper path",
        ),
        (not isinstance(last_error, str) or len(last_error) <= _MAX_ERROR_LEN, "last_error is too long"),
    )
    for ok, message in checks:
        if not ok:
            return message
    return SourceHealthReport(
        driver=str(driver),
        url_key=str(url_key),
        account=str(account),
        tab_state=str(tab_state),
        answering=bool(answering),
        signed_in=str(signed_in),
        duplicates=cast(int, duplicates),
        last_error=str(last_error),
        open_attempts=cast(int, open_attempts),
        open_state=str(open_state),
        next_open_at=str(next_open_at),
    )


class SourcesMixin(_Base):
    """The source registry route and the source-health report/view routes."""

    def _api_sources(self) -> Response:
        """Every registered source's declaration (plan §3.4)."""
        return _json(200, {"sources": [d.to_api() for d in all_sources()]})

    def _api_sources_health(self) -> Response:
        """GET: the source-health view -- one entry per source, each with its tab state, read/store
        times, whether it has gone quiet, and the work waiting on its account."""
        return _json(200, {"health": self._store.source_health_view()})

    def _api_sources_health_report(self, origin: str | None, body: bytes) -> Response:
        """POST: record one tab's health report from the extension."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        report = _health_report(parsed)
        if isinstance(report, str):
            return _json(400, {"error": report}, origin)
        self._store.record_source_health(report)
        return _json(200, {"ok": True}, origin)

    def _api_sources_control(self, account_id: str, origin: str | None, body: bytes) -> Response:
        """POST /api/sources/<account_id>/control: a one-shot source control from the web UI (Settings,
        usable remotely from a phone), NOT the extension -- so it is never version-gated. Parks the
        control for the extension's next long-poll; an ``open_tab`` also resets the account's auto-open
        backoff, so a source that "gave up" is tried again (spec 003 §3.6)."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        account_pk = self._as_int(account_id)
        account = self._store.get_account_by_id(account_pk) if account_pk is not None else None
        if account is None:
            return _json(404, {"error": "no such account"}, origin)
        raw_action = parsed.get("action")
        action = raw_action if isinstance(raw_action, str) else ""
        if action not in _KNOWN_CONTROLS:
            return _json(400, {"error": "unknown control"}, origin)
        refusal = _control_refusal(action, account)
        if refusal is not None:
            return _json(409, {"error": refusal}, origin)
        # Keyed by account and pruned here, so one account's controls never pile up and a client that
        # keeps pressing while the extension is away cannot grow the queue: the newest control wins.
        now = time.monotonic()
        pending = _prune_controls(self._pending_controls, now)
        pending[account.address] = {
            "account": account.address,
            "driver": account.kind,
            "url_key": account.url,
            "action": action,
            "parked_at": now,
        }
        self._pending_controls = pending
        if action == "open_tab":
            self._store.reset_source_open(account.kind, account.url)
        return _json(200, {"ok": True}, origin)
