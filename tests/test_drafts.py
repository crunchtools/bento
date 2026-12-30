# SPDX-License-Identifier: AGPL-3.0-or-later
"""Draft lifecycle integrity (a2795).

A code-reading report (Dolza 1 Max) suspected that after a FAILED Messenger send the next reply would
resume and OVERWRITE the failed send's draft -- losing the failed words and making its Retry send the new
ones. These tests pin the actual behaviour: every send gets its OWN draft (create_draft always inserts a
new row; there is no resume-by-thread), and a failed send keeps its body, so the suspected data-integrity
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
