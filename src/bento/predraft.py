# SPDX-License-Identifier: AGPL-3.0-or-later
"""The Phase-1 pre-drafter -- wires rules, the agent and the mail backend into one
idempotent pass that writes reply drafts into Gmail.

    search inbox  ->  group into threads  ->  needs a reply?  ->  draft  ->  write
                                              (rules + the gate)   (agent)  (mail)

``needs_reply`` is the deterministic selector: it reuses the triage rules and the
recipient gate so the choice of which threads to draft is auditable and model-free,
exactly as the triage core is. The agent is only asked to write once a thread is
chosen.

Idempotency is derived from Gmail, not local state: drafted threads carry a
``Bento/Drafted`` label and are excluded from the search, so a re-run converges and
never writes a second draft for the same message. A dry run makes no writes at all;
it logs the drafts it *would* write, which is the required proof before the first
real write (DESIGN.md §6).
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import UTC, datetime

from .agent import Drafter
from .config import Config
from .gate import recipient_ceiling
from .labels import LABEL_NAMES, Label
from .mail import Mail, MailError, Thread, build_draft_spec
from .rules import RuleEngine
from .verdict import SEND_TO_JUDGMENT

log = logging.getLogger("bento.predraft")

# Aware epoch: a stable sort key for threads whose latest message has no date.
_EPOCH = datetime.fromtimestamp(0, tz=UTC)
# How much of a would-be draft to echo in a dry-run log line.
_PREVIEW_CHARS = 1200


@dataclass(frozen=True)
class ReplyDecision:
    needed: bool
    reason: str


@dataclass(frozen=True)
class DraftOptions:
    """How a pass runs. ``dry_run`` (the default) logs the drafts it would write and
    makes no change; a live pass writes drafts and labels the threads.

    Re-drafting an already-drafted thread is not in Phase 1: honestly replacing a
    draft needs a draft-delete the gateway does not yet expose, so a redo would pile
    up duplicate drafts. Redo arrives with draft delete in a later phase; until then
    idempotency rests on the ``Bento/Drafted`` label, which excludes drafted threads.
    """

    dry_run: bool = True


def needs_reply(thread: Thread, owner_address: str, rules: RuleEngine | None) -> ReplyDecision:
    """Decide whether a thread is awaiting a reply *from the owner*.

    Deterministic, model-free, and lowering-biased like the triage core:

    1. If the owner sent the latest message, the ball is in the other court -- skip.
    2. If a rule settles the latest message below ``@Action`` (newsletter, list,
       calendar noise, FYI), it does not want a reply -- skip.
    3. Otherwise the recipient gate decides: a reply is needed only if the owner is a
       direct ``To:`` recipient and it is not list mail -- the same bar ``@Action``
       must clear.
    """
    latest = thread.latest
    owner = owner_address.lower()
    if latest.sender == owner:
        return ReplyDecision(False, "awaiting-them: latest message is the owner's")

    projection = latest.projection()
    if rules is not None:
        outcome = rules.classify(projection)
        if isinstance(outcome.result, Label):
            if outcome.result is Label.ACTION:
                return ReplyDecision(True, f"rule:{outcome.rule_name}")
            return ReplyDecision(False, f"rule:{outcome.rule_name}->{LABEL_NAMES[outcome.result]}")
        # SEND_TO_JUDGMENT or no match: fall through to the gate.
        if outcome.result == SEND_TO_JUDGMENT:
            log.debug("thread %s deferred by rule %s", thread.thread_id, outcome.rule_name)

    if recipient_ceiling(projection, owner) is Label.ACTION:
        return ReplyDecision(True, "direct-to-owner")
    return ReplyDecision(False, "not a direct recipient")


@dataclass
class DraftRun:
    considered: int = 0
    drafted: int = 0
    would_draft: int = 0
    skipped: int = 0
    errors: int = 0
    dry_run: bool = True

    def format_line(self) -> str:
        wrote = self.would_draft if self.dry_run else self.drafted
        verb = "would-draft" if self.dry_run else "drafted"
        mode = " [dry-run]" if self.dry_run else ""
        return (
            f"bento draft: {self.considered} considered | {wrote} {verb}, "
            f"{self.skipped} skipped | {self.errors} errors{mode}"
        )


def _search_query(config: Config) -> str:
    """The configured query, always excluding already-drafted mail for idempotency."""
    return f'{config.query} -label:"{config.drafted_label}"'


def run(
    config: Config,
    mail: Mail,
    drafter: Drafter,
    rules: RuleEngine | None,
    options: DraftOptions | None = None,
) -> DraftRun:
    """One pre-drafting pass. A dry run logs the drafts it would write and never
    touches the mailbox; the live pass writes a draft and labels the thread."""
    options = options or DraftOptions()
    owner = config.require_owner()
    summary = DraftRun(dry_run=options.dry_run)

    drafted_label_id = None
    if not options.dry_run:
        drafted_label_id = mail.ensure_label(config.drafted_label)

    hits = mail.search(_search_query(config), limit=config.max_threads * 3)
    threads = mail.fetch_threads(hits)
    # Newest conversations first, capped so a backlog can never run unbounded.
    threads.sort(key=lambda t: t.latest.date or _EPOCH, reverse=True)

    for thread in threads:
        if summary.considered >= config.max_threads:
            break
        summary.considered += 1
        decision = needs_reply(thread, owner, rules)
        subject = thread.subject[:70]
        if not decision.needed:
            summary.skipped += 1
            log.info("skip  [%s] %s (%s)", thread.thread_id, subject, decision.reason)
            continue

        try:
            result = drafter.draft(thread, config.voice, owner)
        except Exception:  # one bad thread must not abort the whole pass
            summary.errors += 1
            log.exception("error [%s] %s: drafting failed", thread.thread_id, subject)
            continue

        spec = build_draft_spec(thread, result.reply)
        if options.dry_run:
            summary.would_draft += 1
            _log_dry_run(thread, decision, result.summary, spec.body)
            continue

        try:
            mail.create_draft(spec)
            if drafted_label_id:
                mail.tag(thread.latest.id, drafted_label_id)
            summary.drafted += 1
            log.info("draft [%s] %s -> wrote reply to %s", thread.thread_id, subject, spec.to)
        except MailError:
            summary.errors += 1
            log.exception("error [%s] %s: write failed", thread.thread_id, subject)

    return summary


def _log_dry_run(thread: Thread, decision: ReplyDecision, summary: str, body: str) -> None:
    latest = thread.latest
    preview = body.strip()
    if len(preview) > _PREVIEW_CHARS:
        preview = preview[:_PREVIEW_CHARS] + "\n[...truncated...]"
    log.info(
        "WOULD DRAFT [%s] %s\n  from: %s\n  reason: %s\n  summary: %s\n  --- reply ---\n%s\n  "
        "--- end reply ---",
        thread.thread_id,
        thread.subject[:70],
        latest.sender,
        decision.reason,
        summary or "(none)",
        preview,
    )
