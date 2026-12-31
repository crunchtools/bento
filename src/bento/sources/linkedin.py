# SPDX-License-Identifier: AGPL-3.0-or-later
"""LinkedIn, declared. Exactly today's behaviour at ``ac72135`` (plan §4).

New message is ``native`` via the recipient picker (a2866), the same level as Slack and Google
Messages: Bento starts a message into a LinkedIn conversation it already knows. A typed name
cannot start a brand-new conversation (``picker_new_from_search`` False) -- LinkedIn has no
identity for a typed name (many people share one, and its search offers strangers first), so
new-from-search is a separate item that needs its own live QA. Label is Bento-local (``bento``,
S12): LinkedIn has no native labels, so a label lives only in Bento. Open-attachments is native:
S14 captures the images drawn in an open conversation to /api/media.
"""

from __future__ import annotations

from ._contract import (
    NO_EDIT_UNSEND,
    NO_SEND_ATTACHMENTS,
    Recovery,
    SourceDescriptor,
    existing_thread_id,
)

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
        "label": "bento",  # Bento-local only; LinkedIn has no native labels (S12)
        "new_message": "native",  # via the recipient picker: resolves to one known conversation (a2866)
        "reply": "native",
        "react": "native",
        "open_attachments": "native",  # images in the open conversation, captured to /api/media (S14)
        "spam": "n/a",
        "delete": "native",  # irreversible, behind the explicit confirm
        "mute": "native",
        "snooze": "bento",
        "edit_unsend": "n/a",
        "send_attachments": "n/a",
    },
    reasons={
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
    has_search=True,  # LinkedIn messaging's own search UI serves the platform phrase search
    mirror_setting=None,  # LinkedIn's native mirror is always live, no flag
    mirror_actions=("archive", "unarchive", "mute", "unmute", "delete"),
    archive_is_local=True,
    opposites=(("archive", "unarchive"),),
    # A LinkedIn send must name an existing conversation: a typed name is not an identity
    # there (many people share one), so Bento's picker starts a message only into a conversation
    # it already knows (new_message native, picker_new_from_search False; a2866). Opening a
    # brand-new thread from a typed name stays out until the new-from-search item, so this guard
    # (a2820) is unchanged: an empty or non-LinkedIn thread id is still refused.
    send_refusal=lambda row: (
        None
        if existing_thread_id(str(row["thread_id"]), "linkedin")
        else "a LinkedIn message must go into an existing conversation"
    ),
    send_retry_hint="no report from the extension; check LinkedIn before retrying",
    menu_actions=frozenset({"mute", "unmute", "delete"}),  # its conversation menu, nowhere else
    has_trash=False,  # LinkedIn has no Trash; "Delete chat" is its destructive verb
    reports_spam=False,  # LinkedIn's own Report / Block is the path, not a Bento spam report
    delete_requires_confirm=True,  # "Delete chat" is irreversible, so it needs the explicit confirm
    requires_picker=True,  # composing picks an existing conversation (a name is not an identity)
    picker_new_from_search=False,  # existing conversations only; a typed name cannot start one (a2866)
)
