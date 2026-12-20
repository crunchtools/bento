# SPDX-License-Identifier: AGPL-3.0-or-later
import logging
from datetime import datetime, timedelta

from bento.config import Config
from bento.predraft import _MAX_REPLY_CHARS, DraftOptions, _search_query, needs_reply
from bento.predraft import run as predraft_run
from bento.rules import RuleEngine

from ._draft_fakes import OWNER, FakeDrafter, FakeMail, fetched, thread_of

# A base timestamp built without bare integer literals; offsets keep threads ordered.
BASE = datetime.fromisoformat("2026-02-01T00:00:00+00:00")


def _cfg(max_threads=20):
    return Config.from_dict(
        {
            "gmail": {
                "address": OWNER,
                "drafted_label": "Bento/Drafted",
                "max_threads_per_run": max_threads,
            }
        }
    )


# --- needs_reply ------------------------------------------------------------


def test_owner_sent_latest_is_skipped():
    t = thread_of(fetched("m1", sender=OWNER))
    assert needs_reply(t, OWNER, None).needed is False


def test_rule_below_action_skips():
    rules = RuleEngine.from_raw(
        [{"name": "nl", "when": {"has_list_unsubscribe_no_list_id": True}, "then": "@FYI"}]
    )
    t = thread_of(fetched("m1", sender="news@x.com", list_unsub=True))
    decision = needs_reply(t, OWNER, rules)
    assert decision.needed is False
    assert "nl" in decision.reason


def test_rule_action_needs_reply():
    rules = RuleEngine.from_raw(
        [{"name": "boss", "when": {"sender_equals": "boss@x.com"}, "then": "@Action"}]
    )
    t = thread_of(fetched("m1", sender="boss@x.com", to=(OWNER,)))
    decision = needs_reply(t, OWNER, rules)
    assert decision.needed is True
    assert "boss" in decision.reason


def test_rule_action_still_requires_recipient_gate():
    # A rule marks the thread @Action, but the owner is only CC'd -> the recipient
    # gate still blocks the draft, so no reply for list/CC-only mail.
    rules = RuleEngine.from_raw(
        [{"name": "boss", "when": {"sender_equals": "boss@x.com"}, "then": "@Action"}]
    )
    t = thread_of(fetched("m1", sender="boss@x.com", to=("other@x.com",), cc=(OWNER,)))
    assert needs_reply(t, OWNER, rules).needed is False


def test_no_rule_direct_to_owner_needs_reply():
    t = thread_of(fetched("m1", sender="human@x.com", to=(OWNER,)))
    assert needs_reply(t, OWNER, None).needed is True


def test_no_rule_cc_only_is_skipped():
    t = thread_of(fetched("m1", sender="human@x.com", to=("other@x.com",), cc=(OWNER,)))
    assert needs_reply(t, OWNER, None).needed is False


# --- _search_query ----------------------------------------------------------


def test_search_query_always_excludes_drafted_label():
    assert _search_query(_cfg()) == 'in:inbox -label:"Bento/Drafted"'


# --- run() ------------------------------------------------------------------


def _reply_thread(tid, offset=0):
    when = BASE + timedelta(days=offset)
    return thread_of(fetched(f"{tid}_m", thread=tid, sender="human@x.com", to=(OWNER,), when=when))


def test_dry_run_writes_nothing():
    mail = FakeMail([_reply_thread("t1")])
    summary = predraft_run(_cfg(), mail, FakeDrafter(), None, DraftOptions(dry_run=True))
    assert summary.would_draft == 1
    assert summary.drafted == 0
    assert mail.ensure_label_calls == []
    assert mail.create_draft_calls == []
    assert mail.tag_calls == []
    assert summary.dry_run is True
    # A normal pass excludes already-drafted mail and reads a bounded window.
    assert mail.search_queries == ['in:inbox -label:"Bento/Drafted"']
    assert mail.search_limits == [_cfg().max_threads * 3]


def test_write_mode_drafts_and_tags():
    mail = FakeMail([_reply_thread("t1")])
    drafter = FakeDrafter()
    summary = predraft_run(_cfg(), mail, drafter, None, DraftOptions(dry_run=False))
    assert summary.drafted == 1
    assert mail.ensure_label_calls == ["Bento/Drafted"]
    assert len(mail.create_draft_calls) == 1
    assert mail.tag_calls == [("t1_m", "Label_D")]
    # The drafter was handed the configured voice and owner.
    assert drafter.owners == [OWNER]
    assert drafter.voices and drafter.voices[0]


def test_skips_thread_awaiting_them():
    mail = FakeMail([thread_of(fetched("t1_m", thread="t1", sender=OWNER))])
    summary = predraft_run(_cfg(), mail, FakeDrafter(), None, DraftOptions(dry_run=True))
    assert summary.considered == 1
    assert summary.skipped == 1
    assert summary.would_draft == 0


def test_max_threads_cap_is_respected():
    threads = [_reply_thread(f"t{i}", offset=i) for i in range(5)]
    mail = FakeMail(threads)
    summary = predraft_run(
        _cfg(max_threads=2), mail, FakeDrafter(), None, DraftOptions(dry_run=True)
    )
    assert summary.considered == 2
    assert summary.would_draft == 2


def test_newest_threads_are_drafted_first_when_capped():
    # Higher offset = newer; with a cap of 2 the two newest threads are the ones the
    # drafter sees, confirming the newest-first sort actually drives selection.
    threads = [_reply_thread(f"t{i}", offset=i) for i in range(4)]
    drafter = FakeDrafter()
    predraft_run(_cfg(max_threads=2), FakeMail(threads), drafter, None, DraftOptions(dry_run=True))
    assert drafter.calls == ["t3", "t2"]


def test_drafter_error_counts_and_continues():
    threads = [
        _reply_thread("good1", offset=0),
        _reply_thread("bad", offset=1),
        _reply_thread("good2", offset=2),
    ]
    mail = FakeMail(threads)
    summary = predraft_run(
        _cfg(), mail, FakeDrafter(raise_on="bad"), None, DraftOptions(dry_run=True)
    )
    assert summary.errors == 1
    assert summary.would_draft == 2
    assert summary.considered == 3


def test_write_failure_counts_as_error_and_continues():
    # A MailError from create_draft is caught: the thread is counted as an error and
    # the pass carries on rather than aborting (and never tags an unwritten draft).
    threads = [_reply_thread("t1", offset=0), _reply_thread("t2", offset=1)]
    mail = FakeMail(threads, fail_on="create")
    summary = predraft_run(_cfg(), mail, FakeDrafter(), None, DraftOptions(dry_run=False))
    assert summary.errors == 2
    assert summary.drafted == 0
    assert mail.tag_calls == []


def test_empty_model_reply_is_rejected_without_writing():
    # A2: an empty (or whitespace-only) model reply fails validation, so nothing is
    # written -- it is counted as an error and the pass continues.
    mail = FakeMail([_reply_thread("t1")])
    summary = predraft_run(
        _cfg(), mail, FakeDrafter(reply="   "), None, DraftOptions(dry_run=False)
    )
    assert summary.errors == 1
    assert summary.drafted == 0
    assert mail.create_draft_calls == []


def test_tag_failure_after_create_counts_error_and_continues():
    # create_draft succeeds but tagging fails: the draft exists, so the thread is not
    # counted as drafted, the error is recorded, and the pass carries on.
    threads = [_reply_thread("t1", offset=0), _reply_thread("t2", offset=1)]
    mail = FakeMail(threads, fail_on="tag")
    summary = predraft_run(_cfg(), mail, FakeDrafter(), None, DraftOptions(dry_run=False))
    assert summary.errors == 2
    assert summary.drafted == 0
    assert len(mail.create_draft_calls) == 2


def test_oversized_model_reply_is_rejected_without_writing():
    # A2: a reply past the size ceiling fails validation, so nothing is written.
    mail = FakeMail([_reply_thread("t1")])
    drafter = FakeDrafter(reply="x" * (_MAX_REPLY_CHARS + 1))
    summary = predraft_run(_cfg(), mail, drafter, None, DraftOptions(dry_run=False))
    assert summary.errors == 1
    assert summary.drafted == 0
    assert mail.create_draft_calls == []


def test_dry_run_logs_metadata_not_mailbox_content(caplog):
    # K8: the default dry-run log carries counts and a reason, never the draft body.
    body_text = "CONFIDENTIAL-REPLY-BODY-do-not-log"
    mail = FakeMail([_reply_thread("t1")])
    with caplog.at_level(logging.INFO, logger="bento.predraft"):
        predraft_run(_cfg(), mail, FakeDrafter(reply=body_text), None, DraftOptions(dry_run=True))
    logged = "\n".join(r.getMessage() for r in caplog.records)
    assert "would-draft" in logged
    assert body_text not in logged


def test_format_line_shapes():
    mail = FakeMail([_reply_thread("t1")])
    dry = predraft_run(_cfg(), mail, FakeDrafter(), None, DraftOptions(dry_run=True))
    assert "[dry-run]" in dry.format_line()
    assert "would-draft" in dry.format_line()
