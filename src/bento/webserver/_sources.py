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
from typing import TYPE_CHECKING, cast

from bento.sources import SOURCES, all_sources
from bento.store import SourceHealthReport

from ._helpers import Response, _json, _json_object_body

if TYPE_CHECKING:
    from ._protocol import AppProtocol

    _Base = AppProtocol
else:
    _Base = object

#: The tab states a report may carry. Constrained so no free text reaches ``tab_state`` (spec §5).
_TAB_STATES: frozenset[str] = frozenset({"", "closed", "asleep", "frozen", "absent", "silent", "refused", "awake"})

#: The sign-in values a report may carry: yes, no, or unknown.
_SIGNED_IN: frozenset[str] = frozenset({"", "yes", "no"})

#: A plain error phrase is short; cap it so no large or free-form text is stored (spec §5). The
#: extension builds last_error from fixed phrases -- this only bounds a stale or odd caller.
_MAX_ERROR_LEN = 200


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
    checks = (
        (isinstance(driver, str) and bool(driver), "driver must be a non-empty string"),
        (isinstance(url_key, str), "url_key must be a string"),
        (isinstance(account, str), "account must be a string"),
        (isinstance(last_error, str), "last_error must be a string"),
        (isinstance(tab_state, str) and tab_state in _TAB_STATES, "tab_state must be one of the known tab states"),
        (isinstance(signed_in, str) and signed_in in _SIGNED_IN, "signed_in must be 'yes', 'no' or ''"),
        (isinstance(answering, bool), "answering must be a boolean"),
        (
            isinstance(duplicates, int) and not isinstance(duplicates, bool) and duplicates >= 0,
            "duplicates must be a non-negative integer",
        ),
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
