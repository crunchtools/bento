# SPDX-License-Identifier: AGPL-3.0-or-later
"""Typing-only structural surface shared by the store's area mixins.

Each mixin reaches members defined in its siblings, and the shared SQLite connection and
lock, through ``self``. This Protocol declares that cross-area surface so mypy can check the
mixins in isolation; it is imported only under ``TYPE_CHECKING`` and adds nothing at runtime.
"""

from __future__ import annotations

import sqlite3
import threading
from contextlib import AbstractContextManager
from datetime import tzinfo
from typing import Any, Protocol

from ._rows import ThreadRow
from .history import HistoryConnection


class StoreProtocol(Protocol):
    _conn: HistoryConnection
    _lock: threading.Lock
    _display_tz: tzinfo
    _fts: bool
    _gmail_shown: set[str]
    _path: str

    def _tx(self) -> AbstractContextManager[str]: ...

    def _clear_thread_level_summaries(self) -> None: ...

    def _derive_body_text_from_html(self) -> None: ...

    def _ensure_folder_labels(self) -> None: ...

    @classmethod
    def _gmail_thread_id(cls, thread_id: str) -> str | None: ...

    def _install_history_locked(self) -> None: ...

    def _mid_change_locked(self, *actions: str, landed: bool = True) -> set[str]: ...

    def _history_mark_locked(self) -> int: ...

    def _settle_cause_locked(self, mark: int, working: str, action_id: int | None) -> None: ...

    def _record_attempt_locked(
        self, action_id: int, outcome: str, error: str, labels: dict[str, dict[str, list[str]]] | None = None
    ) -> None: ...

    def _label_id_locked(self, path: str) -> int | None: ...

    @classmethod
    def _messages_thread_id(cls, thread_id: str) -> str | None: ...

    @classmethod
    def _messenger_thread_id(cls, thread_id: str) -> str | None: ...

    @classmethod
    def _linkedin_thread_id(cls, thread_id: str) -> str | None: ...

    @classmethod
    def _slack_conversation_id(cls, thread_id: str) -> str | None: ...

    def _mark_thread_departed_locked(self, thread_id: str, account: str) -> None: ...

    def _queue_delabel_locked(self, thread_id: str, account: str, message_id: str, paths: list[str]) -> int: ...

    def _queue_relabel_locked(
        self, msg: sqlite3.Row, message_id: str, added_ids: list[int], removed_ids: list[int]
    ) -> int | None: ...

    def _resync_identity_from_eml(self) -> dict[str, int]: ...

    def _rows_by_thread_ids(self, sql_with_ids: str, thread_ids: list[str] | set[str]) -> list[sqlite3.Row]: ...

    def _rows_to_threadrows(self, rows: list[sqlite3.Row]) -> list[ThreadRow]: ...

    def _store_photos_locked(self, photos: tuple[dict[str, str], ...]) -> str: ...

    def _media_full_locked(self) -> bool: ...

    def _store_face_locked(self, thread_id: str, sender: str, face: tuple[dict[str, str], ...]) -> None: ...

    def _wake_snoozes_locked(self, threads: set[str]) -> None: ...

    def _drop_gmail_copy_locked(self, draft_id: int) -> None: ...

    def backfill_chat_to_lines(self) -> int: ...

    def ensure_first_message_rows(self, limit: int = 100000) -> int: ...

    def get_settings(self) -> dict[str, Any]: ...

    def self_identity(self) -> dict[str, str]: ...

    def label_id_by_path(self, path: str) -> int | None: ...

    def list_threads(  # noqa: PLR0913, PLR0917 -- list_threads filter facets (account/folder/label/category/page) are distinct params
        self,
        limit: int = 200,
        source: str | None = None,
        label_id: int | None = None,
        inbox_only: bool = False,
        since: str | None = None,
        accounts: list[str] | None = None,
        view: str = "",
    ) -> list[ThreadRow]: ...

    def repair_duplicated_gmail_bodies(self) -> dict[str, int]: ...
