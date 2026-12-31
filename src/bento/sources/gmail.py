# SPDX-License-Identifier: AGPL-3.0-or-later
"""Gmail, declared. Exactly today's behaviour at ``ac72135`` (plan §4)."""

from __future__ import annotations

from ._contract import NO_EDIT_UNSEND, NO_MUTE, NO_SEND_ATTACHMENTS, Placement, Recovery, SourceDescriptor

GMAIL = SourceDescriptor(
    id="gmail",
    label="Gmail",
    url_pattern=r"^https://mail\.google\.com/mail/u/\d+/",
    url_example="https://mail.google.com/mail/u/0/",
    multi_account=True,
    fixed_account=None,
    personal=False,  # Vertex by default; an account may be allow-listed personal at runtime
    default_lookback_days=None,  # inherits the global default
    capabilities={
        "read": "native",
        "mark_read": "native",
        "mark_unread": "native",
        "archive": "native",
        "unarchive": "native",
        "label": "native",  # native for Gmail's own labels, Bento-local for Bento-only ones
        "new_message": "native",
        "reply": "native",
        "react": "native",  # add any emoji; add-only, and per message (Gmail greys it on group mail)
        "open_attachments": "native",
        "spam": "native",
        "delete": "native",  # Trash, never a permanent delete
        "mute": "n/a",
        "snooze": "native",
        "edit_unsend": "n/a",
        "send_attachments": "n/a",
    },
    reasons={
        "mute": NO_MUTE,
        "edit_unsend": NO_EDIT_UNSEND,
        "send_attachments": NO_SEND_ATTACHMENTS,
    },
    recovery=Recovery(
        wake_tries=1,
        reload_frozen=False,
        reattach_only=False,
        open_tab=True,
        open_cap=5,
        open_backoff_s=5 * 60,
    ),
    health_cadence_s=30 * 60,
    has_search=True,  # Gmail's own list query serves the platform phrase search
    mirror_setting="gmail_label_mirror",
    mirror_actions=(),  # Gmail queues by a locatable thread id, not a mirror-action set
    archive_is_local=False,
    opposites=(),
    # Gmail's complete read is its own server-side in:inbox page-through (a windowed search, not a DOM list),
    # so the sweep is set_inbox_truth's remove arm, not the walk-count authoritative_sweep. It alone infers
    # membership from the rendered view at ingest, vouch-restores from its own Inbox view (a2862), and
    # re-queues a Bento-archive Gmail still lists -- letting Gmail win (a2800, the Mondo-type removal).
    placement=Placement(
        complete_list_read=True,
        dom_list=False,
        client_floor=False,
        server_view_membership=True,
        server_view_restore=True,
        repush_unapplied=True,
    ),
    reaction_set="any",  # Gmail takes any single emoji, so the web offers a free emoji input, not the quick six
    reaction_reactors=True,  # Gmail's reaction part names the senders, so hover shows who reacted
)
