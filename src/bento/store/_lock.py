# SPDX-License-Identifier: AGPL-3.0-or-later
"""The store's lock. Everything that touches the database waits for it, a tap in the web app included, so whatever
holds it for long is named in the log."""

from __future__ import annotations

import logging
import sys
import threading
import time

log = logging.getLogger("bento.store")

#: Seconds a method may hold the lock before the log names it.
SLOW_HOLD = 0.5


class StoreLock:
    """A plain lock that logs which method held it for longer than ``SLOW_HOLD``."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._holder = ""
        self._since = 0.0

    def __enter__(self) -> None:
        # Named for the method that wanted it, past the transaction helper that took it on its behalf.
        frame = sys._getframe(1)
        while frame.f_back is not None and frame.f_code.co_name in ("_tx", "__enter__"):
            frame = frame.f_back
        holder = frame.f_code.co_name
        self._lock.acquire()
        self._holder, self._since = holder, time.monotonic()

    def __exit__(self, *_exc: object) -> None:
        holder, held = self._holder, time.monotonic() - self._since
        self._lock.release()
        if held > SLOW_HOLD:
            log.warning("slow: %s held the database for %.1fs", holder, held)
