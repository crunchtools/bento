# SPDX-License-Identifier: AGPL-3.0-or-later
"""Facebook Messenger, declared. Exactly today's behaviour at ``ac72135`` (plan §4).

Label is Bento-local (``bento``, S12): Messenger has no native labels, so a label lives only
in Bento and is never written back. Report spam is native only on an end-to-end-encrypted
chat; the capability is declared native and the server refuses the non-e2ee case per thread.
"""

from __future__ import annotations

from ._contract import NO_EDIT_UNSEND, NO_SEND_ATTACHMENTS, Placement, Recovery, SourceDescriptor

MESSENGER = SourceDescriptor(
    id="messenger",
    label="Messenger",
    url_pattern=r"^https://www\.messenger\.com/",
    url_example="https://www.messenger.com/",
    multi_account=False,
    fixed_account="messenger",
    personal=True,
    default_lookback_days=14,
    capabilities={
        "read": "native",
        "mark_read": "native",  # mirrored when messenger_mirror is on
        "mark_unread": "native",
        "archive": "native",
        "unarchive": "native",
        "label": "bento",  # Bento-local only; Messenger has no native labels (S12)
        "new_message": "native",  # exactly one exact name match
        "reply": "native",
        "react": "native",
        "open_attachments": "native",  # pictures go to /api/media; files open from Bento's own copy (a2936)
        "spam": "native",  # e2ee chats only; the server refuses a non-e2ee thread
        "delete": "native",  # Delete chat, behind the explicit confirm
        "mute": "native",
        "snooze": "bento",
        "edit_unsend": "n/a",
        "send_attachments": "n/a",
    },
    reasons={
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
    has_search=True,  # Messenger's own search UI serves the platform phrase search
    mirror_setting="messenger_mirror",
    mirror_actions=("archive", "unarchive", "read", "unread", "mute", "unmute", "delete", "spam"),
    archive_is_local=True,
    opposites=(("archive", "unarchive"),),
    # The reference mechanism (a2884): a Chats-list walk posts its whole conversation-id set with a floor
    # and a complete flag, and drives the authoritative sweep -- bring back any chat back in Chats, drop
    # any in-inbox thread the walk did not see (gone at the source), gated on the per-account high-water
    # mark. It is a DOM list (an ADD is un-floored) and reconciles its message-requests tab too (M22).
    placement=Placement(
        complete_list_read=True,
        authoritative_sweep=True,
        message_requests=True,
        dom_list=True,
        client_floor=True,
        bring_back_reason="messenger:inbox",
        gone_reason="gone-at-source",
    ),
    menu_actions=frozenset({"mute", "unmute", "delete"}),  # its conversation menu, nowhere else
    has_trash=False,  # Messenger has no Trash; "Delete chat" is its destructive verb
    spam_requires_e2ee=True,  # report spam only on an encrypted chat
    requires_picker=True,  # a new message picks a known conversation (no typed identity)
    picker_new_from_search=True,  # but Messenger's own search can start a brand-new chat from a typed name
    # Messenger's own Reactions detail names each reactor beside their emoji; the content script reads those
    # names from the rendered reaction UI, read-only (never opening it in a way that reacts), so the reader
    # can show who reacted on hover/long-press (a2878).
    reaction_reactors=True,
)
