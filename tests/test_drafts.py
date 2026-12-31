# SPDX-License-Identifier: AGPL-3.0-or-later
"""Draft lifecycle integrity (a2795).

A code-reading report (Dolza 1 Max) suspected that after a FAILED Messenger send the next reply would
resume and OVERWRITE the failed send's draft -- losing the failed words and making its Retry send the new
ones. These tests pin the actual behaviour: every chat send gets its OWN draft (only a Gmail reply resumes
an unsent draft, a2821), and a failed send keeps its body, so the suspected data-integrity
bug cannot occur.
"""

from __future__ import annotations

import pytest

from bento.store import Store


@pytest.fixture
def store() -> Store:
    s = Store(":memory:")
    yield s
    s.close()


def test_each_chat_reply_to_a_thread_gets_its_own_draft(store: Store) -> None:
    tid = "messenger:123"
    d1 = store.create_draft(account="", source="messenger", kind="reply", thread_id=tid, body="first")
    d2 = store.create_draft(account="", source="messenger", kind="reply", thread_id=tid, body="second")
    assert d1["id"] != d2["id"]  # a second reply never resumes the first's draft
    assert store.get_draft(d1["id"])["body"] == "first"
    assert store.get_draft(d2["id"])["body"] == "second"


def test_a_failed_send_keeps_its_own_words_and_a_new_reply_does_not_overwrite_them(store: Store) -> None:
    tid = "messenger:123"
    # First reply: typed, armed, sent -> queued, then the extension reports failure.
    d1 = store.create_draft(account="", source="messenger", kind="reply", thread_id=tid, body="first")
    token = store.arm_draft(d1["id"])
    assert token
    assert store.send_draft(d1["id"], token).get("state") == "queued"
    store.pending_sends("")
    store.complete_send(d1["id"], ok=False, error="offline")
    failed = store.get_draft(d1["id"])
    assert failed["state"] == "draft" and failed["body"] == "first" and failed["result"]  # text preserved

    # A new reply to the SAME thread while the first is failed-but-unsent: a fresh draft, the failed one untouched.
    d2 = store.create_draft(account="", source="messenger", kind="reply", thread_id=tid, body="second")
    assert d2["id"] != d1["id"]
    assert store.get_draft(d1["id"])["body"] == "first"
    assert store.get_draft(d2["id"])["body"] == "second"

    # Retrying the failed draft re-sends ITS OWN words, never the new reply's.
    retoken = store.arm_draft(d1["id"])
    assert retoken
    assert store.send_draft(d1["id"], retoken).get("state") == "queued"
    assert store.get_draft(d1["id"])["body"] == "first"


def test_a_gmail_reply_resumes_the_most_recently_edited_unsent_draft(store: Store) -> None:
    tid = "gmail:abc"
    drafts = [store.create_draft("you@example.com", "gmail", "compose", thread_id=tid) for _ in range(2)]
    with store._conn:  # two unsent replies on one thread, as before resuming existed
        store._conn.execute("UPDATE drafts SET kind = 'reply'")
        store._conn.execute("UPDATE drafts SET updated_at = '2026-01-02' WHERE id = ?", (drafts[0]["id"],))
        store._conn.execute("UPDATE drafts SET updated_at = '2026-01-01' WHERE id = ?", (drafts[1]["id"],))
    assert store.create_draft("you@example.com", "gmail", "reply", thread_id=tid)["id"] == drafts[0]["id"]


def test_a_gmail_draft_armed_for_sending_is_not_resumed(store: Store) -> None:
    armed = store.create_draft("you@example.com", "gmail", "reply", thread_id="gmail:abc", body="going out")
    assert store.arm_draft(armed["id"])
    again = store.create_draft("you@example.com", "gmail", "reply", thread_id="gmail:abc", body="new words")
    assert again["id"] != armed["id"]
    assert store.get_draft(armed["id"])["body"] == "going out"


# -- S3: send guards by descriptor, plus the new Google Messages server-side check (a2847). --
# The guards move onto each source's descriptor and run on the single send path; the strings and
# refusals are unchanged, and the only new refusal is the Messages one the extension already makes.


def _armed_send(store: Store, draft: dict) -> dict:
    token = store.arm_draft(draft["id"])
    assert token
    return store.send_draft(draft["id"], token)


def test_a_slack_send_without_a_conversation_is_refused(store: Store) -> None:
    d = store.create_draft(account="", source="slack", kind="compose", body="hi")
    assert _armed_send(store, d) == {
        "refused": "a Slack message must go into an existing conversation: open it in Bento and reply"
    }
    assert store.get_draft(d["id"])["state"] == "draft"  # refused before anything is queued


def test_a_slack_send_into_a_conversation_queues(store: Store) -> None:
    d = store.create_draft(
        account="", source="slack", kind="reply", thread_id="slack:C1", slack_channel="C1", body="hi"
    )
    assert _armed_send(store, d).get("state") == "queued"


def test_a_linkedin_send_without_a_conversation_is_refused(store: Store) -> None:
    d = store.create_draft(account="", source="linkedin", kind="compose", body="hi")
    assert _armed_send(store, d) == {
        "refused": "a LinkedIn message must go into an existing conversation, or to a person you picked"
    }
    # A derived thread is not a real, locatable conversation either.
    derived = store.create_draft(account="", source="linkedin", kind="reply", thread_id="linkedin:derived:x", body="hi")
    assert _armed_send(store, derived) == {
        "refused": "a LinkedIn message must go into an existing conversation, or to a person you picked"
    }


def test_a_linkedin_send_into_a_conversation_queues(store: Store) -> None:
    d = store.create_draft(account="", source="linkedin", kind="reply", thread_id="linkedin:abc", body="hi")
    assert _armed_send(store, d).get("state") == "queued"


def test_a_messages_send_without_a_conversation_is_refused(store: Store) -> None:
    # New in S3: the server makes the extension's own check (E/messages-content.js:2155).
    d = store.create_draft(account="", source="messages", kind="compose", body="hi")
    assert _armed_send(store, d) == {
        "refused": "a text must go into an existing conversation: open it in Bento and reply"
    }
    assert store.get_draft(d["id"])["state"] == "draft"


def test_a_messages_send_into_a_conversation_queues(store: Store) -> None:
    d = store.create_draft(account="", source="messages", kind="reply", thread_id="messages:abc", body="hi")
    assert _armed_send(store, d).get("state") == "queued"


def test_gmail_and_messenger_sends_are_not_newly_refused(store: Store) -> None:
    # Done-when: Gmail and Messenger behaviour is unchanged by S3.
    g = store.create_draft(account="you@example.com", source="gmail", kind="reply", thread_id="gmail:abc", body="hi")
    assert _armed_send(store, g).get("state") == "queued"
    m = store.create_draft(account="", source="messenger", kind="reply", thread_id="messenger:1", body="hi")
    assert _armed_send(store, m).get("state") == "queued"
