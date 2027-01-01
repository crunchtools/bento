# SPDX-License-Identifier: AGPL-3.0-or-later
"""Google Messages, declared. Exactly today's behaviour at ``ac72135`` (plan §4).

Its tab is never reloaded and never duplicated (spec §4.1, hard rule): ``reattach_only``,
``open_tab`` false, ``wake_tries`` 0. New message reads ``n/a`` here; S3b flips it to
native via the recipient picker.
"""

from __future__ import annotations

from ._contract import (
    NO_EDIT_UNSEND,
    NO_MUTE,
    NO_SEND_ATTACHMENTS,
    Placement,
    Recovery,
    SourceDescriptor,
    existing_thread_id,
    new_phone_number,
)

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
        "new_message": "native",  # via the recipient picker (S3b): resolves to one known conversation
        "reply": "native",  # Bento presses Send itself, with a trusted debugger click (a2877)
        "react": "native",
        "open_attachments": "native",  # photos; a file is named with its size, and opened in Google Messages (a2982)
        "spam": "n/a",
        "delete": "bento",  # mirrors as an archive in Messages when the mirror is on
        "mute": "n/a",
        "snooze": "bento",
        "edit_unsend": "n/a",
        "send_attachments": "n/a",
    },
    reasons={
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
    has_search=False,  # Google Messages' web app has NO message search (Dolza 2 probe, a2943): don't submit
    # a platform search for it. Its stored history still matches in Bento's own search.
    mirror_setting="messages_mirror",
    mirror_actions=("archive", "unarchive", "read", "unread", "trash"),
    archive_is_local=True,
    opposites=(("archive", "trash", "unarchive"), ("read", "unread")),
    # Google Messages posts its WHOLE drawn conversation list (a DOM list: an ADD is un-floored, so a
    # listed conversation is in the inbox at any age) plus a removal floor, reconciled through
    # set_inbox_truth -- the floored removal, but not the walk-count authoritative_sweep. Archive is local.
    placement=Placement(
        complete_list_read=True,
        dom_list=True,
        client_floor=True,
    ),
    # New in S3: the server makes the check the extension already makes
    # (E/messages-content.js:2155), and at least as strictly -- a text must name a locatable
    # conversation (a non-empty "messages:" id, never a derived one), the same discipline as the
    # LinkedIn guard, so a send never lands in whichever chat the tab has open. Or it names a whole phone
    # number to start one with (``messages:new:<digits>``, a2911); any other "new" is refused.
    send_refusal=lambda row: (
        None
        if new_phone_number(str(row["thread_id"]), "messages")
        or (
            existing_thread_id(str(row["thread_id"]), "messages")
            and not str(row["thread_id"]).startswith("messages:new:")
        )
        else "a text must go into an existing conversation, or to a full phone number"
    ),
    send_retry_hint="no report from the extension; check Google Messages before retrying",
    requires_picker=True,  # a new text picks a known conversation (a typed name is no identity)
    picker_new_from_search=False,  # a typed name cannot start a conversation ...
    picker_new_from_number=True,  # ... but a typed phone number can, through Start chat (a2911)
    # A Google Messages reaction badge names its reactors in the rendered DOM; the content script reads those
    # names read-only, so the reader can show who reacted on hover/long-press (a2878).
    reaction_reactors=True,
)
