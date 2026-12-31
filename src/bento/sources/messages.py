# SPDX-License-Identifier: AGPL-3.0-or-later
"""Google Messages, declared. Exactly today's behaviour at ``ac72135`` (plan §4).

Its tab is never reloaded and never duplicated (spec §4.1, hard rule): ``reattach_only``,
``open_tab`` false, ``wake_tries`` 0. New message reads ``n/a`` here; S3b flips it to
native via the recipient picker.
"""

from __future__ import annotations

from ._contract import NO_EDIT_UNSEND, NO_MUTE, NO_SEND_ATTACHMENTS, Recovery, SourceDescriptor

MESSAGES = SourceDescriptor(
    id="messages",
    label="Google Messages",
    url_pattern=r"^https://messages\.google\.com/web/",
    url_example="https://messages.google.com/web/",
    multi_account=False,
    fixed_account="messages",
    personal=True,  # texts are personal by design
    default_lookback_days=14,
    capabilities={
        "read": "native",
        "mark_read": "native",  # mirrored when messages_mirror is on
        "mark_unread": "native",
        "archive": "native",
        "unarchive": "native",
        "label": "bento",  # local only
        "new_message": "n/a",
        "reply": "native",  # a human presses Send
        "react": "native",
        "open_attachments": "native",  # photos
        "spam": "n/a",
        "delete": "bento",  # mirrors as an archive in Messages when the mirror is on
        "mute": "n/a",
        "snooze": "bento",
        "edit_unsend": "n/a",
        "send_attachments": "n/a",
    },
    reasons={
        "new_message": "start a text by opening a conversation and replying",
        "spam": "Google Messages has no report-spam",
        "mute": NO_MUTE,
        "edit_unsend": NO_EDIT_UNSEND,
        "send_attachments": NO_SEND_ATTACHMENTS,
    },
    recovery=Recovery(
        wake_tries=0,
        reload_frozen=False,
        reattach_only=True,
        open_tab=False,
        open_cap=0,
        open_backoff_s=0,
    ),
    health_cadence_s=10 * 60,  # a one-minute look alarm keeps it fresh; quiet sooner
    mirror_setting="messages_mirror",
    mirror_actions=("archive", "unarchive", "read", "unread", "trash"),
    archive_is_local=True,
    opposites=(("archive", "trash", "unarchive"), ("read", "unread")),
)
