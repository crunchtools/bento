"use strict";

// Acceptance gate (spec 003 §3.7 / plan testing row, S10/D5): no screen decides a source's CAPABILITY
// by its NAME. Every "what does this action do / is this control offered or greyed" decision now reads
// the declaration (bentoCapability / the GET /api/sources descriptor), so the web controls follow the
// plugins instead of a hard-coded `=== "messenger"` ladder.
//
// This test scans web/static/app*.js for a source-name literal comparison and fails on any that is not
// in the allow-list below. The allow-list is TIGHT: an entry is allowed only because it is NOT a
// capability-tier decision -- it is one of
//   (A) a pure display/label string or presentation choice,
//   (B) source-specific runtime DATA (a per-source URL/media/mirror field), never a control gate,
//   (C) a reply/compose WIDGET choice (which composer/box to show, where a draft syncs), or
//   (D) a genuinely RUNTIME condition the descriptor can't carry (a not-yet-harvested preview row),
// each of which the spec's own hard rules permit to stay as an app condition. A NEW literal that is a
// capability decision will not match any entry and will fail here -- which is the point.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const STATIC_DIR = path.join(__dirname, "..", "..", "web", "static");
const SOURCE_LITERAL = /(===|!==)\s*"(gmail|slack|messages|messenger|linkedin)"/;

// Allowed occurrences, keyed by file: a line that matches SOURCE_LITERAL is fine only if STRIPPING these
// substrings from it removes every source-name comparison -- an entry must cover each comparison on its line,
// so a new one bolted on later is still caught. Grouped by the reason it is not a capability decision (A/B/C/D).
const ALLOWED = {
  "app.js": [
    // (A) display: the human label for each account kind.
    'kind === "slack"', 'kind === "messages"', 'kind === "messenger"', 'kind === "linkedin"',
    // (A) the one chat-vs-mail predicate every caller reads by name, not inline.
    'sourceOrKind === "slack" || sourceOrKind === "messages" || sourceOrKind === "messenger" || sourceOrKind === "linkedin"',
    // (B) runtime data: the per-source deep-link builders and the Messenger media tiles return source-specific
    // DATA (a URL / attachment list), they do not gate a control.
    'thread.source !== "slack"', 'thread.source !== "messenger"', 'thread.source !== "linkedin"', 'm.source !== "messenger"',
    // (A) display: a LinkedIn row's "[Photo]" line is its collector's own wording, drawn as the picture (a2913).
    'm.source !== "linkedin"',
    // (A) display: likewise a Google Messages "[File: name]" line, drawn as the file (a2982).
    'm && m.source === "messages" && unfiled.length',
    // (B) runtime: which failed chat-reply drafts to restore (Messenger/LinkedIn reply through the inline composer).
    'd.source === "messenger" || d.source === "linkedin"',
    // (B/C) the Delete control's WORDING/confirm, driven by the mirror's runtime state and irreversibility, not a tier.
    'sourceOrKind === "messages" && mirrorOn', 'sourceOrKind === "messenger" && mirrorOn', 'if (sourceOrKind === "linkedin")',
    // (B) runtime: whether a delete actually mirrors out (Messages dry-run).
    'source === "messages" && mirror.dry_run',
    // (D) runtime: a not-yet-harvested preview row (an "L" id) can't be replied to / reacted to yet; SMS can't be quoted.
    'if (source === "linkedin")', 'if (source !== "messages") return ""',
  ],
  "app-thread.js": [
    // (A) presentation: Slack bodies carry mrkdwn; Google Messages omits the email-style "to …" line.
    'if (m.source === "slack")', 'm.source !== "messages"',
    // (A) display: the Open-in-X link label for a text.
    'threadSource === "messages"',
    // (A) display: the words on a Google Messages file Bento has no copy of (a2982).
    '!f.url && m.source === "messages"',
    // (A) feature: the Gmail-only newsletter unsubscribe toggle.
    'm.source === "gmail" && m.newsletter',
    // (B) runtime: the Slack permalink/channel from the thread.
    'm.source === "slack"', 'threadSource === "slack"',
    // (C) reply-widget: which composer the footer shows, and which bubble a reply targets inline.
    'if (source === "messenger" || source === "linkedin")', '} else if (source === "messages") {',
    'm.source === "messenger" || m.source === "messages" || m.source === "linkedin"',
    // (C) mechanics: opening marks Slack/Messages/Messenger read, but never LinkedIn (its read always goes live
    // to the source, so no read-on-open there); the server keeps the Messenger read local unless its mirror is on.
    'bentoIsChatSource(t.source) && t.source !== "messages" && t.source !== "slack" && t.source !== "messenger"',
  ],
  "app-compose.js": [
    // (C) widget: a Messages draft is edited in its own box; a Gmail draft also syncs to Gmail's Drafts folder.
    'd.source === "messages" && d.thread_id && !bentoIsNewChat(d.thread_id)', 'closing.source === "gmail"',
  ],
  "app-leftpane.js": [
    // (A) nav/display: the "open a label in Gmail" hint, and the draft-list "sending"/kind labels.
    'account.kind === "gmail" && !filtering', 'd.source === "messages" ? TEXT_WAITING',
    'd.source === "messages" ? "Message" : d.source === "slack"',
  ],
  "app-actions.js": [
    // (C) widget: a Messages draft is handled in its own box, not the mail editor.
    'if (d.source === "messages" && !bentoIsNewChat(d.thread_id))',
  ],
  "app-inbox.js": [
    // (A) display: the row's Delete label (the control itself is bentoCapability-driven).
    'thread.source === "messages" ? bentoDeleteControl',
  ],
  "app-texts.js": [
    // (C) widget: the text box acts only on its own Google Messages draft.
    'd.source === "messages" && d.thread_id && !takeBackUnsent',
  ],
  "app-settings-detail.js": [
    // (A) the untouched Gmail @-triage label mirror block (Red Hat Gmail only).
    'account.kind === "gmail" && provider !== "openrouter"',
  ],
};

test("web controls decide capability by declaration, never by a source-name literal (S10/D5)", () => {
  const files = fs.readdirSync(STATIC_DIR).filter((f) => /^app.*\.js$/.test(f));
  assert.ok(files.length > 5, "expected the app-*.js set");
  const offenders = [];
  for (const file of files) {
    const allowed = ALLOWED[file] || [];
    const lines = fs.readFileSync(path.join(STATIC_DIR, file), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (line.trim().startsWith("//")) return; // a prose comment is not control logic
      if (!SOURCE_LITERAL.test(line)) return;
      // Strip every allowed expression that appears, then re-test: a comparison LEFT on the line is one the
      // allow-list does not cover, so a new capability check added to an already-allowed line is caught rather
      // than waved through because the line contains an allowed substring somewhere else.
      let residual = line;
      for (const ok of allowed) if (residual.includes(ok)) residual = residual.replace(ok, "");
      if (SOURCE_LITERAL.test(residual)) offenders.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], "source-name literal(s) in control logic — drive these from bentoCapability/the descriptor, or add to the TIGHT allow-list only if genuinely display/runtime/widget:\n" + offenders.join("\n"));
});

test("the allow-list is honest: every allowed substring still matches a real line (no stale entries)", () => {
  const stale = [];
  for (const [file, subs] of Object.entries(ALLOWED)) {
    const text = fs.readFileSync(path.join(STATIC_DIR, file), "utf8");
    for (const sub of subs) if (!text.includes(sub)) stale.push(`${file}: ${sub}`);
  }
  assert.deepEqual(stale, [], "stale allow-list entries (the code moved on): " + stale.join("; "));
});
