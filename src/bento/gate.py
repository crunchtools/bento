# SPDX-License-Identifier: AGPL-3.0-or-later
"""The recipient-position gate -- a deterministic ceiling on how high mail climbs.

``@Action`` means *Scott must do something*, and that requires the mail to be
addressed to him: a direct ``To:`` recipient. If he is only ``Cc:``'d, or reached
through a mailing list, the ceiling is ``@Read`` however on-topic the thread is.
Being copied is being kept informed, not being asked to act.

This is pure code and runs *before* any model judgment, so the classifier never
gets the chance to over-escalate CC'd or list mail. It is the single biggest
source of @Action false positives removed for free.
"""

from __future__ import annotations

from .labels import Label
from .message import Message


def recipient_ceiling(message: Message, owner_address: str) -> Label:
    """The highest label ``message`` may ever carry, from its headers alone.

    - Direct ``To:`` recipient and not list mail -> ``@Action`` (no ceiling below it).
    - Everything else (Cc only, Bcc, list/bulk) -> capped at ``@Read``.
    """
    if message.is_list_mail():
        return Label.READ
    if message.is_direct_to(owner_address):
        return Label.ACTION
    return Label.READ


def clamp(label: Label, ceiling: Label) -> Label:
    """Lower ``label`` to ``ceiling`` if it exceeds it; otherwise leave it."""
    return label if label <= ceiling else ceiling
