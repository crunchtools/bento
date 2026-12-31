# SPDX-License-Identifier: AGPL-3.0-or-later
"""LinkedIn, declared. Exactly today's behaviour at ``ac72135`` (plan §4).

New message is ``n/a`` by settled decision (a2820): LinkedIn has no identity for a typed
name, so a conversation is started in LinkedIn first. Label reads ``n/a`` here; S12 flips
it to Bento-local. Open-attachments reads ``n/a``; S14 flips it to native.
"""

from __future__ import annotations

from ._contract import NO_EDIT_UNSEND, NO_SEND_ATTACHMENTS, Recovery, SourceDescriptor

LINKEDIN = SourceDescriptor(
    id="linkedin",
    label="LinkedIn",
    url_pattern=r"^https://www\.linkedin\.com/messaging/",
    url_example="https://www.linkedin.com/messaging/",
    multi_account=False,
    fixed_account="linkedin",
    personal=True,
    default_lookback_days=14,
    capabilities={
        "read": "native",
        "mark_read": "native",
        "mark_unread": "native",
        "archive": "native",  # live, no toggle
        "unarchive": "native",
        "label": "n/a",
        "new_message": "n/a",
        "reply": "native",
        "react": "native",
        "open_attachments": "n/a",
        "spam": "n/a",
        "delete": "native",  # irreversible, behind the explicit confirm
        "mute": "native",
        "snooze": "bento",
        "edit_unsend": "n/a",
        "send_attachments": "n/a",
    },
    reasons={
        "label": "LinkedIn has no labels or folders",
        "new_message": "open the conversation in LinkedIn first, then reply",
        "open_attachments": "LinkedIn attachments aren't shown yet",
        "spam": "LinkedIn's own Report/Block is the path",
        "edit_unsend": NO_EDIT_UNSEND,
        "send_attachments": NO_SEND_ATTACHMENTS,
    },
    recovery=Recovery(
        wake_tries=3,
        reload_frozen=False,
        reattach_only=False,
        open_tab=True,
        open_cap=5,
        open_backoff_s=5 * 60,
    ),
    health_cadence_s=30 * 60,
    mirror_setting=None,  # LinkedIn's native mirror is always live, no flag
    mirror_actions=("archive", "unarchive", "mute", "unmute", "delete"),
    archive_is_local=True,
    opposites=(("archive", "unarchive"),),
)
