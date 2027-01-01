# SPDX-License-Identifier: AGPL-3.0-or-later
"""The source contract: one descriptor shape every Bento source declares itself through.

A Bento source has two halves (see ``specs/003-source-plugins/plan.md`` §1). This module
is the **server half**: a frozen :class:`SourceDescriptor` that states, for one source,
who it is, how its account URL is shaped, what every catalogue action's tier is, how a
sleeping tab is recovered, and the per-source rules the store applies today through
``source == "…"`` ladders. The descriptors (``gmail.py`` … ``linkedin.py``) declare
*exactly today's behaviour*; the registry in ``__init__`` serves them and later steps
replace the ladders with descriptor calls.

Nothing here reads the network or the store. A descriptor is pure declaration.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from typing import Any, Literal

#: The Basic tier: what a source must do to be trustworthy and useful (spec §4.3).
BASIC: tuple[str, ...] = (
    "read",
    "mark_read",
    "mark_unread",
    "archive",
    "unarchive",
    "label",
    "new_message",
    "reply",
    "react",
    "open_attachments",
)
#: The Enhanced tier: measured, not promised at launch (spec §4.3).
ENHANCED: tuple[str, ...] = (
    "spam",
    "delete",
    "mute",
    "snooze",
    "edit_unsend",
    "send_attachments",
)
#: Every action a descriptor must declare a tier for, with no gaps.
CATALOGUE: tuple[str, ...] = BASIC + ENHANCED

#: ``native`` the platform does it through the open tab; ``bento`` Bento-local only;
#: ``n/a`` the action has no meaning on the source and the UI says why.
Tier = Literal["native", "bento", "n/a"]


def existing_thread_id(thread_id: str, source_id: str) -> str | None:
    """The source's own id behind a Bento thread id (``linkedin:<id>`` -> ``<id>``), or
    ``None`` for another source's thread or a derived one the extension cannot locate at the
    source. Mirrors ``Store._source_id_behind``; a send only goes into a real, locatable
    conversation (spec §4.4, A2/A4)."""
    prefix = source_id + ":"
    if thread_id.startswith(prefix) and not thread_id.startswith(prefix + "derived:"):
        return thread_id[len(prefix) :] or None
    return None


def new_person_id(thread_id: str, source_id: str) -> str | None:
    """The service's own id of the person behind ``<source>:new:<id>``, the thread id a new message carries when
    Scott picked its recipient from the service's people search and no conversation is known; else ``None``."""
    prefix = source_id + ":new:"
    rest = thread_id[len(prefix) :] if thread_id.startswith(prefix) else ""
    return rest if re.fullmatch(r"[\w-]+", rest, re.ASCII) else None


def new_people_ids(thread_id: str, source_id: str) -> list[str] | None:
    """The ids of everyone behind ``<source>:new:<id>,<id>``, the thread id a new message carries when Scott picked
    its recipients from the service's people search: one person, or several for a group (a2937). ``None`` when any
    part isn't an id or a person is there twice."""
    prefix = source_id + ":new:"
    ids = thread_id[len(prefix) :].split(",") if thread_id.startswith(prefix) else []
    whole = ids and all(new_person_id(prefix + one, source_id) for one in ids) and len(set(ids)) == len(ids)
    return ids if whole else None


def new_phone_number(thread_id: str, source_id: str) -> str | None:
    """The number behind ``<source>:new:<digits>``, in E.164 form ("+13305550123"): the thread id a new text
    carries when Scott typed a phone number Bento has no conversation for (a2911). ``None`` for anything else,
    so a short code or a name never passes for one. Country code 1 must be a whole North American number."""
    digits = new_person_id(thread_id, source_id) or ""
    valid = re.fullmatch(r"1[2-9]\d{2}[2-9]\d{6}|[2-9]\d{7,14}", digits, re.ASCII)
    return f"+{digits}" if valid else None


@dataclass(frozen=True)
class Recovery:
    """How the framework keeps one source's tab awake (spec §4.1). These mirror the
    extension driver table exactly; the server serves them so the UI can grey a control
    the policy forbids, with the reason."""

    wake_tries: int  # times a discarded tab is reloaded-in-place before giving up
    reload_frozen: bool  # a frozen, unanswering tab may be reloaded (loses nothing)
    reattach_only: bool  # only re-inject scripts; never reload or open (Google Messages)
    open_tab: bool  # a missing tab may be opened in the background at the account URL
    open_cap: int  # auto-open attempts before "gave up, click to open" (0 when !open_tab)
    open_backoff_s: int  # first wait before a second open; doubles each attempt


@dataclass(frozen=True)
class Placement:
    """How one source reconciles Bento inbox placement from a read of its OWN list (a2892).

    The reference is the Messenger complete-walk mechanism (a2884): a list read brings back any chat
    the source shows is back, drops any in-inbox thread the read did not see (gone at the source), and
    gates the removal on a per-account high-water mark so a shrunk or second-tab read can't sweep. a2892
    lifts that, plus every other ``source == "…"`` ladder the placement path carried (the webserver
    dispatch, ``set_inbox_truth``, the removal-floor helper, ingest membership), into this one
    declaration, so the store and the server name no source -- each reads the descriptor instead.

    ``complete_list_read`` is the opt-in: a source that can prove it read its whole list declares it, and
    its placement follows the platform after a full read. A source with no complete read leaves it False
    and its placement stays whatever its ingest already does -- the reasons/strings below are then unused.
    The ``_sweep`` fields drive the generalized authoritative sweep (``sweep_if_authoritative``); the
    others name the mechanism a source uses instead when it reconciles through ``set_inbox_truth``."""

    complete_list_read: bool = False  # the source can prove it read its whole list (the opt-in)
    authoritative_sweep: bool = False  # a seen-set walk drives bring-back + gone-at-source + the high-water gate
    per_thread_places: bool = False  # the source also hands an explicit {thread_id: "inbox"|"away"} verdict
    message_requests: bool = False  # the source has a message-requests tab to reconcile (Messenger M22)
    dom_list: bool = False  # membership is the whole drawn DOM list, so an ADD is NOT window-floored
    client_floor: bool = False  # a removal is bounded by a floor the client sends (the chat sources, Slack)
    server_view_membership: bool = False  # ingest infers inbox membership from the rendered view (Gmail)
    server_view_restore: bool = False  # the source's own inbox view can vouch-restore a stranded thread (Gmail)
    repush_unapplied: bool = False  # a complete read still listing a Bento-archived thread re-queues it (Gmail)
    #: ``inbox_reason`` the authoritative sweep stamps when its walk brings a thread back / sweeps it out.
    #: Meaningful only when ``authoritative_sweep`` is set; the other sources stamp through ``set_inbox_truth``.
    bring_back_reason: str = ""
    gone_reason: str = "gone-at-source"


@dataclass(frozen=True)
class SourceDescriptor:
    """One source, declared. See ``specs/003-source-plugins/plan.md`` §3.1."""

    id: str  # "gmail" … ; the messages.source / accounts.kind value
    label: str  # "Gmail"
    url_pattern: str  # regex a stored account URL must match
    url_example: str  # shown in Settings
    multi_account: bool  # True only for gmail and slack today
    fixed_account: str | None  # "messages" | "messenger" | "linkedin" | None
    personal: bool  # provider class, fail-closed (bento.models.is_personal)
    default_lookback_days: int | None  # 14 for the chat sources, None for gmail
    capabilities: dict[str, Tier]  # every catalogue action, no gaps
    reasons: dict[str, str]  # the one-line "why" for each n/a
    recovery: Recovery
    health_cadence_s: int  # how long before a silent source is marked "quiet"
    mirror_setting: str | None = None  # the settings flag its native mirror rides, if any
    mirror_actions: tuple[str, ...] = ()  # actions mirrored to the source's own controls
    archive_is_local: bool = False  # archive stamps archived_at (chat sources)
    opposites: tuple[tuple[str, ...], ...] = ()  # verb sets that undo each other
    #: How this source reconciles inbox placement from a read of its own list (a2892). Default is the
    #: no-op placement (no complete read); the five built-ins each declare their own.
    placement: Placement = field(default_factory=Placement)
    #: The source's own send guard, run inside ``send_draft`` after the armed-token check:
    #: given the draft row, returns a refusal string or ``None``. ``None`` (the default) means the
    #: source adds no guard beyond the armed-token check. Declared per source so the single send
    #: path moves its guards here without loosening them (spec §4.4).
    send_refusal: Callable[[Any], str | None] | None = None
    #: What ``accounts_with_pending_sends`` tells Scott when a handed-out send is never
    #: reported: where to check before retrying, phrased per source.
    send_retry_hint: str = "no report from the extension; check whether it was sent before retrying"
    #: Server action gates, declared so ``perform_action`` names no source (spec §4.3, S11):
    #: the conversation-menu verbs the source performs at the service (mute/unmute/delete),
    menu_actions: frozenset[str] = frozenset()
    #: whether the source has a Trash (so a ``trash`` is meaningful there),
    has_trash: bool = True
    #: whether a spam report means anything at the source,
    reports_spam: bool = True
    #: whether a spam report is only offered on an end-to-end-encrypted thread (Messenger),
    spam_requires_e2ee: bool = False
    #: and whether a delete-at-source is irreversible, so it needs the toolbar's explicit confirm.
    delete_requires_confirm: bool = False
    #: True when the source has a web history search Bento can drive -- Gmail and Slack reach their own
    #: server search, the chat sources drive the site's own search UI in the open tab. The web UI reads this
    #: off the declaration to decide whether to submit a platform phrase search for the account, never a
    #: source name; a source without one declares it False and no search is submitted for it (B9, a2871).
    has_search: bool = False
    #: True when a new message's recipient is chosen from the conversations Bento already knows
    #: (a picker), not typed free-text -- because a typed name is not an identity on the source.
    #: The one compose path reads this instead of naming chat sources; a send then goes where a
    #: reply would and a wrong recipient stays impossible (spec §4.3).
    requires_picker: bool = False
    #: True when, within that picker, a typed name can START a genuinely new conversation (Messenger's
    #: own search finds the person), vs. choosing only an existing conversation (Google Messages,
    #: where a typed name is not an identity). The compose picker reads this, never a source name.
    picker_new_from_search: bool = False
    #: True when that search must be answered with a pick (LinkedIn, Slack: many people share a name, and strangers
    #: come first). The compose editor then shows who the service found, and only the person Scott picked can
    #: be written to: the draft carries their own id (``new_people_ids``), never just a typed name.
    picker_people_search: bool = False
    #: Whether several people picked there make one group conversation. False takes one person at a time (Slack).
    picker_people_group: bool = True
    #: True when a typed phone number can start a new conversation (Google Messages' Start chat, a2911). A typed
    #: name still can't: the draft carries the number itself (``new_phone_number``), and the extension sends only
    #: once the service shows that same number back.
    picker_new_from_number: bool = False
    #: Which reaction set the web react control offers. ``"any"`` means the source takes any single
    #: emoji (Gmail), so the picker is a free emoji input validated with ``is_single_emoji`` instead
    #: of the quick six. ``None`` (the default) means the source has no any-emoji input: it either
    #: carries a fixed quick set in the web (the chat sources) or declares react ``n/a``. The web reads
    #: this off the declaration, never a source name (gatehouse: re-enable Gmail react).
    reaction_set: str | None = None
    #: True when this source carries WHO reacted (the reactor identities) on each reaction, so the reader
    #: can show their names on hover/long-press. Declared per source: only where the identities arrive in
    #: structured data Bento keeps (Slack's reaction user list, Gmail's reaction senders). A source that
    #: doesn't surface reactors leaves this False, and the web shows no reactor tooltip for it -- read off
    #: the declaration, never a source name (a2875).
    reaction_reactors: bool = False

    def __post_init__(self) -> None:
        missing = [a for a in CATALOGUE if a not in self.capabilities]
        if missing:
            raise ValueError(f"{self.id}: capabilities missing {missing}")
        extra = [a for a in self.capabilities if a not in CATALOGUE]
        if extra:
            raise ValueError(f"{self.id}: capabilities has unknown actions {extra}")
        for action, tier in self.capabilities.items():
            if tier == "n/a" and action not in self.reasons:
                raise ValueError(f"{self.id}: n/a action {action!r} has no reason")

    def tier(self, action: str) -> Tier:
        """This source's tier for ``action`` — ``n/a`` for an action off the catalogue,
        so a stray name fails closed."""
        return self.capabilities.get(action, "n/a")

    def to_api(self) -> dict[str, object]:
        """The ``GET /api/sources`` shape (plan §3.4). Declaration only, no content."""
        return {
            "id": self.id,
            "label": self.label,
            "url_pattern": self.url_pattern,
            "url_example": self.url_example,
            "multi_account": self.multi_account,
            "personal": self.personal,
            "capabilities": dict(self.capabilities),
            "reasons": dict(self.reasons),
            "recovery": asdict(self.recovery),
            "health_cadence_s": self.health_cadence_s,
            "requires_picker": self.requires_picker,
            "picker_new_from_search": self.picker_new_from_search,
            "picker_people_search": self.picker_people_search,
            "picker_people_group": self.picker_people_group,
            "picker_new_from_number": self.picker_new_from_number,
            # True where the source has a web history search Bento can drive; the web UI submits a platform
            # phrase search for the account off this flag, never a source name (B9 user-facing, a2871).
            "search": self.has_search,
            # "any" where the react control offers a free single-emoji input (Gmail) rather than a fixed
            # quick set; the web branches the picker off this, never a source name (re-enable Gmail react).
            "reaction_set": self.reaction_set,
            # Whether this source carries who reacted, so the reader can show reactor names on hover; the
            # web gates the reactor tooltip on this flag, never a source name (a2875).
            "reaction_reactors": self.reaction_reactors,
            # A spam report is live only on an encrypted chat (Messenger): a RUNTIME condition the web
            # can't read from the spam tier (native), so the flag rides along and the UI greys a plain
            # chat with its own reason, keyed off this, not a source name (spec 003 §4.3, S10/D2).
            "spam_requires_e2ee": self.spam_requires_e2ee,
            # The native-mirror flag and its mirrored actions, so the web account detail renders the
            # per-driver mirror toggle from the declaration, never a source name (spec 003, S9a/D2).
            "mirror_setting": self.mirror_setting,
            "mirror_actions": list(self.mirror_actions),
        }


#: Shared n/a reasons, so the same action reads the same everywhere it is absent.
NO_EDIT_UNSEND = "editing or unsending a sent message isn't supported"
NO_SEND_ATTACHMENTS = "sending attachments isn't supported yet"
NO_MUTE = "muting a conversation isn't an action here"
