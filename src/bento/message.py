# SPDX-License-Identifier: AGPL-3.0-or-later
"""The message view Bento classifies from.

Bento classifies from **headers and metadata only** -- sender, recipients,
list/precedence headers, subject. The body is never read: it is untrusted input
and is not needed to decide an action label. A ``Message`` here is therefore the
header projection of a Gmail message, not its content.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .labels import Label


@dataclass(frozen=True)
class Message:
    """One Gmail message, reduced to the headers Bento decides from.

    Addresses are lower-cased bare addresses (``alice@example.com``), stripped of
    display names, so matching is deterministic. ``subject`` is carried for
    deterministic *prefix* matching only (e.g. calendar ``Canceled:``); it is
    never interpreted as an instruction.
    """

    id: str
    thread_id: str
    sender: str
    to: tuple[str, ...] = ()
    cc: tuple[str, ...] = ()
    subject: str = ""
    list_id: str | None = None
    precedence: str | None = None
    has_list_unsubscribe: bool = False
    in_inbox: bool = True
    # Action labels currently on this message (what the mailbox reports).
    labels: frozenset[Label] = field(default_factory=frozenset)

    def is_direct_to(self, address: str) -> bool:
        """True iff ``address`` is an actual ``To:`` recipient (not Cc/Bcc)."""
        return address.lower() in self.to

    def is_list_mail(self) -> bool:
        """True for ordinary mailing-list / bulk traffic.

        A ``List-Id`` or ``Precedence: list``/``bulk`` header means the message
        was addressed to a list, not to a person -- which caps it below @Action.
        """
        if self.list_id:
            return True
        return (self.precedence or "").lower() in {"list", "bulk"}
