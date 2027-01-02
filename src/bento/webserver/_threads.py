# SPDX-License-Identifier: AGPL-3.0-or-later
"""Threads, messages, drafts, newsletters/nuggets, folders, labels, and snooze."""

from __future__ import annotations

from collections.abc import Sequence
from typing import TYPE_CHECKING
from urllib.parse import quote, unquote

# The package namespace is the monkeypatch seam for summarize_message (tests patch
# bento.webserver.summarize_message); resolve it off the package at call time.
from bento import webserver
from bento.eml import FILE_SOURCES, NO_BODY, SAFE_IMAGE_MIME_TYPES, html_to_text, list_attachments
from bento.newsletter import (
    NewsletterDigester,
    NewsletterMessage,
    article_links,
    is_newsletter,
    open_memory_client,
    resolve_article_url,
)
from bento.sources import KNOWN_SOURCES, SOURCES
from bento.sources._contract import new_person_id
from bento.store import (
    CATEGORY_PATH_TOKENS,
    FOLDER_LABEL_PATHS,
    RESERVED_LABEL_PATHS,
    SEARCH_PAGE,
    CountScope,
    LabelRow,
    ThreadDetail,
    ThreadRow,
    slack_conv_from_permalink,
)
from bento.summarize import draft_reply

from ._constants import (
    _NEWSLETTER_BATCH,
    _SUMMARIZE_ON_OPEN_CAP,
    _SUMMARY_COOLDOWN_SECONDS,
    _THREAD_PAGE_DEFAULT,
    _THREAD_PAGE_MAX,
    _THREAD_PAGE_MIN,
    log,
)
from ._helpers import (
    Response,
    _account_json,
    _chip_json,
    _int_list,
    _int_param,
    _json,
    _json_object_body,
    _label_json,
    _label_update_fields,
    _recipients_json,
    _reply_recipients,
    _size_words,
    _str_param,
)

if TYPE_CHECKING:
    from bento.store import StoredMessage

    from ._protocol import AppProtocol

    _Base = AppProtocol
else:
    _Base = object


class ThreadsMixin(_Base):
    """Threads, messages, drafts, newsletters/nuggets, folders, labels, and snooze."""

    #: Opens an MCP client for a memory server config; tests swap in a fake.
    _memory_connect = staticmethod(open_memory_client)

    #: Follows a newsletter link to its real article; tests swap in a fake.
    _resolve_url = staticmethod(resolve_article_url)

    def _api_threads(self, query: dict[str, list[str]]) -> Response:
        # A snooze that has come due unarchives its thread at the source on whichever of the extension's
        # pending-accounts poll or a thread-list read happens first, so it is back in the inbox here.
        self._wake_due_source_snoozes()
        limit = _int_param(query, "limit", 200)
        since = self._window_since()
        # account scopes a view to one account; absent means every enabled account (All inboxes).
        account = _str_param(query, "account", "")
        accounts = [account] if account else self._store.enabled_account_addresses()
        # Full-text search across ALL stored mail (not just the loaded view): q with operators.
        # Searches every enabled account unless account= scopes it; paged by limit/offset.
        q = _str_param(query, "q", "").strip()
        if q:
            limit = _int_param(query, "limit", SEARCH_PAGE)
            offset = _int_param(query, "offset", 0)
            rows, total = self._store.search_page(q, accounts=accounts, limit=limit, offset=offset)
            return _json(
                200,
                {
                    "threads": self._thread_rows_json(rows),
                    "count": len(rows),
                    "total": total,
                    "search": True,
                },
            )
        if query.get("label"):
            rows = self._store.list_threads(
                limit, label_id=_int_param(query, "label", 0), since=since, accounts=accounts
            )
        else:
            folder = _str_param(query, "folder", "allinboxes")
            if folder == "spam":
                # The Spam folder lists Gmail spam (the reserved Spam label) AND Messenger spam message-requests
                # (request = 'spam', which carry no label), so a spam-request is visible, not stranded (a2795 M22).
                rows = self._store.list_threads(limit, since=since, accounts=accounts, view="spam")
            elif folder in FOLDER_LABEL_PATHS:
                # A system folder (Starred/Sent/...): list via its reserved label, or empty
                # until the sweep has backed it.
                label_id = self._store.label_id_by_path(FOLDER_LABEL_PATHS[folder])
                if label_id is None:
                    return _json(200, {"threads": [], "count": 0})
                rows = self._store.list_threads(limit, label_id=label_id, since=since, accounts=accounts)
            else:
                # "allinboxes" and a per-account "inbox" both show inbox membership; "allmail"
                # shows everything for the scoped account(s). Slack rows are always in the union.
                # "snoozed" lists the threads snoozed and not yet due, whatever their age.
                inbox_only = folder in ("allinboxes", "inbox")
                if folder == "snoozed":
                    rows = self._store.list_snoozed_threads(
                        accounts if accounts is not None else self._store.enabled_account_addresses(), limit
                    )
                elif folder == "archived":
                    rows = self._store.list_threads(limit, since=since, accounts=accounts, view="archived")
                elif folder == "requests":
                    # The Messenger message-request folder ("You may know" + Spam), kept out of the inbox.
                    rows = self._store.list_threads(
                        limit, source="messenger", since=since, accounts=accounts, view="requests"
                    )
                else:
                    rows = self._store.list_threads(limit, inbox_only=inbox_only, since=since, accounts=accounts)
        return _json(
            200,
            {"threads": self._thread_rows_json(rows), "count": len(rows)},
        )

    def _thread_row_json(
        self,
        row: ThreadRow,
        *,
        labels: list[LabelRow] | None = None,
        snoozed_until: str | None = None,
    ) -> dict[str, object]:
        """One inbox-list row as JSON. The row's reserved labels (system folders and inbox
        categories) are kept out of the visible chips; the category ones are surfaced separately
        as ``categories`` tokens to drive the inbox category tabs.

        ``labels`` / ``snoozed_until`` let a list caller pass in data it prefetched for the whole
        page in one query each (see ``_thread_rows_json``), avoiding a per-row N+1 fan-out. When
        omitted they are fetched per-thread, so single-row callers are unchanged."""
        thread_labels = self._store.labels_for_thread(row.thread_id) if labels is None else labels
        snoozed = self._store.snoozed_until(row.thread_id) if snoozed_until is None else snoozed_until
        # The user (non-reserved) labels the row carries, and the reserved folder tokens it maps to, so the
        # change feed's client can place a new row into the folder/label views it belongs to (#121). The
        # folder tokens come from the shared FOLDER_LABEL_PATHS map, never a second hardcoded list.
        reserved = {label.path for label in thread_labels if label.path in RESERVED_LABEL_PATHS}
        user_labels = [label for label in thread_labels if label.path not in RESERVED_LABEL_PATHS]
        return {
            "thread_id": row.thread_id,
            "source": row.source,
            "account": row.account,
            "from_name": row.from_name,
            "from_address": row.from_address,
            "subject": row.subject,
            # Row display title = the thread's root (earliest) message text; snippet stays the latest.
            "title": row.title,
            # Conversation chip ('#channel' / 'DM' / 'Group DM' for Slack, '' for Gmail).
            "chip": row.chip,
            "date": row.date,
            "snippet": row.snippet,
            "message_count": row.message_count,
            "last_received": row.last_received,
            "timestamp": row.timestamp,
            # When a pending snooze is due (UTC ISO), "" when the thread isn't snoozed.
            "snoozed_until": snoozed,
            "unread": row.unread,
            "starred": row.starred,
            "participants": list(row.participants),
            "reactions": list(row.reactions),
            # Representative sender's avatar URL ('' = coloured initial). The UI loads it via
            # /api/avatar (Bento-cached bytes), never Slack's CDN directly.
            "avatar_url": row.avatar_url,
            # Messenger message-request class: '' ordinary, 'request' ("You may know"), 'spam'. Drives
            # the Requests folder and keeps the thread out of the main inbox.
            "request": row.request,
            # Whether this is an e2ee Messenger chat: the web greys "Report spam" off a non-e2ee thread
            # (Messenger only takes a spam report on encrypted chats).
            "e2ee": row.e2ee,
            # View membership for the live change feed (#121): whether the thread is in the inbox, the user
            # label ids/paths it carries, and the reserved folder tokens it sits in. The client's
            # threadBelongsToView mirrors the server list filters off exactly these fields.
            "in_inbox": row.in_inbox,
            "label_ids": [label.id for label in user_labels],
            "label_paths": [label.path for label in user_labels],
            "folders": [token for token, path in FOLDER_LABEL_PATHS.items() if path in reserved],
            "labels": [_chip_json(label) for label in user_labels],
            "categories": [
                CATEGORY_PATH_TOKENS[label.path] for label in thread_labels if label.path in CATEGORY_PATH_TOKENS
            ],
        }

    def _thread_rows_json(self, rows: Sequence[ThreadRow]) -> list[dict[str, object]]:
        """A whole list page as JSON, prefetching the labels and snooze state for every row in
        one query each (instead of two per row), then handing each row its own slice. Output is
        row-for-row identical to mapping ``_thread_row_json`` over ``rows``."""
        thread_ids = [row.thread_id for row in rows]
        labels_by_thread = self._store.labels_for_threads(thread_ids)
        snoozed_by_thread = self._store.snoozed_until_many(thread_ids)
        return [
            self._thread_row_json(
                row,
                labels=labels_by_thread.get(row.thread_id, []),
                snoozed_until=snoozed_by_thread.get(row.thread_id, ""),
            )
            for row in rows
        ]

    def _thread_page_size(self) -> int:
        """The thread view's page size: the ``thread_page_size`` setting, clamped to the safe bounds.
        A missing or non-numeric value falls back to the default."""
        try:
            raw = int(self._store.get_settings().get("thread_page_size", _THREAD_PAGE_DEFAULT))
        except (TypeError, ValueError):
            return _THREAD_PAGE_DEFAULT
        return max(_THREAD_PAGE_MIN, min(raw, _THREAD_PAGE_MAX))

    def _api_thread(self, thread_id: str, query: dict[str, list[str]]) -> Response:
        # The thread view loads the newest page and pages older messages in with "Load older": ``before``
        # is the cursor from the previous page, ``limit`` (clamped) overrides the setting's page size.
        before = _str_param(query, "before", "")
        limit = max(_THREAD_PAGE_MIN, min(_int_param(query, "limit", self._thread_page_size()), _THREAD_PAGE_MAX))
        detail = self._store.get_thread(unquote(thread_id), limit=limit, before=before or None)
        if detail is None:
            return _json(404, {"error": "no such thread"})
        return _json(200, self._thread_detail_json(detail))

    def _thread_detail_json(self, detail: ThreadDetail) -> dict[str, object]:
        """One thread's full detail as JSON -- the /api/threads/<id> shape. Shared by that endpoint
        and the GET /api/sync change feed, so the cache stores exactly what an open thread fetches."""
        react_refusals = self._store.gmail_react_refusals(detail.thread_id)
        return {
            "thread_id": detail.thread_id,
            "source": detail.source,
            "subject": detail.subject,
            "title": detail.title,
            "account": detail.account,
            "summary": detail.summary,
            # The conversation's own labels, which can sit on a row its messages don't include: a chat's hidden
            # list line, or an older page (a2991). A folder label there can be stale, so those stay out.
            "labels": [
                _chip_json(label)
                for label in self._store.labels_for_thread(detail.thread_id)
                if label.path not in RESERVED_LABEL_PATHS
            ],
            # Slack: everyone who posted, for the header's participants line.
            "participants": list(detail.participants),
            # Thread paging: the total message count and the "Load older" cursor. ``older_cursor`` is ""
            # when this detail already reaches the start of the thread; otherwise the client sends it
            # back as ``before=`` to load the next older page.
            "message_count": detail.message_count,
            "older_cursor": detail.older_cursor,
            # Whether this open thread is an e2ee Messenger chat: the toolbar greys "Report spam" off a
            # non-e2ee chat (matching the list row), so currentThread must carry it (a2795 live-QE #8).
            "e2ee": detail.e2ee,
            # Whether Messenger has it in its archive, for the address "Open in Messenger" goes to (a3048).
            "archived": detail.archived,
            # Whether this is Scott's Messenger self-chat: the toolbar greys Report spam off it (Messenger's
            # self-chat row menu has no Report), so currentThread must carry it (a2795 M23b).
            "self_chat": detail.self_chat,
            # Whether the thread is unread, so the toolbar offers Mark read or Mark unread, whichever applies.
            "unread": detail.unread,
            # Some of it is held only as Gmail's preview line, which ``body_text`` below then repeats: the page has the
            # rest fetched as it opens (a2978).
            "preview_only": detail.source == "gmail"
            and bool(self._store.thread_needing_body(detail.thread_id, limit=1)),
            "messages": [
                {
                    "message_id": m.message_id,
                    "source": m.source,
                    "from_name": m.from_name,
                    "from_address": m.from_address,
                    "to": m.to,
                    # Gmail: To and Cc as [{name, address}] from the message's own headers, for the
                    # header's "to me, Jo, +3" line and its expanded list.
                    "recipients": _recipients_json(m.eml, m.to) if m.source == "gmail" else {"to": [], "cc": []},
                    "subject": m.subject,
                    "date": m.date,
                    "timestamp": m.timestamp,
                    "body_text": m.body_text,
                    "body_html": m.body_html,
                    "eml": m.eml,
                    "reactions": list(m.reactions),
                    # Why Scott can't pick a reaction for this message any more, "" while he can (a2924).
                    "react_refusal": react_refusals.get(m.message_id, ""),
                    # The quoted message this one replies to (Messenger), for the small quote above the reply.
                    "reply_to": m.reply_to,
                    "media": list(m.media),
                    "sms": m.sms,
                    "permalink": m.permalink,
                    "avatar_url": m.avatar_url,
                    # Per-message summary for the Summary tab (summary of THIS message, "" until the
                    # worker fills it), and a one-line note of this message's attachments.
                    "summary": m.summary,
                    "attachments": m.attachments,
                    **self._attached_json(m),
                    "newsletter": self._newsletter_state(detail.account, m.message_id, m.source, m.from_address, m.eml),
                    "labels": [_chip_json(label) for label in self._store.labels_for_message(m.message_id)],
                }
                for m in detail.messages
            ],
        }

    def _files_json(self, m: StoredMessage) -> list[dict[str, str]]:
        """A message's files by name. ``url`` opens one in Bento, "" when Bento hasn't its contents; a Slack one then
        still has its ``link`` to open it there, and a Google Messages one its ``size`` in words."""
        if m.source in FILE_SOURCES:
            held = self._store.files_held([str(f["id"]) for f in m.files])
            named = [(str(f["name"]), f["id"] in held, str(f["link"])) for f in m.files]
        else:
            named = [(f.name, f.kept, "") for f in (list_attachments(m.eml) if m.source == "gmail" else [])]
        opens = f"/api/attachment?id={quote(m.message_id, safe='')}&n="
        files = [
            {"name": name, "url": f"{opens}{n}" if kept else "", "link": link}
            for n, (name, kept, link) in enumerate(named)
        ]
        if m.source == "messages":
            for shown, file in zip(files, m.files, strict=True):
                shown["size"] = _size_words(int(file["size"]))
        return files

    def _attached_json(self, m: StoredMessage) -> dict[str, list[dict[str, str]]]:
        """``photos``, the pictures to draw in a message, each served by Bento itself, and ``files``, whatever else is
        attached, by name. A Slack picture is a file too, so the picture carries that file's ``name`` and where it
        ``opens``, and the list leaves it out (a2922). It is drawn from the file once Bento has it, and until then from
        what was read off the page, which has a message's pictures in the order of its files."""
        files = self._files_json(m)
        # A LinkedIn picture is never one of its files. An image that is was sent as a file, and is listed as one.
        named = m.files if m.source == "slack" else ()
        images = [n for n, f in enumerate(named) if str(f["mime"]).startswith("image/")]
        drawable = [n for n in images if files[n]["url"] and m.files[n]["mime"] in SAFE_IMAGE_MIME_TYPES]
        pictures = [{"id": f"slack-{m.files[n]['id']}", "mime": str(m.files[n]["mime"])} for n in drawable]
        shown = drawable if drawable else images[: len(m.photos)]
        photos = [
            {"id": p["id"], "mime": p.get("mime", ""), "url": "/api/media?id=" + quote(p["id"], safe="")}
            for p in pictures or m.photos
        ]
        for photo, n in zip(photos, shown, strict=False):
            photo |= {"name": files[n]["name"], "opens": files[n]["url"] or files[n]["link"]}
        return {"photos": photos, "files": [f for n, f in enumerate(files) if n not in shown]}

    def _thread_summarize(self, path: str, origin: str | None) -> Response:
        """Generate (or return the cached) per-message summaries for an OPEN thread -- the Summary
        tab shows a summary of each message, so this fills in whatever is missing right away rather
        than waiting for the background worker. Returns ``{"messages": [{message_id, summary}, ...]}``
        with every message that now has one. Degrades to ``unavailable`` when the account's model is
        not configured/reachable -- never a 5xx, never crosses providers (summarize_message enforces)."""
        thread_id = unquote(path[len("/api/threads/") : -len("/summarize")])
        detail = self._store.get_thread(thread_id)
        if detail is None:
            return _json(404, {"error": "no such thread"}, origin)
        settings = self._store.get_settings()
        account_row = self._store.get_account(detail.account)
        model = account_row.summarizer_model if account_row else ""
        # Every already-cached per-message summary is returned; missing ones are generated
        # newest-first (the daemon backfills beyond the cap) so a long thread stays responsive.
        results: list[dict[str, str]] = [
            {"message_id": m.message_id, "summary": m.summary} for m in detail.messages if m.summary
        ]
        generated = 0
        any_body = False
        unavailable = False
        # A mail held only as its preview has that for a body here. Summarised now, that could land after the real text
        # did and stand for it, so it waits (a2978).
        previews = {item["message_id"] for item in self._store.thread_needing_body(thread_id, limit=200)}
        for m in reversed(detail.messages):
            if m.summary:
                continue
            body = (m.body_text or "").strip()
            if not body or m.message_id in previews:
                continue  # a shell with no body yet: wait for the backfill
            any_body = True
            if generated >= _SUMMARIZE_ON_OPEN_CAP:
                continue  # the rest are left to the background daemon
            generated += 1
            subject = m.subject or detail.subject
            summary = webserver.summarize_message(settings, detail.account, subject, body, model)
            if summary:
                self._store.set_message_summary(m.message_id, summary)
                results.append({"message_id": m.message_id, "summary": summary})
            else:
                unavailable = True
        payload: dict[str, object] = {"messages": results, "newsletters": self._digest_open_newsletters(detail)}
        # Flag unavailability only when there was something to summarise and nothing came back,
        # so the client can show "Add an OpenRouter key…" rather than silently blank tabs.
        if unavailable and any_body and not results:
            payload["unavailable"] = True
        return _json(200, payload, origin)

    def _newsletter_state(self, account: str, message_id: str, source: str, sender: str, eml: str) -> dict[str, object]:
        """Whether a message is a newsletter (None while its raw source hasn't arrived), Scott's
        per-sender override, and its cached digest, for the thread view."""
        sender = (sender or "").strip().lower()
        if source != "gmail":
            return {"detected": False, "mode": "", "sender": sender, "digest": None}
        mode = self._store.newsletter_sender_mode(account, sender)
        digest = self._store.newsletter_digest(message_id)
        return {
            "detected": is_newsletter(eml, account, mode),
            "mode": mode,
            "sender": sender,
            "digest": digest if digest and digest["status"] == "done" else None,
        }

    def _digest_open_newsletters(self, detail: ThreadDetail) -> list[dict[str, object]]:
        """Digest the open thread's newsletters that have none yet (newest first, a couple per open),
        and return every newsletter message's state so the Summary tab can show the nuggets."""
        settings = self._store.get_settings()
        out: list[dict[str, object]] = []
        made = 0
        for m in reversed(detail.messages):
            state = self._newsletter_state(detail.account, m.message_id, m.source, m.from_address, m.eml)
            if (
                state["detected"]
                and state["digest"] is None
                and (m.body_text or "").strip()
                and made < _NEWSLETTER_BATCH
            ):
                made += 1
                message = NewsletterMessage(
                    m.message_id,
                    detail.account,
                    m.from_address,
                    m.subject or detail.subject,
                    m.date,
                    m.body_text,
                    article_links(m.body_html),
                )
                if self._digest_message(settings, message):
                    state = self._newsletter_state(detail.account, m.message_id, m.source, m.from_address, m.eml)
            if state["detected"]:
                out.append({"message_id": m.message_id, "newsletter": state})
        return out

    def _newsletter_tick(self, settings: dict[str, object], cooldown: dict[str, float], now: float) -> None:
        """Digest a couple of new newsletters in the background. A checked message that isn't one is
        marked so it isn't looked at again; one the model can't do now is parked in ``cooldown``."""
        for row in self._store.newsletter_candidates(_NEWSLETTER_BATCH * 4):
            if row["message_id"] in cooldown:
                continue
            mode = self._store.newsletter_sender_mode(row["account"], row["from_address"])
            if not is_newsletter(row["eml"], row["account"], mode):
                self._store.save_newsletter_digest(row["message_id"], row["account"], {"status": "not_newsletter"})
                continue
            message = NewsletterMessage(
                row["message_id"],
                row["account"],
                row["from_address"],
                row["subject"],
                row["date_raw"],
                row["body_text"],
                article_links(row["body_html"]),
            )
            if not self._digest_message(settings, message):
                cooldown[row["message_id"]] = now + _SUMMARY_COOLDOWN_SECONDS
            return  # one digest per tick: each is a model call and several memory-server calls

    def _digest_message(self, settings: dict[str, object], message: NewsletterMessage) -> bool:
        """Digest one newsletter and cache it. False when the account's model gave nothing (no AI
        right now), so nothing is cached and it can be tried again."""
        account_row = self._store.get_account(message.account)
        digester = NewsletterDigester(
            settings, webserver.summarize_newsletter, webserver.summarize_message, self._memory_connect
        )
        digest = digester.digest(
            message,
            account_row.memory_server if account_row else None,
            account_row.summarizer_model if account_row else "",
        )
        if not digest.summary:
            return False
        self._store.save_newsletter_digest(
            message.message_id,
            message.account,
            {"status": "done", "summary": digest.summary, "note": digest.note, "nuggets": digest.nuggets},
        )
        saved = sum(1 for n in digest.nuggets if n.get("saved_at"))
        log.info("newsletter digest: %d nugget(s), %d saved, on %s", len(digest.nuggets), saved, message.account)
        return True

    def _nugget_undo(self, raw_id: str, origin: str | None) -> Response:
        """Delete one saved nugget from its account's memory server (Undo)."""
        nugget_id = self._as_int(raw_id)
        nugget = self._store.newsletter_nugget(nugget_id) if nugget_id is not None else None
        if nugget_id is None or nugget is None:
            return _json(404, {"error": "no such nugget"}, origin)
        if not nugget["saved_at"] or nugget["undone_at"]:
            return _json(200, {"undone": True}, origin)
        if not nugget["memory_ref"]:
            return _json(409, {"error": "the memory server gave no id for this nugget, so it can't be undone"}, origin)
        account_row = self._store.get_account(nugget["account"])
        digester = NewsletterDigester(
            self._store.get_settings(),
            webserver.summarize_newsletter,
            webserver.summarize_message,
            self._memory_connect,
        )
        error = digester.undo(
            nugget["account"], account_row.memory_server if account_row else None, nugget["memory_ref"]
        )
        if error:
            return _json(502, {"error": error}, origin)
        self._store.mark_nugget_undone(nugget_id)
        return _json(200, {"undone": True}, origin)

    def _nugget_action(self, rest: str, origin: str | None) -> Response:
        """POST /api/nuggets/<id>/save or /undo: Scott's Save and Unsave on one nugget."""
        nugget_id, _, action = rest.partition("/")
        if action == "save":
            return self._nugget_save(nugget_id, origin)
        if action == "undo":
            return self._nugget_undo(nugget_id, origin)
        return _json(404, {"error": "not found"}, origin)

    def _nugget_save(self, raw_id: str, origin: str | None) -> Response:
        """Save one nugget to its account's memory server (Scott's Save, or Save again after Unsave)."""
        nugget_id = self._as_int(raw_id)
        nugget = self._store.newsletter_nugget(nugget_id) if nugget_id is not None else None
        if nugget_id is None or nugget is None:
            return _json(404, {"error": "no such nugget"}, origin)
        if nugget["saved_at"] and not nugget["undone_at"]:
            return _json(200, {"saved_at": nugget["saved_at"], "memory_ref": nugget["memory_ref"]}, origin)
        # Memory gets the real article, not the newsletter's click-tracking redirect.
        article = self._resolve_url(nugget["url"]) if nugget["url"] else ""
        if article and article != nugget["url"]:
            nugget = {**nugget, "url": article, "memory_text": nugget["memory_text"].replace(nugget["url"], article)}
        account_row = self._store.get_account(nugget["account"])
        digester = NewsletterDigester(
            self._store.get_settings(),
            webserver.summarize_newsletter,
            webserver.summarize_message,
            self._memory_connect,
        )
        saved = digester.save(nugget["account"], account_row.memory_server if account_row else None, nugget)
        if not saved.get("saved_at"):
            return _json(502, {"error": saved.get("error") or "the memory server didn't save it"}, origin)
        self._store.mark_nugget_saved(nugget_id, saved)
        return _json(200, {k: saved[k] for k in ("saved_at", "memory_ref", "url")}, origin)

    def _newsletter_sender(self, origin: str | None, body: bytes) -> Response:
        """Scott's per-sender override: {account, sender, mode: 'on' | 'off' | 'auto'}."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        account, sender, mode = parsed.get("account"), parsed.get("sender"), parsed.get("mode")
        if not isinstance(account, str) or not isinstance(sender, str) or not sender.strip():
            return _json(400, {"error": "account and sender are required"}, origin)
        if mode not in ("on", "off", "auto"):
            return _json(400, {"error": "mode must be 'on', 'off' or 'auto'"}, origin)
        self._store.set_newsletter_sender_mode(account, sender, "" if mode == "auto" else str(mode))
        return _json(200, {"mode": mode}, origin)

    @staticmethod
    def _as_int(raw: str) -> int | None:
        try:
            return int(raw)
        except (TypeError, ValueError):
            return None

    def _messenger_recipients(self, query: dict[str, list[str]]) -> Response:
        """Known Messenger conversations for the compose To-picker (a2795 M03): each as {name, thread_id,
        group, self}. Picking one sends into that existing thread; a name with no match goes through
        Messenger's own New-message search in the extension. Built from Bento's own threads, so it never leaks
        a search to Messenger just to populate the list. The name is the conversation's OWN name (the Chats
        walk's L-summary row), never a message preview -- the store method owns that distinction (a DM thread's
        title IS its last message, and offering those would list message bodies as recipients).

        ``?source=linkedin`` returns the LinkedIn conversations instead, each {name, thread_id} (a2820);
        the default is Messenger, unchanged."""
        source = _str_param(query, "source", "messenger")
        source = source if source in ("messenger", "linkedin") else "messenger"
        return _json(200, {"recipients": self._store.messenger_recipients(source=source)})

    def _recipients(self, query: dict[str, list[str]]) -> Response:
        """Known conversations for a compose recipient picker, for any chat source (plan §3.4). The
        one generic endpoint the picker reads: ``?source=&account=&q=``. A source the registry does
        not know, or one without a picker, returns an empty list -- no source names here. A source that takes a typed
        phone number also gets ``numbers``, those that have a conversation already (see ``texted_numbers``)."""
        source = _str_param(query, "source", "")
        if source not in KNOWN_SOURCES:
            return _json(200, {"recipients": []})
        account = _str_param(query, "account", "")
        q = _str_param(query, "q", "")
        offered: dict[str, object] = {"recipients": self._store.recipients(source=source, account=account, q=q)}
        if SOURCES[source].picker_new_from_number:
            offered["numbers"] = self._store.texted_numbers(source)
        return _json(200, offered)

    def _draft_prefill(self, kind: str, thread_id: str) -> dict[str, str]:
        """Build To/Cc/Subject/account and the Gmail thread id for a reply/forward off a thread.
        Empty dict for a blank compose or an unknown thread."""
        detail = self._store.get_thread(thread_id)
        if detail is None:
            # Someone picked from Slack's people search has no conversation yet, so the send names the person. Never
            # blank: an extension too old to open the DM would take that as "whatever Slack has open" (a2941).
            person = new_person_id(thread_id, "slack")
            return {"slack_channel": f"new:{person}"} if person else {}
        messages = detail.messages or []
        last = messages[-1] if messages else None
        base_subject = detail.subject or (last.subject if last else "")
        account = detail.account
        gmail_tid = ""
        prefix = "gmail:"
        if thread_id.startswith(prefix) and not thread_id.startswith(prefix + "derived:"):
            gmail_tid = thread_id[len(prefix) :]
        # The Slack conversation this reply belongs to, so the extension can refuse to post into the
        # wrong place. A Slack thread_id is "slack:<source_thread_id>": a channel-thread reply carries
        # the root ts (e.g. "1735241234.001200"), a DM/group-DM reply carries the channel id (C/D/G…).
        # The extension guard matches the open thread-pane root (ts) or the open conversation (id). A
        # derived/placeholder id ("slack:derived:…") is not a real conversation, so it stays empty.
        slack_channel = ""
        slack_conv_id = ""
        slack_prefix = "slack:"
        if (
            detail.source == "slack"
            and thread_id.startswith(slack_prefix)
            and not thread_id.startswith(slack_prefix + "derived:")
        ):
            slack_channel = thread_id[len(slack_prefix) :]
            # The conversation id Bento navigates the Slack tab to. A DM / group DM's slack_channel
            # already IS the conversation id (C/D/G…); a channel thread's is the root ts (holds a "."),
            # so recover the channel id from a message permalink (…/archives/<CHANNEL>/p<ts>).
            if "." in slack_channel:
                perma = next((m.permalink for m in messages if m.permalink), "")
                slack_conv_id = slack_conv_from_permalink(perma)
            else:
                slack_conv_id = slack_channel
        fields: dict[str, str] = {
            "account": account,
            "gmail_thread_id": gmail_tid,
            "slack_channel": slack_channel,
            "slack_conv_id": slack_conv_id,
            "source": detail.source,
        }
        if kind in ("reply", "reply_all"):
            fields["to"] = last.from_address if last else ""
            fields["subject"] = base_subject if base_subject.lower().startswith("re:") else f"Re: {base_subject}"
            if kind == "reply_all" and last is not None:
                # Everyone on the last message's To, minus our own account.
                others = [a.strip() for a in (last.to or "").split(",") if a.strip()]
                fields["cc"] = ", ".join(a for a in others if account.lower() not in a.lower())
            if detail.source == "gmail" and messages:
                fields |= _reply_recipients(messages, account, everyone=kind == "reply_all")
        elif kind == "forward":
            fields["subject"] = base_subject if base_subject.lower().startswith("fwd:") else f"Fwd: {base_subject}"
        return fields

    def _chat_forward(self, origin: str | None, source_thread_id: str, message_id: str, forward_to: str) -> Response:
        """A forward on a chat source: a compose into the conversation the user picked (``forward_to``),
        carrying the source message's text under a "Forwarded from <label>" line. One send path, no
        native forward dialog -- so LinkedIn forwards like the rest, as a new message into the picked
        conversation. The label is the source conversation's name, never its title, which can quote another
        message (a2940); the body is ``message_id``'s, or the latest message's. With no ``forward_to`` it is a
        new message on that account, and the editor's To picks."""
        src = self._store.get_thread(source_thread_id)
        found = [m for m in src.messages if message_id in ("", m.message_id)] if src is not None else []
        if src is None or not found or found[-1].body_text.strip() in ("", NO_BODY):
            return _json(400, {"error": "nothing to forward"}, origin)
        source = src.source
        body = f"Forwarded from {src.chat_name or 'a conversation'}\n\n{found[-1].body_text}"
        if not forward_to:
            draft = self._store.create_draft(account=src.account, source=source, kind="compose", body=body)
            return _json(200, draft, origin)
        # The forward target is a picked conversation, exactly like a requires_picker compose: a well-formed
        # but stale or forged forward_to names nothing Bento holds, so refuse at create rather than store a
        # draft that composes into the void (the send path's picker guard only covers kind="compose"; a
        # forward draft would otherwise slip past it -- gatehouse #137).
        if self._store.get_thread(forward_to) is None:
            return _json(400, {"error": "pick a conversation Bento already knows"}, origin)
        pre = self._draft_prefill("compose", forward_to)
        account = pre.get("account") or (self._store.enabled_account_addresses()[:1] or [""])[0]
        draft = self._store.create_draft(
            account=account,
            source=source,
            kind="forward",
            thread_id=forward_to,
            slack_channel=pre.get("slack_channel", ""),
            slack_conv_id=pre.get("slack_conv_id", ""),
            body=body,
        )
        return _json(200, draft, origin)

    def _draft_create(self, origin: str | None, body: bytes) -> Response:
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_kind = parsed.get("kind")
        kind = raw_kind if isinstance(raw_kind, str) else "compose"
        raw_thread_id = parsed.get("thread_id")
        thread_id = raw_thread_id if isinstance(raw_thread_id, str) else ""
        pre = self._draft_prefill(kind, thread_id) if thread_id else {}

        def pick(key: str, fallback: str = "") -> str:
            val = parsed.get(key)
            if isinstance(val, str) and val:
                return val
            return pre.get(key, fallback)

        # The thread id is "<source>:<rest>"; fall back to its prefix when prefill found no thread (a chat
        # thread still only carrying its list-summary row returns no detail), so a reply to a Messenger/Slack
        # thread is never stored as gmail and then routed out the wrong send path (a2795 C01).
        head = thread_id.split(":", 1)[0]
        derived = head if head in KNOWN_SOURCES else ""
        account = pick("account") or (self._store.enabled_account_addresses()[:1] or [""])[0]
        # A reply/forward takes its source from the thread (pre). A compose has no thread, so derive the
        # source from the account's own kind -- a Messages/Messenger compose is stored with its own
        # source (and so routed and guarded as read-only), never defaulted to 'gmail' (a2807).
        acct = self._store.get_account(account)
        source = pick("source", "") or derived or (acct.kind if acct is not None else "gmail")
        # A forward on a chat source is a new message into the conversation the user picked (forward_to), or picks
        # next in the editor, prefilled with the source message's text. Bento composes it down the one send path; no
        # driver calls the platform's own forward. Gmail keeps its native in-thread forward (handled below).
        if kind == "forward" and source != "gmail":
            return self._chat_forward(origin, thread_id, pick("message_id"), pick("forward_to"))
        # A compose whose source picks its recipient from known conversations (requires_picker) must
        # name the resolved conversation; without one it could never be a valid send, so refuse it when
        # the source was chosen explicitly. An account-kind compose still opens as a scratch draft so the
        # editor/picker can run (a2807); the send path is what finally refuses an unresolved picker send
        # (per-source send_refusal), which no draft can bypass. Descriptor-driven -- no names (spec §4.3).
        explicit = parsed.get("source")
        chosen = SOURCES.get(explicit) if isinstance(explicit, str) else None
        if kind == "compose" and not thread_id and chosen is not None and chosen.requires_picker:
            return _json(400, {"error": "pick a conversation Bento already knows", "requires_picker": True}, origin)
        # Reply on one Slack message goes in that message's thread. A channel thread's draft names its thread already;
        # one in a DM or group DM would go to the conversation itself, so it is refused rather than sent there (a2910).
        slack_channel, reply_to = pick("slack_channel"), pick("reply_to_message_id")
        message_id = pick("message_id")
        if source == "slack" and kind == "reply" and message_id:
            in_thread = "." in slack_channel
            slack_channel = self._store.slack_reply_root(thread_id, message_id) or (slack_channel if in_thread else "")
            if not slack_channel:
                return _json(400, {"error": "Bento can't tell which Slack thread that message is in"}, origin)
            reply_to = message_id.removeprefix("slack:")
        draft = self._store.create_draft(
            account=account,
            source=source,
            kind=kind,
            thread_id=thread_id,
            gmail_thread_id=pre.get("gmail_thread_id", ""),
            slack_channel=slack_channel,
            slack_conv_id=pre.get("slack_conv_id", ""),
            to_addr=pick("to"),
            cc_addr=pick("cc"),
            subject=pick("subject"),
            body=pick("body"),
            reply_to_message_id=reply_to,
        )
        # Reply all on a message Bento has only the summary of: the editor says the list may be short.
        return _json(200, {**self._with_original(draft), "recipients_unread": "recipients_unread" in pre}, origin)

    def _draft_get(self, raw_id: str) -> Response:
        draft_id = self._as_int(raw_id)
        draft = self._store.get_draft(draft_id) if draft_id is not None else None
        return _json(200, self._with_original(draft)) if draft else _json(404, {"error": "no such draft"})

    def _with_original(self, draft: dict[str, object]) -> dict[str, object]:
        """The draft with what the editor shows of the message it is about: ``forwarded`` for a mail forward, and
        ``replying_to`` for a Slack reply."""
        return self._with_replying_to(self._with_forwarded(draft))

    def _with_replying_to(self, draft: dict[str, object]) -> dict[str, object]:
        """The draft, and for a Slack reply where it goes as ``replying_to``: the conversation and, when it answers
        one message, who wrote that and its words (a2910)."""
        if draft["kind"] != "reply" or draft["source"] != "slack":
            return draft
        detail = self._store.get_thread(str(draft["thread_id"]))
        if detail is None:
            return draft
        answered = f"slack:{draft['reply_to_message_id']}"
        found = next((m for m in detail.messages if m.message_id == answered), None)
        mine = found is not None and found.from_address == "self"
        return {
            **draft,
            "replying_to": {
                "conversation": detail.chat_name,
                "from": "" if found is None else "yourself" if mine else found.from_name,
                "text": "" if found is None else found.body_text.strip() or found.subject,
            },
        }

    def _with_forwarded(self, draft: dict[str, object]) -> dict[str, object]:
        """The draft, and for a mail forward the message it carries as ``forwarded``, for the editor to show (a2914).
        Gmail's own Forward adds the conversation's latest message under what Scott wrote, so it is only shown and is
        never part of the draft's body, which would send it twice."""
        if draft["kind"] != "forward" or draft["source"] != "gmail":
            return draft
        detail = self._store.get_thread(str(draft["thread_id"]))
        if detail is None or not detail.messages:
            return draft
        last = detail.messages[-1]
        body = last.body_text.strip()
        if body in ("", NO_BODY):
            body = html_to_text(last.body_html).strip() if last.body_html else ""
        return {
            **draft,
            "forwarded": {
                "from": f"{last.from_name} <{last.from_address}>" if last.from_name else last.from_address,
                "date": last.date,
                "subject": last.subject,
                "to": last.to,
                "attachments": last.attachments,
                "body": body,
            },
        }

    def _draft_update(self, raw_id: str, origin: str | None, body: bytes) -> Response:
        draft_id = self._as_int(raw_id)
        if draft_id is None:
            return _json(404, {"error": "no such draft"}, origin)
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        fields = {
            "account": parsed.get("account"),
            "to_addr": parsed.get("to"),
            "cc_addr": parsed.get("cc"),
            "subject": parsed.get("subject"),
            "body": parsed.get("body"),
            "slack_channel": parsed.get("slack_channel"),
            # The bubble a Messenger reply targets, so the extension drives Messenger's own Reply on it (M04).
            "reply_to_message_id": parsed.get("reply_to_message_id"),
        }
        fields = {k: v for k, v in fields.items() if isinstance(v, str)}
        # Compose can switch source when Scott changes the From account (e.g. to Messenger): coerce it to a
        # known source so the editor's mode and the send path follow the chosen account (a2795 M03).
        raw_source = parsed.get("source")
        if isinstance(raw_source, str):
            fields["source"] = (
                raw_source if raw_source in ("gmail", "slack", "messages", "messenger", "linkedin") else "gmail"
            )
        # thread_id resolution: a Messenger compose that matched an existing conversation sends into it (M03).
        raw_thread = parsed.get("thread_id")
        if isinstance(raw_thread, str):
            fields["thread_id"] = raw_thread
            # Where in Slack that is, which its send goes by; "" for any other source or an unknown one (a2922).
            pre = self._draft_prefill("compose", raw_thread)
            fields |= {key: pre.get(key, "") for key in ("slack_channel", "slack_conv_id")}
        draft = self._store.update_draft(draft_id, **fields)
        if draft is not None and "refused" in draft:
            return _json(409, {"error": draft["refused"]}, origin)
        return _json(200, draft, origin) if draft else _json(404, {"error": "no such draft"}, origin)

    def _draft_delete(self, raw_id: str, origin: str | None) -> Response:
        draft_id = self._as_int(raw_id)
        ok = self._store.delete_draft(draft_id) if draft_id is not None else False
        if ok:
            self._sync.poke()  # a copy of it in Gmail goes too
        elif draft_id is not None and self._store.get_draft(draft_id) is not None:
            return _json(409, {"error": "it is being sent"}, origin)
        return _json(200, {"deleted": ok}, origin) if ok else _json(404, {"error": "no such draft"}, origin)

    def _draft_close(self, raw_id: str, origin: str | None) -> Response:
        """Scott closed the editor on this draft: queue a Gmail reply's text for Gmail's Drafts too."""
        draft_id = self._as_int(raw_id)
        queued = self._store.copy_draft_to_gmail(draft_id) if draft_id is not None else False
        if queued:
            self._sync.poke()
        return _json(200, {"queued": queued}, origin)

    def _draft_ai(self, raw_id: str, origin: str | None) -> Response:
        """Fill the draft body from its thread, via the model. Writes ONLY into the draft; it can
        never send. Degrades to the unchanged draft + ``unavailable`` when the model's down."""
        draft_id = self._as_int(raw_id)
        if draft_id is None:
            return _json(404, {"error": "no such draft"}, origin)
        draft = self._store.get_draft(draft_id)
        if draft is None:
            return _json(404, {"error": "no such draft"}, origin)
        subject = draft["subject"]
        thread_body = ""
        if draft["thread_id"]:
            detail = self._store.get_thread(draft["thread_id"])
            if detail is not None:
                subject = subject or detail.subject
                thread_body = "\n\n".join(m.body_text or "" for m in detail.messages).strip()
        account_row = self._store.get_account(draft["account"])
        model = account_row.drafter_model if account_row else ""
        text = draft_reply(self._store.get_settings(), draft["account"], draft["kind"], subject, thread_body, model)
        if not text:
            return _json(200, {**draft, "unavailable": True}, origin)
        updated = self._store.update_draft(draft_id, body=text)
        if updated is not None and "refused" in updated:
            return _json(409, {"error": updated["refused"]}, origin)
        return _json(200, updated or draft, origin)

    def _draft_arm(self, raw_id: str, origin: str | None, body: bytes) -> Response:
        """Issue the one-time send token for Scott's Send click. The only producer of a token the
        send path will accept. A draft that may already have gone out needs ``confirm_resend``."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        draft_id = self._as_int(raw_id)
        confirmed = parsed.get("confirm_resend") is True
        token = self._store.arm_draft(draft_id, confirmed) if draft_id is not None else None
        if token is None:
            draft = self._store.get_draft(draft_id) if draft_id is not None else None
            if draft is not None and draft["maybe_sent"] and not confirmed:
                return _json(409, {"error": "it may already have been sent", "maybe_sent": True}, origin)
            return _json(409, {"error": "draft not armable (missing or already sent)"}, origin)
        return _json(200, {"token": token}, origin)

    def _draft_send(self, raw_id: str, origin: str | None, body: bytes) -> Response:
        """THE single send entry point. Requires the armed token; queues the draft for the
        extension and nudges it. No other route can set a draft to 'queued'."""
        draft_id = self._as_int(raw_id)
        if draft_id is None:
            return _json(404, {"error": "no such draft"}, origin)
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_token = parsed.get("token")
        token = raw_token if isinstance(raw_token, str) else ""
        result = self._store.send_draft(draft_id, token, verify_new_people=self.new_people_verified)
        if result is None:
            return _json(404, {"error": "no such draft"}, origin)
        if "refused" in result:
            return _json(403, {"error": result["refused"]}, origin)
        self._sync.poke()  # wake the extension to drain the send
        log.info("draft %d queued for send to %s", draft_id, result.get("account"))
        return _json(200, result, origin)

    # The per-account folder list, Gmail-style, top to bottom. Inbox and All Mail are backed
    # directly; the system folders (Starred/Sent/Drafts/Spam/Trash) are backed by their reserved
    # label once the sweep has visited them, and read 0 (greyed) until then.
    _ACCOUNT_FOLDERS = (
        ("Inbox", "inbox"),
        ("Starred", "starred"),
        ("Snoozed", "snoozed"),
        ("Sent", "sent"),
        ("Drafts", "drafts"),
        ("All Mail", "allmail"),
        ("Spam", "spam"),
        ("Trash", "trash"),
    )

    # Slack has no Sent/Drafts/Spam/Trash; archive is Bento-local. The nav shows just Inbox, Starred
    # and Archived (the same membership query as Gmail's "All Mail", relabelled so Scott can find
    # where an archived Slack conversation went).
    _SLACK_FOLDERS = (
        ("Inbox", "inbox"),
        ("Starred", "starred"),
        ("Snoozed", "snoozed"),
        ("Archived", "allmail"),
    )

    def _folder_count(self, folder_id: str, address: str, since: str | None, kind: str = "gmail") -> int:
        """The count badge for one per-account folder, Gmail's nav rule: UNREAD conversations, hidden
        at zero (a2882). Gmail Inbox is Primary's unread; a chat Inbox (no per-channel read state for
        Slack, but DMs/Messages/Messenger/LinkedIn do carry unread) is its inbox threads with an
        unread message. Gmail's All Mail, Sent and Trash carry no badge at all; a chat account's
        Archived (the same membership query, relabelled) shows its unread like any folder. Snoozed and
        every system/label folder show unread too -- except Drafts, which keeps its total, as Gmail
        does. Counts honour the ACCOUNT's own lookback window."""
        since = self._window_since_for(address)
        chat = kind in ("slack", "messages", "messenger", "linkedin")
        # Gmail's All Mail, Sent and Trash carry no badge at all (a chat account's Archived -- folder_id
        # 'allmail' too -- does show unread, so it is NOT included here).
        if folder_id in ("sent", "trash") or (folder_id == "allmail" and not chat):
            return 0
        if folder_id == "inbox" and not chat:
            return self._store.count_primary_unread(address, "gmail", since=since)
        if folder_id == "snoozed":
            return self._store.count_snoozed_threads(address, unread_only=True)
        # A system/user folder counts its reserved label; Inbox and Archived ('allmail') count membership,
        # not a label. An unknown or not-yet-backed label is 0.
        label_id: int | None = None
        if folder_id not in ("inbox", "allmail"):
            label_path = FOLDER_LABEL_PATHS.get(folder_id)
            label_id = self._store.label_id_by_path(label_path) if label_path else None
            if label_id is None:
                return 0
        # Drafts keeps its total; every other badge counts unread conversations only.
        return self._store.count_threads(
            CountScope(
                inbox_only=folder_id == "inbox",
                since=since,
                accounts=[address],
                label_id=label_id,
                unread_only=folder_id != "drafts",
            )
        )

    def _api_folders(self) -> Response:
        """The nav, Gmail "All inboxes" style: the All-inboxes view (the union of every enabled
        account's inbox) on top, then one section per enabled account with its Gmail-style
        folders and its own label tree. Counts honour the sync window."""
        since = self._window_since()
        enabled = self._store.enabled_account_addresses()
        settings = self._store.get_settings()
        # Unified Starred badge for All inboxes: the SAME predicate the list uses (the reserved Starred
        # label across every enabled account, honouring the window), so the count can never disagree
        # with the rows the view shows (a2864). 0 until the sweep has backed the Starred label.
        starred_label_id = self._store.label_id_by_path(FOLDER_LABEL_PATHS["starred"])
        starred_count = (
            self._store.count_threads(
                CountScope(since=since, accounts=enabled, label_id=starred_label_id, unread_only=True)
            )
            if starred_label_id is not None
            else 0
        )
        accounts_out: list[dict[str, object]] = []
        for account in self._store.list_accounts():
            if not account.enabled:
                continue
            addr = account.address
            folder_defs = (
                self._SLACK_FOLDERS
                if account.kind in ("slack", "messages", "messenger", "linkedin")
                else self._ACCOUNT_FOLDERS
            )
            folders = [
                {
                    "id": fid,
                    "label": flabel,
                    "count": self._folder_count(fid, addr, since, account.kind),
                }
                for (flabel, fid) in folder_defs
            ]
            accounts_out.append(
                {
                    **_account_json(account, settings),
                    "folders": folders,
                    # Every label used by at least one of this account's conversations, Gmail or
                    # Slack (a Slack conversation can carry a customer label just like mail).
                    "labels": [_label_json(label) for label in self._store.labels_for_account(addr)],
                }
            )
        return _json(
            200,
            {
                "all_inboxes": {
                    "id": "allinboxes",
                    "label": "All inboxes",
                    "count": self._store.count_threads(
                        CountScope(inbox_only=True, since=since, accounts=enabled, unread_only=True)
                    ),
                    # Unified Starred count (the reserved Starred label across every enabled account).
                    "starred": starred_count,
                    # Unified LABELS section: every label in use by any account, merged by path.
                    # Opening one lists that label's conversations across all accounts together.
                    "labels": [_label_json(label) for label in self._store.labels_in_use()],
                },
                "accounts": accounts_out,
            },
        )

    def _api_labels(self) -> Response:
        return _json(200, {"labels": [_label_json(label) for label in self._store.list_labels()]})

    def _label_conversations(self, path: str, origin: str | None = None) -> Response:
        """GET /api/labels/<path>/conversations — the cross-source label history: every Gmail and Slack
        conversation carrying this exact label path, across accounts, newest first, each with source,
        account, participants and a snippet. Backs the merged view a unified label opens."""
        label_path = unquote(path[len("/api/labels/") : -len("/conversations")])
        rows = self._store.threads_for_label_path(label_path)
        conversations = self._thread_rows_json(rows)
        for row, conv in zip(rows, conversations, strict=True):
            # Normalise the date to ISO 8601 for both sources: row.date is a Gmail display string or a
            # Slack epoch string, but row.timestamp is COALESCE(ts_utc, received_at) -- ISO for both.
            conv["date"] = row.timestamp or conv.get("date", "")
        return _json(
            200,
            {"label": label_path, "conversations": conversations, "count": len(conversations)},
            origin,
        )

    def _snooze(self, origin: str | None, body: bytes) -> Response:
        """Snooze threads until ``until`` (ISO timestamp), or cancel their snooze when ``until`` is
        empty. The thread leaves every inbox view until it is due; a Gmail thread's snooze or
        unsnooze is queued for the extension to mirror in Gmail."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_ids = parsed.get("thread_ids")
        until = parsed.get("until") or ""
        if not isinstance(raw_ids, list) or not isinstance(until, str):
            return _json(400, {"error": "thread_ids and until are required"}, origin)
        thread_ids = [t for t in raw_ids if isinstance(t, str)]
        done = 0
        for tid in thread_ids:
            if not (self._store.snooze_thread(tid, until) if until else self._store.unsnooze_thread(tid)):
                continue
            done += 1
            # Every snooze uses the platform's own archive, and waking it its unarchive (Scott). A Gmail
            # thread snoozes natively (queued to the extension by snooze_thread), so it is left alone here.
            if self._store._gmail_thread_id(tid) is None:
                self._store.perform_action("archive" if until else "unarchive", tid, actor="snooze")
        log.info("snooze until=%r applied to %d thread(s)", until, done)
        if done:
            self._sync.poke()  # wake the parked extension long-poll to mirror it in Gmail promptly
        return _json(200, {"applied": done}, origin)

    def _label_create(self, origin: str | None, body: bytes) -> Response:
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        name = parsed.get("name")
        if not isinstance(name, str) or not name.strip():
            return _json(400, {"error": "name is required"}, origin)
        raw_parent = parsed.get("parent_id")
        if raw_parent is not None and (isinstance(raw_parent, bool) or not isinstance(raw_parent, int)):
            return _json(400, {"error": "parent_id must be an integer"}, origin)
        raw_color = parsed.get("color", "")
        color = raw_color if isinstance(raw_color, str) else ""
        try:
            label = self._store.create_label(name, raw_parent, color)
        except ValueError:
            return _json(409, {"error": "label already exists"}, origin)
        return _json(200, _label_json(label), origin)

    def _label_update(self, raw_id: str, origin: str | None, body: bytes) -> Response:
        try:
            label_id = int(raw_id)
        except ValueError:
            return _json(404, {"error": "no such label"}, origin)
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        fields, error = _label_update_fields(parsed)
        if error is not None:
            return _json(400, {"error": error}, origin)
        try:
            label = self._store.update_label(label_id, **fields)
        except ValueError as exc:
            return _json(400, {"error": str(exc)}, origin)
        if label is None:
            return _json(404, {"error": "no such label"}, origin)
        return _json(200, _label_json(label), origin)

    def _label_delete(self, raw_id: str, origin: str | None) -> Response:
        try:
            label_id = int(raw_id)
        except ValueError:
            return _json(404, {"error": "no such label"}, origin)
        if not self._store.delete_label(label_id):
            return _json(404, {"error": "no such label"}, origin)
        return _json(200, {"deleted": label_id}, origin)

    def _message_labels(self, path: str, origin: str | None, body: bytes) -> Response:
        message_id = unquote(path[len("/api/messages/") : -len("/labels")])
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        ids = self._store.set_message_labels(message_id, _int_list(parsed.get("add")), _int_list(parsed.get("remove")))
        if ids is None:
            return _json(404, {"error": "no such message"}, origin)
        # Filing under a customer label may have queued a Gmail delabel (item 6); wake the extension
        # to drain it. Cheap no-op when nothing was queued.
        self._sync.poke()
        return _json(200, {"label_ids": ids}, origin)

    def _thread_labels(self, path: str, origin: str | None, body: bytes) -> Response:
        """POST /api/threads/<id>/labels {add, remove, restore?}: apply a label change to the WHOLE thread in one
        request. The picker sends this once per thread instead of one POST per message, so a long chat
        tags as fast as a short one. Returns ``message_labels`` ({message_id: [ids]}) for the detail
        chips and ``label_ids`` (the thread's label union) for the list row, so the client reflects the
        change from the row's own labels without re-fetching the thread's message bodies. ``restore`` marks an
        Undo: a customer label put back leaves the triage labels alone."""
        thread_id = unquote(path[len("/api/threads/") : -len("/labels")])
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        per_message = self._store.set_thread_labels(
            thread_id,
            _int_list(parsed.get("add")),
            _int_list(parsed.get("remove")),
            restore=parsed.get("restore") is True,
        )
        if per_message is None:
            return _json(404, {"error": "no such thread"}, origin)
        # The thread's label union, path-ordered like the row chips (one query, not a client re-union).
        union = [label.id for label in self._store.labels_for_thread(thread_id)]
        # Filing under a customer label may have queued a Gmail delabel (item 6); wake the extension
        # to drain it. Cheap no-op when nothing was queued.
        self._sync.poke()
        return _json(200, {"message_labels": per_message, "label_ids": union}, origin)

    def _thread_labels_batch(self, origin: str | None, body: bytes) -> Response:
        """POST /api/threads/labels {threads: [{thread_id, add?, remove?}], restore?}: apply a label
        change to SEVERAL whole threads in ONE request, the server applying them in one transaction. The
        Move-to Undo uses this to put back every moved conversation's labels at once, so a reload firing
        right after the Undo cannot sever some of the restores partway -- the old path sent one keepalive
        POST per thread, and under load only the first few reached the server before unload. Returns
        ``results``: one entry per requested thread, in order, each carrying ``message_labels`` and
        ``label_ids`` as the single-thread route does, or ``error`` for an unknown thread, so a partial
        failure is reported rather than fatal."""
        parsed = _json_object_body(body, origin)
        if isinstance(parsed, Response):
            return parsed
        raw_threads = parsed.get("threads")
        if not isinstance(raw_threads, list):
            return _json(400, {"error": "threads must be a list"}, origin)
        items: list[tuple[str, list[int], list[int]]] = []
        for entry in raw_threads:
            if not isinstance(entry, dict) or not isinstance(entry.get("thread_id"), str):
                return _json(400, {"error": "each thread needs a thread_id"}, origin)
            items.append((entry["thread_id"], _int_list(entry.get("add")), _int_list(entry.get("remove"))))
        applied = self._store.set_thread_labels_batch(items, restore=parsed.get("restore") is True)
        # One union query for every thread that changed, not one per thread (the single route's per-request
        # labels_for_thread would be an N+1 across the batch); path order matches the single route's.
        unions = self._store.labels_for_threads([tid for tid, per_message in applied if per_message is not None])
        results: list[dict[str, object]] = []
        for thread_id, per_message in applied:
            if per_message is None:
                results.append({"thread_id": thread_id, "error": "no such thread"})
                continue
            # Same per-thread shape as the single route: the detail chips read message_labels, the list
            # row reads the thread's label union.
            results.append(
                {
                    "thread_id": thread_id,
                    "message_labels": per_message,
                    "label_ids": [label.id for label in unions.get(thread_id, [])],
                }
            )
        # Filing under a customer label may have queued Gmail delabels (item 6); one poke drains them all.
        self._sync.poke()
        return _json(200, {"results": results}, origin)
