# SPDX-License-Identifier: AGPL-3.0-or-later
"""Settings and account endpoints."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

from bento.sources import SOURCES

from ._constants import log
from ._helpers import (
    Response,
    _account_json,
    _account_provider,
    _account_update_fields,
    _json,
    _json_object_body,
    _validate_settings_partial,
)

if TYPE_CHECKING:
    from bento.store import Account

    from ._protocol import AppProtocol

    _Base = AppProtocol
else:
    _Base = object


class SettingsMixin(_Base):
    """Settings and account endpoints."""

    def _api_settings(self) -> Response:
        return _json(200, self._store.get_settings())

    def _api_accounts(self) -> Response:
        """The approved accounts (with unread and stored-message counts), plus ``pending``: the
        accounts detected but not yet approved, which store nothing until Scott approves them."""
        settings = self._store.get_settings()
        unread = self._store.unread_counts_by_account()
        stored = self._store.message_counts_by_account()
        accounts = []
        for a in self._store.list_accounts():
            row = _account_json(a, settings)
            row["unread"] = unread.get(a.address, 0)
            row["message_count"] = stored.get(a.address, 0)
            accounts.append(row)
        pending = [_account_json(a, settings) for a in self._store.list_accounts(status="pending")]
        # ``self``: Scott's own name/address (from his sent Gmail), for the initial on his own-message
        # avatars -- account display names are account labels, not his name.
        return _json(200, {"accounts": accounts, "pending": pending, "self": self._store.self_identity()})

    def _account_delete(self, raw_id: str, origin: str | None) -> Response:
        """Delete an account and everything Bento holds for it (Gmail and Slack are untouched).
        Returns the rows removed per table."""
        try:
            account_id = int(raw_id)
        except ValueError:
            return _json(404, {"error": "no such account"}, origin)
        removed = self._store.delete_account(account_id)
        if removed is None:
            return _json(404, {"error": "no such account"}, origin)
        return _json(200, {"deleted": account_id, "removed": removed}, origin)

    def _account_update(self, raw_id: str, origin: str | None, body: bytes) -> Response:  # noqa: C901, PLR0911 -- _account_update returns a distinct outcome per validation step
        try:
            account_id = int(raw_id)
        except ValueError:
            return _json(404, {"error": "no such account"}, origin)
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        fields, error = _account_update_fields(parsed)
        if error is not None:
            return _json(400, {"error": error}, origin)
        settings = self._store.get_settings()
        # A model override must match the account's provider (derived fail-closed from its address):
        # OpenRouter ids are vendor-prefixed ('anthropic/...'), Vertex ids are bare ('claude-...').
        # This is what stops a Red Hat account ever being pointed at an OpenRouter model.
        current = self._store.update_account(account_id)  # no-op update: fetch the row to read provider
        if current is None:
            return _json(404, {"error": "no such account"}, origin)
        # A URL must match the account's driver pattern (spec 003 §4.2); '' clears it to unlearned.
        # The pattern needs the account's kind, which _account_update_fields does not see, so it is
        # checked here and the pattern is returned so the UI can show what a URL must look like.
        new_url = fields.get("url")
        if isinstance(new_url, str) and new_url:
            descriptor = SOURCES.get(current.kind)
            pattern = descriptor.url_pattern if descriptor else ""
            if not pattern or not re.match(pattern, new_url):
                return _json(400, {"error": "url does not match the driver's pattern", "url_pattern": pattern}, origin)
        provider = _account_provider(current.address, settings)
        for field_name in ("summarizer_model", "drafter_model"):
            value = fields.get(field_name)
            if not isinstance(value, str) or not value:
                continue  # '' clears to the provider default; always allowed
            is_or_id = "/" in value
            if provider == "openrouter" and not is_or_id:
                return _json(
                    400,
                    {"error": f"{field_name} must be an OpenRouter model id for this account"},
                    origin,
                )
            if provider == "vertex" and is_or_id:
                return _json(400, {"error": f"{field_name} must be a Vertex model id for this account"}, origin)
        account = self._store.update_account(account_id, **fields)
        if account is None:
            return _json(404, {"error": "no such account"}, origin)
        self._sweep_on_enable(current, account)
        return _json(200, _account_json(account, settings), origin)

    def _sweep_on_enable(self, before: Account, after: Account) -> None:
        """Queue a one-time full sweep when an account first becomes active (enabled and approved),
        so first-enabling it -- or approving a newly detected one -- populates its mail at once rather
        than waiting for the next scheduled sweep. A cosmetic edit of an already-active account, or any
        change that leaves it inactive, queues nothing. The sweep slot holds one request consumed on
        the next long-poll, so a sweep already waiting there is not dropped: if it is for a different
        account (or already all-accounts, ``account == ""``), widen to a full all-account sweep that
        covers both rather than narrowing it to this one."""
        became_active = (
            after.enabled and after.status == "approved" and not (before.enabled and before.status == "approved")
        )
        if not became_active:
            return
        pending = self._sweep_requested
        account = after.address if (pending is None or pending.get("account") == after.address) else ""
        self._sweep_requested = {"full": True, "account": account}
        self._sync.poke()

    def _settings_update(self, origin: str | None, body: bytes) -> Response:
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        partial = parsed
        error = _validate_settings_partial(partial)
        if error is not None:
            return _json(400, {"error": error}, origin)
        merged = self._store.update_settings(partial)
        # Turning a source's native mirror on replays, once, the archive/trash/read actions applied in Bento
        # while it was off (they sit 'local', having written nothing to the source). Re-queue them so the
        # extension probes (dry_run) or clicks them; the nudge drains the queue on the next long-poll. Driven
        # off each descriptor's mirror_setting flag, naming no source, so every mirror source (Messages,
        # Messenger) replays the same way -- a one-shot, idempotent migration (a2893).
        poked = False
        for descriptor in SOURCES.values():
            flag = descriptor.mirror_setting
            if not flag or not isinstance(partial.get(flag), dict):
                continue
            if not bool((merged.get(flag) or {}).get("enabled")):
                continue
            requeued = self._store.backfill_local_mirror(descriptor.id)
            if requeued:
                log.info("%s mirror enabled: re-queued %d local action(s) to mirror", descriptor.id, requeued)
                poked = True
        if poked:
            self._sync.poke()
        return _json(200, merged, origin)
