# SPDX-License-Identifier: AGPL-3.0-or-later
"""Module-level constants and SQL fragments shared across the store."""

from __future__ import annotations

import re
from datetime import timedelta
from typing import Any

#: Gmail's system folders, modelled as reserved Bento labels so the sweep can back them with
#: the same source-label machinery as user labels. Kept OUT of the user label tree and the
#: picker (they surface as per-account folders instead). Path == the reserved label path.
RESERVED_FOLDER_PATHS: tuple[str, ...] = ("Starred", "Sent", "Drafts", "Spam", "Trash")
#: Maps a folder id (the UI/view token) to its reserved label path.
FOLDER_LABEL_PATHS: dict[str, str] = {
    "starred": "Starred",
    "sent": "Sent",
    "drafts": "Drafts",
    "spam": "Spam",
    "trash": "Trash",
}

#: Gmail's inbox categories, modelled as reserved labels under a ``Category/`` prefix so the
#: sweep can back them like a label while the UI shows them as inbox tabs (Primary/Promotions/
#: ...). Category mail is still in the inbox, unlike the system folders above. Kept OUT of the
#: user label tree, the picker, and the row chips.
#: Maps a category token (the Gmail ``#category/<token>`` hash) to its reserved label path.
CATEGORY_LABEL_PATHS: dict[str, str] = {
    "primary": "Category/Primary",
    "social": "Category/Social",
    "promotions": "Category/Promotions",
    "updates": "Category/Updates",
    "forums": "Category/Forums",
    "purchases": "Category/Purchases",
}
#: The non-Primary inbox TABS, in Gmail's tab order. A thread is off the Primary tab when a message of
#: it carries one of these AND it carries no explicit Primary marker. Purchases is deliberately NOT
#: here: Gmail has no Purchases tab and shows a purchase on Primary (it carries the personal marker
#: too), so a Category/Purchases label is stored for search but never moves a thread off Primary.
NON_PRIMARY_CATEGORY_TOKENS: tuple[str, ...] = (
    "social",
    "promotions",
    "updates",
    "forums",
)
#: The reserved category label paths.
CATEGORY_PATHS: tuple[str, ...] = tuple(CATEGORY_LABEL_PATHS.values())
#: The synthetic parent(s) of the category paths ("Category"), created as ancestors when the
#: category labels are registered. They are not real Gmail labels and must stay out of the user
#: tree, picker and chips too, so they are reserved alongside the leaves.
CATEGORY_PARENT_PATHS: tuple[str, ...] = tuple(dict.fromkeys(p.rsplit("/", 1)[0] for p in CATEGORY_PATHS if "/" in p))
#: Reverse of CATEGORY_LABEL_PATHS: a reserved category label path back to its token.
CATEGORY_PATH_TOKENS: dict[str, str] = {v: k for k, v in CATEGORY_LABEL_PATHS.items()}
#: Every reserved label path (system folders + categories): excluded from the user label tree,
#: the picker, and the list row chips.
RESERVED_LABEL_PATHS: frozenset[str] = (
    frozenset(RESERVED_FOLDER_PATHS) | frozenset(CATEGORY_PATHS) | frozenset(CATEGORY_PARENT_PATHS)
)

#: Scott's four triage action labels, inbox-only. His rule (same as inbox-tagger): archiving a
#: thread, or applying a customer label to it, clears all four -- the thread has left the triage flow.
ACTION_LABEL_PATHS: tuple[str, ...] = ("@Action", "@Waiting", "@Read", "@FYI")
#: A label under this path is a customer reference label; applying one is "this is now filed under a
#: customer", which clears the action labels too.
CUSTOMER_LABEL_PREFIX: str = "organizations/Customers/"

#: Sentinel for update_account(lookback_days=...): None there means "inherit the default", so an
#: unset marker is needed to tell "don't change" from "clear the override".
_UNSET: Any = object()

#: New Slack workspaces default to a 14-day lookback (chat moves faster than mail); new Gmail
#: accounts inherit the global default (None).
SLACK_DEFAULT_LOOKBACK_DAYS: int = 14

#: Hex palette for auto-assigning a colour to a newly detected account, round-robin by the
#: number of accounts already known. Matches the PatternFly label swatch hues the UI uses.
ACCOUNT_COLORS: tuple[str, ...] = (
    "#0066cc",
    "#4cb140",
    "#c9190b",
    "#f0ab00",
    "#8476d1",
    "#009596",
    "#ec7a08",
    "#b8bbbe",
    "#5752d1",
    "#38812f",
)


#: The settings object served when nothing is stored yet, and the shape every stored
#: object is merged onto so an old row still gains any later-added default key.
DEFAULT_SETTINGS: dict[str, Any] = {
    "sources": {"gmail": True, "slack": True, "messages": True, "messenger": True, "linkedin": True},
    # Defaults that work out of the box against a mounted Vertex ADC. The project is never baked into
    # this public repo: an empty project here falls back in summarize's Vertex client to
    # $ANTHROPIC_VERTEX_PROJECT_ID (the standard ADC project var), or the operator pins it in settings.
    "model": {
        "backend": "vertex",
        "project": "",
        "region": "global",
        "model": "claude-sonnet-4-6",
        # Two roles sharing the base backend/project by default: a blank field inherits the base, so
        # the Summarizer and Drafter can run on different models (e.g. a cheap model for one-line
        # summaries, a stronger one for drafts) without reconfiguring the connection.
        "roles": {
            "summarizer": {"model": ""},
            "drafter": {"model": ""},
        },
    },
    "sync_interval_seconds": 300,
    # How far back the list shows mail, in days; 0 means "all mail" (no window). Default 90,
    # the IMAP-style last-N-days default. Applied to what the list shows (and, later, pruning
    # -- deferred until starred/important mail can be protected from deletion).
    "sync_window_days": 90,
    # Gmail's search index can lag its own Inbox label view, so the in:inbox SEARCH that feeds the inbox
    # truth sometimes omits a thread Gmail's Inbox still shows (a2862). The sweep also reads Gmail's OWN
    # Inbox-folder (fd) listing to catch those, but that capture is add-only until a live QA pass proves
    # it complete: while this is False a folder-view truth post may only ADD threads, never remove.
    # Flip to True only once the folder read is confirmed complete and safe to drive removals.
    "gmail_folder_view_removals": False,
    # The OpenRouter (personal) account allowlist -- the ONLY accounts whose mail may reach
    # OpenRouter. Fail-closed: every other account (@redhat.com, all Slack, unknown/future) is
    # Vertex-only. See models.provider_for, the single routing decision. Empty by default so no
    # personal address ships in this repo; the operator adds accounts in Settings (stored). A
    # present-but-empty list means "everything is Vertex" (the safe end).
    "openrouter_accounts": [],
    # Item 6: when Scott archives a thread OR files it under a customer label in Bento, the queued
    # Gmail mirror also strips the four @-triage labels (@Action/@Waiting/@Read/@FYI) in Gmail -- so
    # a triage he does in Bento clears the labels inbox-tagger would have. User-initiated only, never
    # a background or bulk write (it rides the action a person took). Dry-run is ON by default: the
    # extension LOGS what it would strip and makes no Gmail write until dry_run is turned off.
    "gmail_label_mirror": {"enabled": True, "dry_run": True},
    # Messages archive/read mirror: archiving, trashing or read-marking a text conversation in Bento is
    # mirrored into the Google Messages web client through the tab Scott has open. ENABLED by default so a
    # mirrored archive (including a snooze that resolves to one) is queued rather than left Bento-local;
    # dry_run is still ON, so the mirror first PROBES each queued action against the live client (the
    # extension finds the control it would click and reports its role and allow-listed label match via the
    # coarse diag, WITHOUT clicking) -- real clicks begin only once Scott/Prime turn dry_run off. A Bento
    # TRASH mirrors as an ARCHIVE, never a delete. It never sends a text, never opens/reloads/focuses a tab,
    # and never clicks a control off the allow-list.
    "messages_mirror": {"enabled": True, "dry_run": True},
    # Messenger archive/read mirror: same native-mirror contract as messages_mirror (ENABLED, dry-run ON),
    # so a mirrored archive is queued-and-probed, not Bento-local, and no real click happens until dry_run
    # is off. Per-platform behaviour is read from the descriptor's mirror_actions, never a name.
    "messenger_mirror": {"enabled": True, "dry_run": True},
    # The Bento-wide default MCP memory server for newsletter nuggets (see newsletter.py): {side,
    # url|url_env, credential_file|credential_file_env, *_tool, default_tags, context_query}. Empty =
    # none. An account uses it only when the server's side matches the account's (personal/work).
    "memory_server": {},
    # Client UI prefs (free-form; the web app reads these). Gmail-style keyboard shortcuts on by
    # default; the phone swipe action per direction (archive | trash | read | none), both archive.
    "keyboard_shortcuts": True,
    "swipe": {"left": "archive", "right": "archive"},
    # How many of a thread's messages the thread view loads at once: the newest N, with a "Load older"
    # control paging the rest in on demand (so a 2,000-message conversation never loads whole). Global;
    # the web client reads it and the thread endpoint defaults to it. See _THREAD_PAGE_* for the bounds.
    "thread_page_size": 50,
    # The initial shown on Scott's OWN message avatars (his sent Gmail, his Slack/Messages/Messenger
    # posts). "source": where the letter comes from -- "name" (his name, the default, so "Scott McCarty"
    # -> "S"), "username" (his mail address's local part), or "manual" (the single "letter" he types).
    # His name/address come from his sent Gmail (see Store.self_identity), NOT an account display_name
    # (which is an account label like "Personal Gmail"), so the letter is the same on every source. The
    # web app picks the letter's colour from each account colour's luminance at render so it stays
    # readable (Messenger's white account included).
    "self_avatar": {"source": "name", "letter": ""},
}

#: How long an action that landed holds in Bento while no read of the site confirms it (see ``intents``).
INTENT_BACKSTOP = timedelta(hours=1)
#: How old a read that doesn't say when it began is taken to be.
UNSTAMPED_READ_AGE = timedelta(minutes=10)
#: The actions of the kinds in ?1, a JSON list, that may outrank a read that began at ?2, oldest first, and whether each
#: ``holds``. One on its way does. One that landed does over a read that began before, and until a later one confirms it
#: (``settled_at``). One that stayed in Bento does over a read that began before it, and a read mark on a Messages or
#: Messenger chat until a later read shows the same, so those are all here. A replaced or emptied one never landed
#: (``landed_at`` is ''). ``seen`` is whether a read has confirmed it: settled any other way, ``settled_at`` is
#: ``landed_at``. ``overtook`` is whether it landed after the read began.
_ACTIONS_STANDING = (
    "SELECT id, thread_id, action, undo, state IN ('queued', 'sent')"
    " OR (state = 'done' AND landed_at != '' AND (landed_at >= ?2 OR settled_at = ''))"
    " OR (state = 'local' AND (created_at >= ?2 OR (settled_at = '' AND action IN ('read', 'unread')"
    " AND (thread_id LIKE 'messages:%' OR thread_id LIKE 'messenger:%')))) AS holds,"
    " settled_at NOT IN ('', landed_at) AS seen,"
    " state = 'done' AND landed_at != '' AND landed_at >= ?2 AS overtook"
    " FROM actions WHERE action IN (SELECT value FROM json_each(?1)) AND state NOT IN ('undone', 'failed')"
    " AND result != 'superseded' AND (state IN ('queued', 'sent')"
    " OR (state = 'done' AND landed_at != '' AND (landed_at >= ?2 OR settled_at = ''))"
    " OR (state = 'local' AND created_at >= ?2) OR (action IN ('read', 'unread')"
    " AND (thread_id LIKE 'messages:%' OR thread_id LIKE 'messenger:%'))) ORDER BY id"
)
#: The same for one conversation, ?3: cheap enough to ask for every row of a batch.
_THREAD_ACTIONS_STANDING = _ACTIONS_STANDING.replace("WHERE ", "WHERE thread_id = ?3 AND ", 1)
#: Settles the landed ``:actions`` on ``:threads`` that a read begun at ``:began`` shows, and the read marks that stayed
#: in Bento, but for one that a later action on the same ``:matter`` replaced. One Bento no longer waited for counts as
#: seen from then on too.
_INTENTS_CONFIRMED = (
    "UPDATE actions SET settled_at = :now WHERE settled_at IN ('', landed_at)"
    " AND ((state = 'done' AND landed_at != '' AND landed_at < :began)"
    " OR (state = 'local' AND action IN ('read', 'unread') AND created_at < :began))"
    " AND action IN (SELECT value FROM json_each(:actions))"
    " AND thread_id IN (SELECT value FROM json_each(:threads)) AND NOT EXISTS (SELECT 1 FROM actions AS later"
    " WHERE later.thread_id = actions.thread_id AND later.id > actions.id"
    " AND later.action IN (SELECT value FROM json_each(:matter))"
    " AND later.state IN ('queued', 'sent', 'done') AND later.result != 'superseded')"
)
#: The conversations of the source with the id prefix in ?1 that the site itself put away for Scott: the last move he
#: made with each was one of the ?2, a JSON list, and that landed and was settled before a read that began at ?3. ?4 is
#: every kind of move.
_PUT_AWAY_THERE = (
    "SELECT thread_id FROM actions WHERE thread_id LIKE ?1 AND action IN (SELECT value FROM json_each(?2))"
    " AND state = 'done' AND result != 'superseded' AND landed_at != '' AND settled_at != '' AND settled_at < ?3"
    " AND NOT EXISTS (SELECT 1 FROM actions AS later"
    " WHERE later.thread_id = actions.thread_id AND later.id > actions.id"
    " AND later.action IN (SELECT value FROM json_each(?4))"
    " AND later.state NOT IN ('undone', 'failed') AND later.result != 'superseded')"
)

#: Whether the Messenger conversation ?1 is in Messenger's own archive, as far as Bento knows: it is out of the inbox,
#: because Scott archived it or a walk of Messenger's list found it gone, and the last move he made with it, if any, was
#: an archive or unarchive that reached Messenger. Until an archive lands, or when it stays in Bento, Messenger still
#: lists the chat; and a chat merely outside the inbox (one a search found, a message request) was never archived.
_ARCHIVED_THERE = (
    "SELECT MAX(in_inbox) = 0 AND MAX(request) = '' AND MAX(archived_at != '' OR inbox_reason = 'gone-at-source')"
    " AND COALESCE((SELECT action IN ('archive', 'unarchive') AND landed_at != '' FROM actions"
    " WHERE thread_id = ?1 AND action IN ('archive', 'unarchive', 'delete', 'spam')"
    " AND state NOT IN ('undone', 'failed') AND result != 'superseded' ORDER BY id DESC LIMIT 1), 1)"
    " FROM messages WHERE thread_id = ?1 AND source = 'messenger'"
)

#: The threads with an action Undo is still on offer for, at the time in the one parameter.
_UNDO_OFFERED = (
    "(SELECT thread_id FROM actions WHERE state IN ('queued', 'local') AND turn = 0 AND prior != ''"
    " AND retry_after > ?)"
)

#: SQLite's "now" in the same UTC ISO shape as ts_utc / snoozes.until, for string comparison.
#: Threads snoozed and not yet due. Inbox views and counts leave these out.
_SNOOZED_NOW = "(SELECT thread_id FROM snoozes WHERE until > strftime('%Y-%m-%dT%H:%M:%S', 'now'))"
#: When thread ``m``'s snooze ran out, '' if it has none or is still asleep (the rows _SNOOZED_NOW holds).
_WOKE_AT = (
    "COALESCE((SELECT until FROM snoozes WHERE thread_id = m.thread_id"
    " AND until <= strftime('%Y-%m-%dT%H:%M:%S', 'now')), '')"
)

#: A Gmail row still waiting for its source: a bodyless row whose only identity is the thread id
#: (``ensure_first_message_rows`` writes it before the first email is backfilled -- see
#: ``add_enumerated_messages``). It carries no ``ts_utc`` and no content, only the ingest ``received_at``,
#: so a plain ``COALESCE(ts_utc, received_at)`` makes it look as recent as the day it was ingested and its
#: thread count, list and window floor as recent though its real mail is years old (the a2864 bug: a
#: Starred count of 4 over an empty list). ``{p}`` is the row's alias prefix ('' / 'm.' / 'c.').
_GMAIL_UNSOURCED = (
    "{p}source = 'gmail' AND {p}ts_utc = '' AND {p}from_address = '' AND {p}subject = '' AND {p}body_text = ''"
)


def recent_ts(prefix: str = "") -> str:
    """A row's effective timestamp for recency and windowing: its own ``ts_utc``, or the ingest
    ``received_at`` when it never had one -- EXCEPT a Gmail row still waiting for its source
    (``_GMAIL_UNSOURCED``), which is timeless ('') so it never counts, lists, or floors as recent. This is
    the ONE predicate every folder count and its list share, so the two can never diverge over such a row
    (a2864). ``prefix`` is the row's SQL alias ('' / 'm.' / 'c.')."""
    unsourced = _GMAIL_UNSOURCED.format(p=prefix)
    return f"CASE WHEN {unsourced} THEN '' ELSE COALESCE(NULLIF({prefix}ts_utc, ''), {prefix}received_at) END"


#: Shared SQL idioms over the latest-message row ``m`` of a thread, so the change feed defines "a
#: thread's newest message" and "is this thread in the inbox" exactly once.
#: ``{clauses}`` takes the query's own conditions on ``m``. They narrow the threads first and the newest row is
#: picked once per thread: picking it for every message sorts a long chat once per message in it.
_LATEST_ROW = (
    "m.rowid IN (SELECT (SELECT c.rowid FROM messages c WHERE c.thread_id = t.thread_id"
    " ORDER BY COALESCE(NULLIF(c.ts_utc, ''), c.received_at) DESC, c.rowid DESC LIMIT 1)"
    " FROM (SELECT DISTINCT m.thread_id FROM messages m WHERE 1{clauses}) t)"
)
_IN_INBOX = "m.thread_id IN (SELECT thread_id FROM messages WHERE in_inbox = 1)"
#: LinkedIn keeps a conversation in its inbox for years, and Bento's copy has to match it, so the sync window
#: doesn't hide one there. Messenger's window stays: hundreds of old chats sit in its inbox.
_ANY_AGE_IN_INBOX = "source = 'linkedin'"
_NOT_SNOOZED = f"m.thread_id NOT IN {_SNOOZED_NOW}"
#: Threads a Messenger message-request/spam classification keeps out of the inbox and the unread counts
#: (both kinds hidden from the inbox). The two kinds split across views: "You may know" requests show in the
#: Requests folder, spam requests in the Spam folder (Prime's placement decision, a2795 M22).
_REQUEST_THREADS = "(SELECT thread_id FROM messages WHERE request != '')"
_YMK_REQUEST_THREADS = "(SELECT thread_id FROM messages WHERE request = 'request')"
_NOT_REQUEST = f"m.thread_id NOT IN {_REQUEST_THREADS}"
#: SQL 0/1: whether thread ``m`` is in the inbox view (an in-inbox message, not snoozed, not a request).
_VISIBLE_THREAD = f"(CASE WHEN {_IN_INBOX} AND {_NOT_SNOOZED} AND {_NOT_REQUEST} THEN 1 ELSE 0 END)"

#: SQL predicate: a chat note-to-self / self-DM row -- Scott's own line (``from_address='self'``)
#: addressed only to himself (``to_line='me'``). Such a row is an inbox thread on its own identity,
#: so a per-source inbox-truth sweep must NEVER drop it even when its id was absent from the swept set
#: (a self-DM is not matched by Slack's "to:me" union, and need not ride a DOM list). See is_self_addressed.
_CHAT_SELF_ROW = (
    "(source IN ('slack', 'messages', 'messenger', 'linkedin') "
    "AND from_address = 'self' AND LOWER(TRIM(to_line)) = 'me')"
)

# Google Messages' list line for a reaction ("\u200b❤️\u200b to “see you”", behind "Alex: " in a group) is no message: it
# is hidden once a bubble with those words, old or new, carries that emoji (a2905). Compared without spaces, U+200B and
# U+FE0F, which the two don't draw alike.
_PLAIN_TEXT = "REPLACE(REPLACE(REPLACE({0}, ' ', ''), char(8203), ''), char(65039), '')"
_LINE = _PLAIN_TEXT.format("messages.snippet")
_REACTED_TO = f"rtrim(substr({_LINE}, instr({_LINE}, 'to' || char(8220)) + 3), char(8221))"
_REACTED_BY_WITH = f"substr({_LINE}, 1, instr({_LINE}, 'to' || char(8220)) - 1)"
_REACTION_LINE_SHOWN_ON_BUBBLE = (
    "(mb.message_id LIKE 'messages:M%' AND mb.reactions NOT IN ('', '[]')"
    f" AND instr(messages.snippet, char(8203)) > 0 AND instr({_LINE}, 'to' || char(8220)) > 1"
    f" AND {_REACTED_TO} <> '' AND {_REACTED_TO} = substr(rtrim({_PLAIN_TEXT.format('mb.snippet')}, char(8221)), 1,"
    f" MAX(40, length({_REACTED_TO})))"
    f" AND instr({_PLAIN_TEXT.format('mb.reactions')},"
    f" '\"' || substr({_REACTED_BY_WITH}, instr({_REACTED_BY_WITH}, ':') + 1) || '\"') > 0)"
)

# The words of a Google Messages list line (``messages``) are those of a bubble (``mb``). A "_~line_" bubble is an
# incoming text kept from the list when a newer line took its place (a2946): never his reply, even in the same words.
# The list has its own word for what a bubble holds (_LISTED_AS): any file is "File", while its bubble names it,
# "[File: plan.pdf]" (a3022); a picture and a voice message are not called what Bento calls them (a3054; the names are
# bentoMsgMediaLabel's, in messages-content.js). "Video" is the same in both. NULL, so never equal, for other bubbles.
_LISTED_AS = (
    "CASE WHEN instr(mb.snippet, '[File: ') > 0 THEN 'File' WHEN mb.snippet = 'Photo' THEN 'Picture'"
    " WHEN mb.snippet = 'Voice message' THEN 'Audio clip' END"
)
_LINE_REPEATS_BUBBLE = (
    "(REPLACE(mb.snippet, ' ', '') = REPLACE(messages.snippet, ' ', '')"
    f" OR messages.snippet = {_LISTED_AS} OR (messages.chip = 'Group DM'"
    f" AND substr(messages.snippet, instr(messages.snippet, ': ')) = ': ' || {_LISTED_AS}"
    " AND instr(' ' || mb.from_name, ' ' || substr(messages.snippet, 1, instr(messages.snippet, ': ') - 1)) > 0)"
    " OR (messages.chip = 'Group DM' AND instr(messages.snippet, ': ') > 1"
    " AND instr(' ' || mb.from_name, ' ' || substr(messages.snippet, 1, instr(messages.snippet, ': ') - 1)) > 0"
    " AND REPLACE(substr(messages.snippet, instr(messages.snippet, ': ') + 2), ' ', '')"
    " = substr(REPLACE(mb.snippet, ' ', ''), 1, MAX(40,"
    " length(REPLACE(substr(messages.snippet, instr(messages.snippet, ': ') + 2), ' ', ''))))))"
)

# A chat's list-preview row ('<source>:L…') copies its latest line, so it is hidden (never deleted: it holds the chat's
# inbox place) once the thread holds that line as a real message ('<source>:M…'). Inert for other rows.
# Messages (a2819): only the NEWEST message counts, or a new text not yet collected would be lost. A repeat within an
# hour is the same line; so is any repeat after a reaction, which moves the list's time only, or of 40 characters
# (a2901). A group's preview starts with the sender ("Alex: hi"), may be cut short, and spaces line breaks differently.
# A reaction's line: see _REACTION_LINE_SHOWN_ON_BUBBLE (a2905).
# LinkedIn (a2820): hidden by a message at or after its time, or the same snippet within an hour of it.
# Gmail (a2821): a row known only by its id is hidden beside real messages until its source fills it in.
_CHAT_PREVIEW_HIDDEN = (
    " AND NOT ((message_id LIKE 'messages:L%' OR message_id LIKE 'messenger:L%' OR message_id LIKE 'linkedin:L%')"
    " AND EXISTS (SELECT 1 FROM messages mb WHERE mb.thread_id = messages.thread_id"
    " AND ((mb.message_id LIKE 'messages:M%'"
    " AND {same_words} AND NOT (messages.from_address = 'self' AND instr(mb.message_id, '_~line_') > 0)"
    " AND (COALESCE(julianday(messages.ts_utc) - julianday(mb.ts_utc), 0) <= 1.0 / 24"
    " OR mb.reactions NOT IN ('', '[]') OR length(REPLACE(mb.snippet, ' ', '')) >= 40)"
    " AND NOT EXISTS (SELECT 1 FROM messages nb WHERE nb.thread_id = mb.thread_id"
    " AND nb.message_id LIKE 'messages:M%' AND nb.ts_utc > mb.ts_utc))"
    " OR {reaction_line}"
    " OR mb.message_id LIKE 'messenger:M%'"
    " OR (mb.message_id LIKE 'linkedin:M%'"
    " AND (COALESCE(julianday(mb.ts_utc) >= julianday(messages.ts_utc), 0)"
    " OR (mb.snippet = messages.snippet"
    " AND COALESCE(ABS(julianday(mb.ts_utc) - julianday(messages.ts_utc)) <= 1.0 / 24, 0)))))))"
    " AND NOT (source = 'gmail' AND ts_utc = '' AND from_address = '' AND subject = '' AND body_text = ''"
    " AND EXISTS (SELECT 1 FROM messages fb WHERE fb.thread_id = messages.thread_id AND fb.ts_utc <> '')) "
).replace("{reaction_line}", _REACTION_LINE_SHOWN_ON_BUBBLE)
_CHAT_PREVIEW_HIDDEN = _CHAT_PREVIEW_HIDDEN.replace("{same_words}", _LINE_REPEATS_BUBBLE)

# Whether the text of a Google Messages list line, or one kept from it (``messages``), is also stored as a real message:
# someone else's bubble with its words, at a time its rough one may stand for (``:window``, in days), or at any time
# when a reaction or 40 characters vouch for it, as above. A short text said again after another message is a new one.
_LINE_COLLECTED = (
    "SELECT 1 FROM messages JOIN messages mb ON mb.thread_id = messages.thread_id"
    " WHERE messages.message_id = :line AND mb.message_id LIKE 'messages:M%' AND instr(mb.message_id, '_~line_') = 0"
    " AND mb.from_address <> 'self' AND {same_words} AND (length(REPLACE(mb.snippet, ' ', '')) >= 40"
    " OR ((mb.reactions NOT IN ('', '[]')"
    " OR COALESCE(ABS(julianday(messages.ts_utc) - julianday(mb.ts_utc)), 0) <= :window)"
    " AND NOT EXISTS (SELECT 1 FROM messages nb WHERE nb.thread_id = mb.thread_id"
    " AND nb.message_id LIKE 'messages:M%' AND instr(nb.message_id, '_~line_') = 0 AND nb.ts_utc > mb.ts_utc"
    " AND julianday(nb.ts_utc) < julianday(messages.ts_utc) - 1.0 / 1440))) LIMIT 1"
).replace("{same_words}", _LINE_REPEATS_BUBBLE)

# When the message a Google Messages list line (``m``) previews was said, by the message itself. The list gives an age,
# which the collector can only round: "1 min" reads up to a minute late, and "2 hr" up to an hour (a3023). NULL when the
# line has a clock time, or no message with its words is stored from just before it.
_LINE_SAID_AT = (
    "(SELECT mb.ts_utc FROM messages mb WHERE m.message_id LIKE 'messages:L%' AND m.date_raw NOT LIKE '%:%'"
    " AND mb.thread_id = m.thread_id AND mb.message_id LIKE 'messages:M%' AND instr(mb.message_id, '_~line_') = 0"
    " AND {same_words} AND strftime('%s', m.ts_utc) - strftime('%s', mb.ts_utc) BETWEEN 1 AND"
    " CASE WHEN m.date_raw GLOB '[0-9]*h*' THEN 3600"
    " WHEN m.date_raw GLOB '[0-9]*m*' OR LOWER(m.date_raw) IN ('now', 'just now') THEN 60 ELSE 0 END"
    " ORDER BY mb.ts_utc DESC LIMIT 1)"
).replace("{same_words}", _LINE_REPEATS_BUBBLE.replace("messages.", "m."))

# One row per thread (its latest message's fields plus derived title/count/unread/starred), newest
# first. Shared by list_threads (the folder/label views) and search_threads (full-text search) so the
# two can never drift in row shape. ``{clauses}`` takes extra AND-conditions on the latest-message
# row ``m``; ``{tail}`` takes the LIMIT. Values are always bound, and the
# clauses' values twice: they stand once where the threads are chosen and once on the row (see _LATEST_ROW).
_THREAD_ROW_SELECT = (
    """
SELECT m.thread_id, m.source, m.account, m.from_name, m.from_address,
       m.subject, m.date_raw, m.snippet, m.received_at, m.reactions, m.chip, m.request, m.e2ee,
       -- A Messenger chat's own profile photo, or its latest sender's when it has none (see _store_face_locked).
       COALESCE((SELECT f.image_url FROM avatar_cache f
                 WHERE f.cache_key IN (m.thread_id || ':', m.thread_id || ':' || m.from_name)
                 ORDER BY LENGTH(f.cache_key) LIMIT 1), m.avatar_url) AS avatar_url,
       -- The list timestamp: the latest message, or the time a snooze woke the thread if that is later, so
       -- a woken thread returns to the top of the inbox as Gmail does. ``m`` is already the thread's newest
       -- row (the WHERE below picks it by ts), across both real bubbles (messenger:M…) and the list-summary
       -- row (messenger:L…), so its own ts is the thread's newest time -- a fresh incoming preview on a chat
       -- not yet opened (a newer L row, no bubble for it) bumps the thread, which earlier preferring the
       -- newest bubble suppressed (a2795 QE A05). Once the chat is backfilled its bubble becomes newest. #11.
       -- A Google Messages list line has only a rough time, so the message it previews says when (a3023).
       MAX(COALESCE({line_said_at}, NULLIF(m.ts_utc, ''), m.received_at),
           COALESCE((SELECT s.until FROM snoozes s WHERE s.thread_id = m.thread_id
                     AND s.until <= strftime('%Y-%m-%dT%H:%M:%S', 'now')), '')) AS timestamp,
       -- Row title. Gmail AND Slack CHANNELS: the thread's EARLIEST (root) message -- Scott's
       -- original rule, "use the first message in a thread for the title". Slack DM / Group DM
       -- (chip not '#…'): the OTHER party's LATEST line -- the latest message whose sender isn't
       -- Scott (from_address='self'); if every message is his, fall back to the latest.
       (SELECT c.subject FROM messages c WHERE c.thread_id = m.thread_id
           ORDER BY
             CASE WHEN m.source IN ('slack', 'messages', 'messenger', 'linkedin') AND m.chip NOT LIKE '#%'
                       AND c.from_address = 'self'
                  THEN 1 ELSE 0 END ASC,
             CASE WHEN m.source IN ('slack', 'messages', 'messenger', 'linkedin') AND m.chip NOT LIKE '#%'
                  THEN COALESCE(NULLIF(c.ts_utc, ''), c.received_at) END DESC,
             CASE WHEN NOT (m.source IN ('slack', 'messages', 'messenger', 'linkedin') AND m.chip NOT LIKE '#%')
                  THEN COALESCE(NULLIF(c.ts_utc, ''), c.received_at) END ASC,
             c.rowid ASC LIMIT 1) AS title,
       -- What the open thread shows: a list preview that copies a bubble is not a second message.
       (SELECT COUNT(*) FROM messages WHERE messages.thread_id = m.thread_id{preview_hidden}) AS message_count,
       (SELECT MAX(c.unread) FROM messages c WHERE c.thread_id = m.thread_id) AS unread,
       EXISTS(
           SELECT 1 FROM message_labels ml2
           JOIN labels l2 ON l2.id = ml2.label_id
           JOIN messages c2 ON c2.message_id = ml2.message_id
           WHERE c2.thread_id = m.thread_id AND l2.path = 'Starred'
       ) AS starred,
       -- Thread-level inbox membership (any in_inbox message), reusing the _IN_INBOX predicate so the row
       -- shape the change feed hands the client agrees with the inbox views. 1/0; the caller reads it bool.
       (CASE WHEN {in_inbox} THEN 1 ELSE 0 END) AS in_inbox
FROM messages m
WHERE m.rowid IN (SELECT (
    SELECT c.rowid FROM messages c WHERE c.thread_id = t.thread_id
    -- Pick the thread's representative row by time, but DEMOTE a coarse Messenger list-summary row (its time
    -- came from an Nd/Nw/Ny or weekday/date age label, with no clock) when the thread also holds a PRECISE
    -- row (a real bubble with a clock, or an Nm/Nh preview): a coarse "1w" placeholder must not override a
    -- precise bubble whose time falls inside that window and overshoot the sort to local midnight (a2795
    -- M15). A coarse row still wins when it is the only kind present (a never-opened, preview-only thread).
    ORDER BY
      CASE WHEN c.source = 'messenger' AND c.date_raw <> '' AND c.date_raw NOT LIKE '%:%'
                AND NOT (c.date_raw GLOB '[0-9]*m' OR c.date_raw GLOB '[0-9]*h')
                AND EXISTS (SELECT 1 FROM messages p WHERE p.thread_id = c.thread_id
                            AND NOT (p.source = 'messenger' AND p.date_raw <> '' AND p.date_raw NOT LIKE '%:%'
                                     AND NOT (p.date_raw GLOB '[0-9]*m' OR p.date_raw GLOB '[0-9]*h')))
           THEN ''
           -- A Gmail row still waiting for its source has no time of its own (a2864): demoted to
           -- timeless here exactly as recent_ts() treats it, so count and list agree on what is recent.
           WHEN {unsourced_gmail}
           THEN '' ELSE COALESCE(NULLIF(c.ts_utc, ''), c.received_at) END DESC,
      -- At the same time the message itself outranks the list row previewing it: only the message knows its
      -- sender when the row was made from an open chat, whose preview has no "You: " (a2825).
      c.message_id LIKE 'messenger:L%' ASC,
      c.rowid DESC LIMIT 1
) FROM (SELECT DISTINCT m.thread_id FROM messages m WHERE 1{clauses}) t){clauses}
ORDER BY timestamp DESC, m.rowid DESC
{tail}
""".replace("{preview_hidden}", _CHAT_PREVIEW_HIDDEN)
    .replace("{line_said_at}", _LINE_SAID_AT)
    .replace("{in_inbox}", _IN_INBOX)
    .replace("{unsourced_gmail}", _GMAIL_UNSOURCED.format(p="c."))
)

#: How many search results show at first, and how many more each "Load more" brings (a2988).
SEARCH_PAGE = 25

# A page of search results, and how many there are in all. The threads a platform's own search found for the phrase
# (search_hits) come before the rest: they are often years old, and by date alone they'd sit under every newer match.
# When they fill more than a page, the accounts take turns, so one account's many hits can't push another's few off
# the first page. Each page of hits, and then everything else, reads newest first. ``{found}`` is _THREAD_ROW_SELECT.
_SEARCH_PAGE_SELECT = """
WITH found AS ({found}),
marked AS (
    SELECT found.*, thread_id IN (SELECT h.thread_id FROM messages h JOIN search_hits s ON s.message_id = h.message_id
                                  WHERE s.query = ?) AS hit FROM found
),
turns AS (
    SELECT marked.*, ROW_NUMBER() OVER (PARTITION BY hit, account ORDER BY timestamp DESC, thread_id) AS turn
    FROM marked
),
placed AS (
    SELECT turns.*, CASE WHEN hit THEN
        (ROW_NUMBER() OVER (PARTITION BY hit ORDER BY turn, timestamp DESC, thread_id) - 1) / {page}
        ELSE 0 END AS hit_page FROM turns
)
SELECT placed.*, COUNT(*) OVER () AS total FROM placed
ORDER BY hit DESC, hit_page, timestamp DESC, thread_id LIMIT ? OFFSET ?
""".replace("{page}", str(SEARCH_PAGE))

# Search-query tokeniser: each token is an optional `operator:` prefix on either a "quoted phrase"
# or a bare run of non-space characters.
_SEARCH_TOKEN_RE = re.compile(r'(?:(\w+):)?"([^"]*)"|(?:(\w+):)?(\S+)')
_SEARCH_DATE_RE = re.compile(r"^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$")
_MAX_MONTH = 12
_MAX_DAY = 31
_SEND_TOKEN_BYTES = 24  # entropy for a one-time draft-send token


_SLACK_ARCHIVES_RE = re.compile(r"/archives/([A-Za-z0-9]+)")
# An "@handle" entry in a Slack "to" line (a whole comma-separated entry, never an address).
_SLACK_TO_HANDLE_RE = re.compile(r"(?:^|(?<=, ))@([A-Za-z0-9._-]+)(?=,|$)")


# One row per label with its direct message count (distinct messages carrying it). Callers
# append a WHERE/JOIN/ORDER tail; the count subquery is correlated on l.id, so a JOIN that
# fans the label across its messages still reports the true per-label total.
_LABEL_SELECT = """
SELECT l.id, l.name, l.parent_id, l.color, l.path,
       (SELECT COUNT(DISTINCT mlc.message_id) FROM message_labels mlc
        WHERE mlc.label_id = l.id) AS count
FROM labels l
"""

# The whole-query forms built once from _LABEL_SELECT, so the methods that run them stay
# one line each and the join/order tail lives in exactly one place per shape.
_LABEL_BY_ID = _LABEL_SELECT + " WHERE l.id = ?"
_LABELS_ALL = _LABEL_SELECT + " ORDER BY l.path"
_LABELS_FOR_MESSAGE = (
    _LABEL_SELECT + " JOIN message_labels ml ON ml.label_id = l.id WHERE ml.message_id = ? ORDER BY l.path"
)
_LABELS_FOR_THREAD = (
    _LABEL_SELECT + " JOIN message_labels ml ON ml.label_id = l.id"
    " JOIN messages m ON m.message_id = ml.message_id"
    " WHERE m.thread_id = ? GROUP BY l.id ORDER BY l.path"
)
# The batch form of _LABELS_FOR_THREAD: same columns in the same order (so _row_to_label reads
# them identically), plus the owning thread_id so one query can be bucketed per thread. The
# SELECT list is spelled out rather than reusing _LABEL_SELECT because thread_id has to sit
# before FROM. The {ids} placeholder list is filled with bound ? params, never interpolated.
_LABELS_FOR_THREADS = (
    "SELECT l.id, l.name, l.parent_id, l.color, l.path,"
    " (SELECT COUNT(DISTINCT mlc.message_id) FROM message_labels mlc WHERE mlc.label_id = l.id) AS count,"
    " m.thread_id AS thread_id"
    " FROM labels l JOIN message_labels ml ON ml.label_id = l.id"
    " JOIN messages m ON m.message_id = ml.message_id"
    " WHERE m.thread_id IN ({ids}) GROUP BY m.thread_id, l.id ORDER BY l.path"
)
# Batch snooze lookup: each thread's pending (not-yet-due) snooze. {ids} is filled with bound ?
# params, never interpolated values.
_SNOOZED_UNTIL_MANY = (
    "SELECT thread_id, until FROM snoozes WHERE thread_id IN ({ids}) AND until > strftime('%Y-%m-%dT%H:%M:%S', 'now')"
)

#: Sentinel for ``update_label``'s optional fields: tells "leave unchanged" apart from an
#: explicit ``None`` (which, for ``parent_id``, means "make this a top-level label").
UNSET: object = object()


_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


# After this many collision heals, a row's backfill fetch keeps resolving to a Message-ID a sibling
# holds: the two rows are the same underlying message under different keys (a true duplicate, not the
# old stale-sibling residue), so the row backs off the body worklist instead of retrying every cycle.
_BODY_COLLISION_LIMIT = 3

# After this many fetches that came back with no usable body, a row backs off the body worklist. A
# message the om view can never render -- attachment- or calendar-only mail, a source that will not
# parse -- otherwise returns empty every cycle and is re-requested forever (the empty-body retry loop);
# this caps it the same way _BODY_COLLISION_LIMIT caps a true duplicate.
_BODY_MISS_LIMIT = 3
# Times a REFUSED Gmail write (the tab tried and Gmail said no) is sent again before Bento gives
# up, rolls its own change back and lets Gmail win.
ACTION_MAX_ATTEMPTS = 3
#: How long an action pressed in the web app waits before the extension may have it, so Undo can still take it
#: back. The page's Undo button lasts as long, counted from the press, so it is gone before this ends.
ACTION_UNDO_WINDOW = timedelta(seconds=8)
# A "Gmail tab not ready" result is transient, not a refusal: the whole batch could not even be
# attempted (the account's tab is still loading or signed out). Such a result holds the action
# pending on its OWN budget -- separate from the refusal attempts above -- and backs off, so a tab
# that stays not-ready for a minute does not burn the three refusal tries in seconds and bounce the
# mail back into the inbox. It is only failed after this many holds or once it has waited this long.
ACTION_MAX_RETRIES = 20
ACTION_RETRY_WINDOW = timedelta(hours=1)
#: How soon the extension comes for an action when it can. One left longer shows as waiting on its conversation.
ACTION_PICKUP = timedelta(seconds=10)
# Each successive transient hold waits twice as long as the last (2s, 4s, 8s, ...), capped here, so
# the drain does not re-offer the action into the same not-ready tab on every cycle.
ACTION_RETRY_BACKOFF_CAP = timedelta(minutes=5)


#: A Gmail user label's internal id as the web client names it ('^x_N'; the API calls it 'Label_N').
_GMAIL_USER_LABEL_ID = re.compile(r"^\^x_[0-9A-Za-z_]+$")
# An action handed to the extension with no report after this long counts as a failed try: the
# browser closed or the worker died mid-batch. A Gmail label change is safe to send twice.
ACTION_REPORT_TIMEOUT = timedelta(minutes=5)
#: How much of a Slack thread's first line its header title shows after the channel or DM.
_SLACK_TITLE_LINE_CHARS = 80
# A draft handed to the extension to send with no report after this long fails back to a draft. It
# is never re-queued on its own: unlike a label change, the mail may already have gone out.
SEND_REPORT_TIMEOUT = timedelta(minutes=10)
#: Most label ids the extension is asked to learn by search per full inbox read (one search each).
GMAIL_LABEL_LEARN_MAX = 5
#: The system folders Bento files Gmail mail in from the labels Gmail has on each message.
GMAIL_FOLDER_LABELS = ("Spam", "Trash", "Sent")
#: How many messages one full read looks up singly to settle their folder; each costs one search.
GMAIL_FOLDER_CHECK_MAX = 10
#: How many messages one full read asks Gmail about because they may be a draft it no longer has (up to
#: four searches each), and how old one must be, so Gmail's search has had time to list it.
GMAIL_GHOST_CHECK_MAX = 5
GMAIL_GHOST_MIN_AGE = timedelta(minutes=10)
#: Gmail empties mail out of Trash by itself after 30 days; a day less leaves room for clocks.
GMAIL_TRASH_KEEPS = timedelta(days=29)
#: The sender Gmail gives the reminder it adds to a conversation when a snooze ends. It is not mail.
GMAIL_REMINDER_SENDER = "(unknown sender)"

# The thread-detail queries, as plain literal SQL -- no interpolation, so there is no string-SQL
# injection surface (every runtime value is a bound ``?`` parameter). The ordering key is the canonical
# UTC timestamp falling back to the ingest time, ties broken on rowid; a "Load older" cursor encodes
# exactly that pair so a page boundary is stable even when two messages share a timestamp. One metadata
# query (cheap columns, whole thread) feeds the title/participants/count; the three page queries load
# full rows oldest-first (all), newest-first capped (the newest page), or newest-first capped and
# strictly older than a cursor (an older page).
_THREAD_META_SQL = (
    "SELECT message_id, source, account, from_name, from_address, to_line, "
    "subject, chip, summary, rowid, COALESCE(NULLIF(ts_utc, ''), received_at) AS timestamp "
    "FROM messages WHERE thread_id = ? "
    + _CHAT_PREVIEW_HIDDEN
    + "ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) ASC, rowid ASC"
)
# A message's profile photo: on Messenger the sender's own in this chat, and in a one-to-one chat the chat's photo is
# the other person's (see _store_face_locked). Scott's own lines have none. Elsewhere the one stored on the message.
_SENDER_FACE_SQL = (
    "COALESCE((SELECT f.image_url FROM avatar_cache f WHERE messages.from_address <> 'self' AND f.cache_key IN "
    "(messages.thread_id || ':' || messages.from_name, "
    "CASE WHEN messages.chip = 'Group DM' THEN '' ELSE messages.thread_id || ':' END) "
    "ORDER BY LENGTH(f.cache_key) DESC LIMIT 1), avatar_url) AS avatar_url"
)
# The full message columns the page queries select (what _row_to_stored_message reads), spelled out in
# each query as pure literals so there is no dynamic SQL construction at all.
_THREAD_PAGE_ALL_SQL = (
    "SELECT message_id, source, account, from_name, from_address, to_line, "
    "subject, date_raw, body_text, body_html, eml, summary, reactions, permalink, "
    + _SENDER_FACE_SQL
    + ", chip, photos, reply_to, media, sms, files, rowid, COALESCE(NULLIF(ts_utc, ''), received_at) AS timestamp "
    "FROM messages WHERE thread_id = ? "
    + _CHAT_PREVIEW_HIDDEN
    + "ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) ASC, rowid ASC"
)
_THREAD_PAGE_NEWEST_SQL = (
    "SELECT message_id, source, account, from_name, from_address, to_line, "
    "subject, date_raw, body_text, body_html, eml, summary, reactions, permalink, "
    + _SENDER_FACE_SQL
    + ", chip, photos, reply_to, media, sms, files, rowid, COALESCE(NULLIF(ts_utc, ''), received_at) AS timestamp "
    "FROM messages WHERE thread_id = ? "
    + _CHAT_PREVIEW_HIDDEN
    + "ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) DESC, rowid DESC LIMIT ?"
)
_THREAD_PAGE_BEFORE_SQL = (
    "SELECT message_id, source, account, from_name, from_address, to_line, "
    "subject, date_raw, body_text, body_html, eml, summary, reactions, permalink, "
    + _SENDER_FACE_SQL
    + ", chip, photos, reply_to, media, sms, files, rowid, COALESCE(NULLIF(ts_utc, ''), received_at) AS timestamp "
    "FROM messages WHERE thread_id = ? " + _CHAT_PREVIEW_HIDDEN + "AND (COALESCE(NULLIF(ts_utc, ''), received_at) < ? "
    "OR (COALESCE(NULLIF(ts_utc, ''), received_at) = ? AND rowid < ?)) "
    "ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) DESC, rowid DESC LIMIT ?"
)


# Threads whose largest reference chain (MAX(expected_count), set from real source) exceeds the rows
# we hold -- replies never scraped as a list row. Two complete literal forms (all accounts, one
# account) so the SQL is never built from runtime fragments. A thread with a futile enumeration in the
# last week (enum_attempts) is left out, so it is not reopened every pass.
_ENUM_PENDING_SQL_ALL = (
    "SELECT thread_id, account, MAX(expected_count) AS want, COUNT(*) AS have,"
    " MAX(COALESCE(NULLIF(ts_utc, ''), received_at)) AS recent FROM messages"
    " WHERE source = 'gmail' AND thread_id NOT IN"
    " (SELECT thread_id FROM enum_attempts WHERE tried_at > strftime('%Y-%m-%dT%H:%M:%S', 'now', '-7 days'))"
    " GROUP BY thread_id HAVING want > have ORDER BY recent DESC, thread_id LIMIT ?"
)
_ENUM_PENDING_SQL_ACCOUNT = (
    "SELECT thread_id, account, MAX(expected_count) AS want, COUNT(*) AS have,"
    " MAX(COALESCE(NULLIF(ts_utc, ''), received_at)) AS recent FROM messages"
    " WHERE source = 'gmail' AND account = ? AND thread_id NOT IN"
    " (SELECT thread_id FROM enum_attempts WHERE tried_at > strftime('%Y-%m-%dT%H:%M:%S', 'now', '-7 days'))"
    " GROUP BY thread_id HAVING want > have ORDER BY recent DESC, thread_id LIMIT ?"
)

# A Gmail message still missing its text, whose accounts are asked for on every pass. Same words in both, as below.
_BODILESS = "source = 'gmail' AND files_only = 0 AND TRIM(COALESCE(body_text, '')) = ''"
_BODILESS_INDEX = "CREATE INDEX IF NOT EXISTS idx_messages_bodiless ON messages(account) WHERE " + _BODILESS
# One the body fetch should still try. A row that has collided with a sibling's Message-ID too many times is a
# confirmed duplicate (one message under two keys), and one whose fetch keeps coming back with no usable body is one
# the om view can never render: both are dropped so they stop being asked for (the empty-body loop). Takes both limits.
_NEEDS_BODY = (
    _BODILESS + " AND TRIM(COALESCE(body_html, '')) = ''"
    " AND COALESCE(body_collisions, 0) < ? AND COALESCE(body_misses, 0) < ?"
)
_THREAD_BODILESS_SQL = (
    "SELECT message_id, thread_id, account FROM messages WHERE thread_id = ? AND "  # noqa: S608 -- two constants
    + _NEEDS_BODY
    + " ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) DESC, rowid DESC LIMIT ?"
)
_BODILESS_ACCOUNTS_SQL = "SELECT DISTINCT account FROM messages WHERE " + _BODILESS + " AND account <> ''"  # noqa: S608

# A message with a body and no summary yet. The index and the query must say it in the same words, or SQLite reads the
# whole table instead.
_UNSUMMARISED = "TRIM(COALESCE(body_text, '')) <> '' AND TRIM(COALESCE(summary, '')) = ''"
_UNSUMMARISED_INDEX = (
    "CREATE INDEX IF NOT EXISTS idx_messages_unsummarised ON messages(message_id) WHERE " + _UNSUMMARISED
)
_UNSUMMARISED_SQL = (
    "SELECT message_id, account, subject, body_text FROM messages WHERE "  # noqa: S608 -- both halves are constants
    + _UNSUMMARISED
    + " ORDER BY COALESCE(NULLIF(ts_utc, ''), received_at) DESC LIMIT ?"
)
