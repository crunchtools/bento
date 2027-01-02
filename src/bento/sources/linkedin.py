# SPDX-License-Identifier: AGPL-3.0-or-later
"""LinkedIn, declared. Exactly today's behaviour at ``ac72135`` (plan §4).

New message is ``native`` via the recipient picker (a2866): into a LinkedIn conversation Bento already
knows, or to someone new found with LinkedIn's own people search (a2869). A typed name is never enough
(many people share one, and the search offers strangers), so Scott picks the person
(``picker_people_search``) and the draft carries their profile id, or everyone's for a group (a2937).
Label is Bento-local (``bento``, S12): LinkedIn has no native labels, so a label lives only in Bento.
Open-attachments is native: S14 captures the images drawn in an open conversation to /api/media, and
LinkedIn's data names the files (a2924).
"""

from __future__ import annotations

from ._contract import (
    NO_EDIT_UNSEND,
    NO_SEND_ATTACHMENTS,
    Placement,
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
        "open_attachments": "native",  # pictures go to /api/media (S14); files open from Bento's own copy (a2924)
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
    # LinkedIn hands an explicit {thread_id: "inbox"|"away"} verdict per conversation it names (``places``),
    # which places an archived/returned chat. a2892 ADDS the complete-list read: its inbox conversation
    # list, walked to the floor, drives the authoritative sweep so a conversation LinkedIn no longer lists
    # at all -- deleted at LinkedIn, which ``places`` never mentions -- leaves Bento's inbox (gone-at-source),
    # while places keeps owning the inbox/away moves. It is a DOM list (an ADD is un-floored) with a client
    # floor. The sweep never brings a chat back here: only ``places`` and a newer message do (a2914).
    placement=Placement(
        complete_list_read=True,
        authoritative_sweep=True,
        per_thread_places=True,
        dom_list=True,
        client_floor=True,
        gone_reason="gone-at-source",
    ),
    # A LinkedIn send must name an existing conversation, or the person picked from LinkedIn's people
    # search (``linkedin:new:<profile id>``, several with commas for a group; a2869, a2937). A typed name
    # is neither, so an empty or non-LinkedIn thread id is refused (a2820).
    send_refusal=lambda row: (
        None
        if existing_thread_id(str(row["thread_id"]), "linkedin")
        else "a LinkedIn message must go into an existing conversation, or to a person you picked"
    ),
    send_retry_hint="no report from the extension; check LinkedIn before retrying",
    menu_actions=frozenset({"mute", "unmute", "delete"}),  # its conversation menu, nowhere else
    has_trash=False,  # LinkedIn has no Trash; "Delete chat" is its destructive verb
    reports_spam=False,  # LinkedIn's own Report / Block is the path, not a Bento spam report
    delete_requires_confirm=True,  # "Delete chat" is irreversible, so it needs the explicit confirm
    requires_picker=True,  # a name is not an identity: composing picks a conversation or a person
    picker_new_from_search=True,  # LinkedIn's people search can start a conversation with someone new (a2869)
    picker_people_search=True,  # ... but only with the person Scott picks from it
    # A LinkedIn reaction pill names its reactors in the rendered DOM; the content script reads those names
    # read-only, so the reader can show who reacted on hover/long-press (a2878).
    reaction_reactors=True,
)
