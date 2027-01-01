# SPDX-License-Identifier: AGPL-3.0-or-later
"""Slack, declared. Exactly today's behaviour at ``ac72135`` (plan §4).

New message and open-attachments read ``n/a`` here with today's reason; S3b flips new
message to native (the recipient picker) and S14 flips attachments. Nothing changes yet.
"""

from __future__ import annotations

from ._contract import NO_EDIT_UNSEND, NO_MUTE, NO_SEND_ATTACHMENTS, Placement, Recovery, SourceDescriptor

SLACK = SourceDescriptor(
    id="slack",
    label="Slack",
    url_pattern=r"^https://app\.slack\.com/client/T[A-Z0-9]+/?$",
    url_example="https://app.slack.com/client/T0123ABCD/",
    multi_account=True,
    fixed_account=None,
    personal=False,
    default_lookback_days=14,
    capabilities={
        "read": "native",
        "mark_read": "native",  # DM / group DM at the source; channel threads are Bento-local
        "mark_unread": "native",
        "archive": "native",  # DM / group DM close in Slack (conversations.close); a CHANNEL's stays Bento-local
        "unarchive": "native",  # DM / group DM reopen in Slack (conversations.open)
        "label": "bento",
        "new_message": "native",  # via the recipient picker (S3b): a known conversation, or a person picked (a2941)
        "reply": "native",
        "react": "native",
        "open_attachments": "native",  # the API names them, the extension fetches the contents (a2903)
        "spam": "n/a",
        "delete": "n/a",
        "mute": "n/a",
        "snooze": "bento",
        "edit_unsend": "n/a",
        "send_attachments": "n/a",
    },
    reasons={
        "spam": "Slack has no report-spam",
        "delete": "a Slack message can't be deleted at the source",
        "mute": NO_MUTE,
        "edit_unsend": NO_EDIT_UNSEND,
        "send_attachments": NO_SEND_ATTACHMENTS,
    },
    recovery=Recovery(
        wake_tries=3,
        reload_frozen=True,
        reattach_only=False,
        open_tab=True,
        open_cap=5,
        open_backoff_s=5 * 60,
    ),
    health_cadence_s=30 * 60,
    has_search=True,  # Slack's own search.messages serves the platform phrase search
    mirror_setting=None,  # no toggle: a DM/group-DM close goes out live, like Slack's read marks and LinkedIn
    # archive/unarchive mirror to Slack for a DM or group DM only (conversations.close / conversations.open);
    # read/unread queue inline when they changed something. A channel is never closed (its archive stays local).
    mirror_actions=("archive", "unarchive"),
    archive_is_local=True,
    opposites=(("archive", "unarchive"),),  # a close then reopen (or back) leaves only the latest going out
    # Slack's complete read is a full conversations.list / "to:me" backfill that posts how far back it
    # searched (a client floor): the DM / group-DM membership is that windowed union, reconciled through
    # set_inbox_truth, not the walk-count authoritative_sweep. Archive is Bento-local, so a new message
    # resurrects a conversation through set_inbox_truth's archive guard; there is no gone-at-source sweep.
    placement=Placement(
        complete_list_read=True,
        dom_list=False,
        client_floor=True,
    ),
    requires_picker=True,  # a name is not an identity: composing picks a conversation or a person
    picker_new_from_search=True,  # Slack's people search can start a DM with someone new (a2941)
    picker_people_search=True,  # ... but only with the person Scott picks from it
    picker_people_group=False,  # ... and only one: a new group DM is still started in Slack
    reaction_reactors=True,  # the Slack reactions API lists who reacted (resolved to names), so hover shows them
    # A Slack send must name its conversation: with none, the extension has nothing to check the
    # open page against and would post into whatever Slack has open (today's guard, unchanged). A message to
    # someone new names the person instead ("new:<member id>"), which no open page matches: the extension opens
    # the DM with them first and sends into that, and one too old to know how sends nothing (a2941).
    send_refusal=lambda row: (
        None
        if str(row["slack_channel"] or "")
        else "a Slack message must go into an existing conversation: open it in Bento and reply"
    ),
)
