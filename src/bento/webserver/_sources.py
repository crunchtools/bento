# SPDX-License-Identifier: AGPL-3.0-or-later
"""Source registry endpoint: ``GET /api/sources``.

Serves the source descriptors (``bento.sources``) so the web UI can drive its controls
from the declaration instead of testing source names, and show each source's URL pattern
and recovery policy. Declaration only -- no account data, no message content.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from bento.sources import all_sources

from ._helpers import Response, _json

if TYPE_CHECKING:
    from ._protocol import AppProtocol

    _Base = AppProtocol
else:
    _Base = object


class SourcesMixin(_Base):
    """The source registry route."""

    def _api_sources(self) -> Response:
        """Every registered source's declaration (plan §3.4)."""
        return _json(200, {"sources": [d.to_api() for d in all_sources()]})
