# SPDX-License-Identifier: AGPL-3.0-or-later
"""In-memory doubles for the Phase-1 pre-drafter tests. No live services (C7)."""

from __future__ import annotations

import json
from datetime import datetime

from bento.agent import DraftResult
from bento.mail import DraftSpec, FetchedMessage, Hit, MailError, Thread

OWNER = "owner@example.com"

# A fixed, timezone-aware default timestamp (built without bare integer literals).
DEFAULT_WHEN = datetime.fromisoformat("2026-12-19T12:00:00+00:00")

# Captured gateway tool output shapes, shared by the client and mail-backend tests.
BATCH_RESPONSES = {
    "search": (
        "Found 2 messages matching 'in:inbox':\n\n"
        "\U0001f4e7 MESSAGES:\n"
        "  1. Message ID: 1a28e7d4510e4752\n"
        "     Thread ID: tHENRY\n"
        "  2. Message ID: 1a28a190a9816f5c\n"
        "     Thread ID: tKANE\n"
    ),
    "batch": (
        "Retrieved 2 messages:\n\n"
        "Message ID: 1a28e7d4510e4752\n"
        "Subject: Re: Great Meeting You!\n"
        "From: Henry Trowbridge <henry.trowbridge2@gmail.com>\n"
        "Date: Sat, 19 Dec 2026 08:28:12 -0500\n"
        "Message-ID: <CAHG7gd_uJgh@mail.gmail.com>\n"
        "To: Scott McCarty <scott.mccarty@gmail.com>\n\n"
        "--- BODY ---\n"
        "Scott, of course!\n\n"
        "---\n\n"
        "Message ID: 1a28a190a9816f5c\n"
        "Subject: Newsletter\n"
        "From: kane@appalachianadv.com\n"
        "Date: Fri, 18 Dec 2026 17:00:26 +0000\n"
        "Message-ID: <p9ud@kit-mail3.com>\n"
        "To: <scott.mccarty@gmail.com>\n"
        "List-Unsubscribe: <mailto:unsub@convertkit-mail.com>\n"
        "Precedence: bulk\n\n"
        "--- BODY ---\n"
        "Welcome!\n"
    ),
}


def fetched(
    id: str,
    *,
    thread: str | None = None,
    sender: str = "someone@example.com",
    sender_name: str = "",
    to: tuple[str, ...] = (OWNER,),
    cc: tuple[str, ...] = (),
    subject: str = "A question",
    rfc_message_id: str = "",
    list_id: str | None = None,
    precedence: str | None = None,
    list_unsub: bool = False,
    body: str = "hello",
    when: datetime | None = None,
) -> FetchedMessage:
    return FetchedMessage(
        id=id,
        thread_id=thread or id,
        subject=subject,
        sender=sender,
        sender_name=sender_name,
        to=to,
        cc=cc,
        date=when or DEFAULT_WHEN,
        rfc_message_id=rfc_message_id,
        list_id=list_id,
        precedence=precedence,
        has_list_unsubscribe=list_unsub,
        body=body,
    )


def thread_of(*messages: FetchedMessage) -> Thread:
    return Thread(thread_id=messages[0].thread_id, messages=list(messages))


class FakeDrafter:
    """A drafter that returns a fixed reply, or raises on a chosen thread id."""

    def __init__(self, reply: str = "Here is my reply.", raise_on: str | None = None) -> None:
        self._reply = reply
        self._raise_on = raise_on
        self.calls: list[str] = []
        self.voices: list[str] = []
        self.owners: list[str] = []

    def draft(self, thread: Thread, voice: str, owner: str) -> DraftResult:
        self.calls.append(thread.thread_id)
        self.voices.append(voice)
        self.owners.append(owner)
        if self._raise_on is not None and thread.thread_id == self._raise_on:
            raise RuntimeError("model blew up")
        return DraftResult(summary="they want an answer", reply=self._reply)


class FakeMail:
    """Records every mutation so a dry run can be proven to touch nothing."""

    def __init__(
        self,
        threads: list[Thread],
        *,
        drafted_label_id: str = "Label_D",
        fail_on: str = "",
    ) -> None:
        self._threads = threads
        self._drafted_label_id = drafted_label_id
        self._fail_on = fail_on  # "create" or "tag": which mailbox write raises
        self.search_queries: list[str] = []
        self.search_limits: list[int] = []
        self.fetched_hits: list[list[Hit]] = []
        self.ensure_label_calls: list[str] = []
        self.create_draft_calls: list[DraftSpec] = []
        self.tag_calls: list[tuple[str, str]] = []

    def ensure_label(self, name: str) -> str:
        self.ensure_label_calls.append(name)
        return self._drafted_label_id

    def search(self, query: str, limit: int) -> list[Hit]:
        self.search_queries.append(query)
        self.search_limits.append(limit)
        return [Hit(message_id=t.latest.id, thread_id=t.thread_id) for t in self._threads]

    def fetch_threads(self, hits: list[Hit]) -> list[Thread]:
        self.fetched_hits.append(list(hits))
        return list(self._threads)

    def create_draft(self, spec: DraftSpec) -> str:
        self.create_draft_calls.append(spec)
        if self._fail_on == "create":
            raise MailError("gateway refused the draft")
        return "Draft created: r_fake"

    def tag(self, message_id: str, label_id: str) -> None:
        self.tag_calls.append((message_id, label_id))
        if self._fail_on == "tag":
            raise MailError("gateway refused the label")


class FakeClient:
    """A fake McpClient: canned tool text, a mutable label set, recorded calls."""

    def __init__(
        self,
        responses: dict[str, str] | None = None,
        labels: dict[str, str] | None = None,
    ) -> None:
        self.responses = responses or {}
        self.labels = dict(labels or {})
        self.calls: list[tuple[str, dict]] = []

    def call_tool(self, name: str, arguments: dict) -> str:
        self.calls.append((name, arguments))
        if name == "list_gmail_labels":
            return json.dumps(
                {
                    "count": len(self.labels),
                    "labels": [{"id": v, "name": k} for k, v in self.labels.items()],
                }
            )
        if name == "manage_gmail_label":
            self.labels[arguments["name"]] = f"Label_{len(self.labels) + 1}"
            return "label created"
        return self.responses.get(name, "")
