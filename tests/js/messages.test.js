"use strict";

// Unit tests for the pure (DOM-free) exports of messages-content.js. The content script's browser
// wiring (the IIFE) is skipped under node (no window), so only the module-scope helpers and row
// builders run here. The implementation is the source of truth. Mirrors tests/js/content.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  hash,
  convIdFromHref,
  labelLine,
  parseWhen,
  parseAbsWhen,
  parseAge,
  tsOf,
  ariaWhen,
  ariaSender,
  ariaOutgoing,
  reactors,
  isTimeLabel,
  isSelfConversation,
  removalFloor,
  removalPass,
  scrapeDiag,
  listRow,
  messageRow,
  collect,
  mediaId,
  notReadyResults,
  actionKind,
  driveDecision,
  probeDiag,
  applyResult,
  paneNote,
  provenConv: p,
  walkHistory, places, mediaLabel, fileBytes,
  MESSAGES_ACCOUNT,
} = require("../../extension/chrome/messages-content.js");

// A fixed "now" for every time-sensitive assertion: Mon Dec 28 2026, 12:00 local.
const NOW = new Date(2026, 11, 28, 12, 0);

// The timestamp element stacks a long + short span, so its text doubles ("Thursday\nThu"); the parsers
// must read the first (long) line, not the collapsed "Thursday Thu" the anchored regexes reject (a2801).
test("labelLine: takes the first non-empty line and collapses its whitespace", () => {
  assert.equal(labelLine("Thursday\nThu"), "Thursday");
  assert.equal(labelLine("2:34 PM\n2:34 PM"), "2:34 PM");
  assert.equal(labelLine("Dec 20\nDec 20"), "Dec 20");
  assert.equal(labelLine("\n  \nYesterday\nYtd"), "Yesterday"); // skips blank lines
  assert.equal(labelLine("  2:34   PM  "), "2:34 PM"); // single line still whitespace-collapsed
  assert.equal(labelLine(""), "");
  assert.equal(labelLine(null), "");
});

test("parse: a DOUBLED label parses the same as its clean first line", () => {
  assert.equal(parseWhen("Thursday\nThu", NOW), parseWhen("Thursday", NOW));
  assert.notEqual(parseWhen("Thursday\nThu", NOW), null); // the collapsed "Thursday Thu" would be null
  assert.equal(parseWhen("2:34 PM\n2:34 PM", NOW), parseWhen("2:34 PM", NOW));
  assert.equal(parseWhen("Dec 20\nDec 20", NOW), parseWhen("Dec 20", NOW));
  assert.equal(parseWhen("Yesterday\nYtd", NOW), parseWhen("Yesterday", NOW));
  assert.equal(
    parseAbsWhen("Dec 20, 2026 at 2:34 PM\nDec 20, 2026 at 2:34 PM"),
    parseAbsWhen("Dec 20, 2026 at 2:34 PM")
  );
  assert.equal(isTimeLabel("Thursday\nThu", NOW), true);
  assert.equal(tsOf("Thursday\nThu", NOW), tsOf("Thursday", NOW));
});

test("hash: stable for the same input, different for different inputs, base36", () => {
  assert.equal(hash("hello"), hash("hello")); // stable
  assert.notEqual(hash("hello"), hash("world")); // different inputs differ
  assert.match(hash("hello"), /^[0-9a-z]+$/); // short base36 string
  assert.ok(hash("hello").length > 0);
});

test("hash: NEVER contains a colon (the server splits ids at the first colon)", () => {
  // Try a range of inputs, including ones whose char codes could be mistaken for punctuation.
  for (const s of ["", "a", "::::", "a:b:c", "12/25/24", "a long sentence with spaces", "\x1f\x1f"]) {
    assert.ok(!hash(s).includes(":"), `hash(${JSON.stringify(s)}) contained a colon`);
  }
});

test("convIdFromHref: extracts <id> from a full conversations URL", () => {
  assert.equal(convIdFromHref("https://messages.google.com/web/conversations/abc123"), "abc123");
});

test("convIdFromHref: extracts <id> from a bare path and stops at ?/#", () => {
  assert.equal(convIdFromHref("/web/conversations/xyz789"), "xyz789");
  assert.equal(convIdFromHref("/conversations/qq11?foo=1"), "qq11");
  assert.equal(convIdFromHref("/conversations/qq11#frag"), "qq11");
});

test("convIdFromHref: returns '' when there is no match", () => {
  assert.equal(convIdFromHref("https://messages.google.com/web/"), "");
  assert.equal(convIdFromHref(""), "");
  assert.equal(convIdFromHref(undefined), "");
});

test("parseWhen: a numeric M/D/YY and M/D/YYYY parse to local-midnight epoch seconds", () => {
  const exp2 = Math.floor(new Date(2024, 11, 25).getTime() / 1000);
  const r2 = parseWhen("12/25/24", NOW);
  assert.equal(r2, exp2);
  assert.ok(Number.isInteger(r2) && r2 > 0);

  const exp4 = Math.floor(new Date(2024, 11, 25).getTime() / 1000);
  assert.equal(parseWhen("12/25/2024", NOW), exp4);
});

test("parseWhen: a clock time resolves to that time today relative to nowDate", () => {
  const exp12 = Math.floor(new Date(2026, 11, 28, 14, 47).getTime() / 1000);
  assert.equal(parseWhen("2:47 PM", NOW), exp12); // PM shifts to 24h
  assert.equal(parseWhen("14:47", NOW), exp12); // 24h form same instant
  // AM stays before noon.
  assert.equal(parseWhen("9:05 AM", NOW), Math.floor(new Date(2026, 11, 28, 9, 5).getTime() / 1000));
});

test("parseWhen: weekday, Yesterday, and 'Mon D' parse to a positive integer in the past", () => {
  const nowSec = Math.floor(NOW.getTime() / 1000);
  for (const txt of ["Mon", "Fri", "Yesterday", "Dec 25"]) {
    const r = parseWhen(txt, NOW);
    assert.ok(Number.isInteger(r) && r > 0, `${txt} should be a positive integer`);
    assert.ok(r < nowSec, `${txt} should be in the past relative to nowDate`);
  }
  // Yesterday is exactly local-midnight the day before.
  assert.equal(parseWhen("Yesterday", NOW), Math.floor(new Date(2026, 11, 27).getTime() / 1000));
});

test("parseWhen: empty and drifting relative forms return null", () => {
  assert.equal(parseWhen("", NOW), null);
  assert.equal(parseWhen("2 min ago", NOW), null);
  assert.equal(parseWhen("now", NOW), null);
  assert.equal(parseWhen("just now", NOW), null);
  assert.equal(parseWhen("garbage", NOW), null);
});

test("listRow: returns null without a cid", () => {
  assert.equal(listRow({ cid: "", name: "A", snippet: "hi" }, NOW), null);
  assert.equal(listRow({ name: "A", snippet: "hi" }, NOW), null);
});

test("listRow: shape, chip, unread, and a colon-free 'L' id", () => {
  const row = listRow({ cid: "c1", name: "Alice", snippet: "see you soon", group: false, unread: true, whenText: "" }, NOW);
  assert.equal(row.source, "messages");
  assert.equal(row.source_thread_id, "c1");
  assert.equal(row.from_address, ""); // a list preview has no reliable sender
  assert.equal(row.chip, "DM");
  assert.equal(row.unread, true);
  assert.ok(row.source_message_id.startsWith("L"));
  assert.ok(!row.source_message_id.includes(":"));
  assert.ok(row.subject.length > 0);

  // group flag flips the chip.
  assert.equal(listRow({ cid: "c1", group: true, snippet: "x" }, NOW).chip, "Group DM");
});

test("listRow: a 'You:' preview is Scott's own, the prefix stripped from the stored text", () => {
  const own = listRow({ cid: "c1", name: "Alice", snippet: "You: see you soon", whenText: "" }, NOW);
  assert.equal(own.from_name, "me");
  assert.equal(own.from_address, "self");
  assert.equal(own.snippet, "see you soon");   // prefix stripped from snippet
  assert.equal(own.body_text, "see you soon"); // and body_text
  assert.equal(own.subject, "see you soon");   // and subject
  assert.equal(own.to, "Alice");               // a "You:" row is from me, sent TO the contact (a2782)

  // The id is the conversation id alone, so the same conversation always upserts the one row whether
  // its latest preview is a "You:" line or a plain incoming one.
  const loading = listRow({ cid: "c1", name: "Alice", snippet: "You:", whenText: "" }, NOW); // its words aren't drawn yet (a3022)
  assert.deepEqual([loading.from_name, loading.from_address, loading.to, loading.snippet], ["me", "self", "Alice", ""]);
  const stripped = listRow({ cid: "c1", name: "Alice", snippet: "see you soon", whenText: "" }, NOW);
  assert.equal(own.source_message_id, stripped.source_message_id);
});

test("listRow: a non-'You:' preview keeps the contact as sender and is untouched", () => {
  const row = listRow({ cid: "c1", name: "Alice", snippet: "see you soon", whenText: "" }, NOW);
  assert.equal(row.from_name, "Alice");
  assert.equal(row.from_address, "");
  assert.equal(row.snippet, "see you soon");
  assert.equal(row.to, "me"); // an incoming preview is from the contact, sent TO me (a2782)

  // "You" not immediately followed by a colon + whitespace must never trigger the rule.
  const youish = listRow({ cid: "c1", name: "Bob", snippet: "You should see this", whenText: "" }, NOW);
  assert.equal(youish.from_name, "Bob");
  assert.equal(youish.from_address, "");
  assert.equal(youish.snippet, "You should see this");
});

test("listRow: ts present for an absolute whenText, absent for a drifting/empty one", () => {
  const abs = listRow({ cid: "c1", snippet: "hi", whenText: "12/25/24" }, NOW);
  assert.equal(typeof abs.ts, "number");

  const drift = listRow({ cid: "c1", snippet: "hi", whenText: "2 min ago" }, NOW);
  assert.equal(drift.ts, undefined);

  const empty = listRow({ cid: "c1", snippet: "hi", whenText: "" }, NOW);
  assert.equal(empty.ts, undefined);
});

test("messageRow: returns null for an empty body or empty cid", () => {
  assert.equal(messageRow({ cid: "c1", body: "" }, NOW), null);
  assert.equal(messageRow({ cid: "", body: "hey" }, NOW), null);
});

test("messageRow: outgoing is self/me, incoming carries the conv name", () => {
  const out = messageRow({ cid: "c1", body: "hey", outgoing: true, convName: "Bob", rawId: "r1" }, NOW);
  assert.equal(out.from_address, "self");
  assert.equal(out.from_name, "me");

  const inc = messageRow({ cid: "c1", body: "hey", outgoing: false, convName: "Bob", rawId: "r1" }, NOW);
  assert.equal(inc.from_address, "");
  assert.equal(inc.from_name, "Bob");
});

// Every row names who the conversation is with, so the web list shows "Name, me" and the thread
// header names the contact -- never a bare "me" on a thread of only Scott's own sends (a2782).
test("listRow: to names the contact for both directions, idSeed unchanged", () => {
  const own = listRow({ cid: "c1", name: "Alice", snippet: "You: see you soon", whenText: "2:47 PM" }, NOW);
  assert.equal(own.from_name, "me");
  assert.equal(own.to, "Alice"); // self row -> the OTHER party is the recipient

  const inc = listRow({ cid: "c1", name: "Alice", snippet: "see you soon", whenText: "2:47 PM" }, NOW);
  assert.equal(inc.from_name, "Alice");
  assert.equal(inc.to, "me"); // incoming row -> sent to me; the contact is the sender

  // The id is the conversation id alone, so the to-line never perturbs it -- both rows share the one
  // conversation's id and upsert the same row in place.
  assert.ok(own.source_message_id.length > 1);
  assert.equal(own.source_message_id, inc.source_message_id);
});

test("messageRow: an outgoing bubble names the contact as recipient, incoming carries none", () => {
  const out = messageRow({ cid: "c1", body: "hey", outgoing: true, convName: "Bob", rawId: "r1" }, NOW);
  assert.equal(out.to, "Bob"); // from me -> sent to the contact

  const inc = messageRow({ cid: "c1", body: "hi", outgoing: false, convName: "Bob", rawId: "r2" }, NOW);
  assert.equal(inc.to, ""); // from the contact (from_name) -> no to-line needed
});

// A note-to-self conversation (Google Messages names the self-thread "You") must emit `to: "me"` so the
// server marks it self-addressed and keeps it in the inbox; an ordinary contact chat must NOT (a2813).
test("isSelfConversation: only the self-thread name 'You' matches", () => {
  assert.equal(isSelfConversation("You"), true);
  assert.equal(isSelfConversation(" you "), true); // trimmed, case-insensitive
  assert.equal(isSelfConversation("Alice"), false);
  assert.equal(isSelfConversation("You and Alice"), false); // a real group name is not the self-thread
  assert.equal(isSelfConversation(""), false);
});

test("listRow: a self-thread ('You') self preview is addressed to 'me', a contact's is not", () => {
  const self = listRow({ cid: "c1", name: "You", snippet: "You: note to self", whenText: "2:47 PM" }, NOW);
  assert.equal(self.from_address, "self");
  assert.equal(self.to, "me"); // self-thread -> recipient is me, not the "You" conversation name

  // An ordinary outgoing preview to a contact keeps today's behaviour: the recipient is the contact.
  const contact = listRow({ cid: "c2", name: "Alice", snippet: "You: see you soon", whenText: "2:47 PM" }, NOW);
  assert.equal(contact.from_address, "self");
  assert.equal(contact.to, "Alice");
});

test("messageRow: an outgoing bubble in a self-thread ('You') is addressed to 'me'", () => {
  const self = messageRow({ cid: "c1", body: "note to self", outgoing: true, convName: "You", rawId: "r1" }, NOW);
  assert.equal(self.from_address, "self");
  assert.equal(self.to, "me"); // self-thread -> recipient is me

  // An ordinary outgoing bubble to a contact is unchanged: the recipient is the contact's name.
  const contact = messageRow({ cid: "c2", body: "hey", outgoing: true, convName: "Bob", rawId: "r2" }, NOW);
  assert.equal(contact.to, "Bob");
});

test("messageRow: chip reflects group, id starts 'M' and carries no colon", () => {
  const dm = messageRow({ cid: "c1", body: "hey", rawId: "r1", group: false }, NOW);
  assert.equal(dm.chip, "DM");
  assert.ok(dm.source_message_id.startsWith("M"));
  assert.ok(!dm.source_message_id.includes(":"));

  const grp = messageRow({ cid: "c1", body: "hey", rawId: "r1", group: true }, NOW);
  assert.equal(grp.chip, "Group DM");
});

test("messageRow: id is stable for the same inputs and differs by rawId", () => {
  const a1 = messageRow({ cid: "c1", body: "hey", rawId: "r1" }, NOW);
  const a2 = messageRow({ cid: "c1", body: "hey", rawId: "r1" }, NOW);
  const b = messageRow({ cid: "c1", body: "hey", rawId: "r2" }, NOW);
  assert.equal(a1.source_message_id, a2.source_message_id); // stable
  assert.notEqual(a1.source_message_id, b.source_message_id); // different rawId -> different id
});

test("MESSAGES_ACCOUNT is the single fixed 'messages' account", () => {
  assert.equal(MESSAGES_ACCOUNT, "messages");
});

// The id is the conversation id alone (a2801), so a drifting label is a no-op for identity.
test("listRow id: a drifting RELATIVE time label keeps the same id (no false resurrection)", () => {
  const a = listRow({ cid: "c1", name: "Alex", snippet: "see you", whenText: "2 min ago" }, NOW);
  const b = listRow({ cid: "c1", name: "Alex", snippet: "see you", whenText: "5 min ago" }, NOW);
  assert.equal(a.source_message_id, b.source_message_id);
});

test("listRow id: ONE row per conversation -- snippet, name and time never mint a second id (a2801)", () => {
  // The id is the conversation id alone, so every re-scrape upserts the same row: a new message
  // (changed snippet), a renamed contact, or a new clock time all UPDATE it in place rather than
  // spawning the duplicate list rows the old name+snippet+time seed produced.
  const base = listRow({ cid: "c1", name: "Alex", snippet: "see you", whenText: "2:47 PM" }, NOW);
  const newSnippet = listRow({ cid: "c1", name: "Alex", snippet: "running late", whenText: "2:47 PM" }, NOW);
  const newTime = listRow({ cid: "c1", name: "Alex", snippet: "ok", whenText: "2:48 PM" }, NOW);
  const renamed = listRow({ cid: "c1", name: "Alexandra", snippet: "ok", whenText: "2:48 PM" }, NOW);
  assert.equal(base.source_message_id, newSnippet.source_message_id);
  assert.equal(base.source_message_id, newTime.source_message_id);
  assert.equal(base.source_message_id, renamed.source_message_id);
});

test("listRow id: a different conversation gets a different id", () => {
  const a = listRow({ cid: "c1", name: "Alex", snippet: "ok", whenText: "2:47 PM" }, NOW);
  const b = listRow({ cid: "c2", name: "Alex", snippet: "ok", whenText: "2:47 PM" }, NOW);
  assert.notEqual(a.source_message_id, b.source_message_id);
});

test("collect: pushes good rows, counts the throwers, and never aborts the scrape", () => {
  const out = [];
  const fails = collect(
    4,
    (i) => {
      if (i === 1) throw new Error("malformed row");
      if (i === 2) return null; // skipped (e.g. a tombstone)
      return { i: i };
    },
    (row) => out.push(row)
  );
  assert.equal(fails, 1); // only index 1 threw
  assert.deepEqual(out, [{ i: 0 }, { i: 3 }]); // continued past the throw and the null
});

test("collect: no items means no rows and no failures", () => {
  const out = [];
  assert.equal(collect(0, () => ({}), (r) => out.push(r)), 0);
  assert.equal(out.length, 0);
});

// ---- mirror + photo helpers ------------------------------------------------------------------

test("mediaId: stable per message+index, colon-free, differs by position", () => {
  assert.equal(mediaId("messages:cid_abc", 0), mediaId("messages:cid_abc", 0)); // stable
  assert.notEqual(mediaId("m1", 0), mediaId("m1", 1)); // position matters
  assert.notEqual(mediaId("m1", 0), mediaId("m2", 0)); // message matters
  for (let i = 0; i < 4; i++) assert.ok(!mediaId("a:b:c", i).includes(":")); // never a colon
});

test("notReadyResults: holds every action (retry:true, not ok) so the server never fails them", () => {
  const out = notReadyResults([{ id: 7, action: "archive" }, { id: 8, action: "read" }]);
  assert.deepEqual(out, [
    { id: 7, ok: false, retry: true, error: "Messages tab not ready" },
    { id: 8, ok: false, retry: true, error: "Messages tab not ready" },
  ]);
  assert.deepEqual(notReadyResults(undefined), []); // defensive on a non-array
});

test("actionKind: archive drives archive, read/unread drive read, trash ARCHIVES, nothing else", () => {
  assert.equal(actionKind("archive"), "archive");
  assert.equal(actionKind("read"), "read");
  assert.equal(actionKind("unread"), "read");
  assert.equal(actionKind("trash"), "archive"); // a Bento trash ARCHIVES in Messages, never a delete (Prime's call)
  assert.equal(actionKind("star"), "");
  assert.equal(actionKind(""), "");
});

// ---- the mirror allow-list + content-free probe diag (dry-run safety) ----

// The allow-list is the hard guard: ONLY these three verbs may ever be actuated. Every destructive or
// unrecognised label resolves to "" so a drifted selector can never click Delete, Block, Spam or Report.
test("driveDecision allow-list: only archive/read/unread verbs; destructive/combined/unknown labels -> ''", () => {
  const verb = (label, expected) => driveDecision(label, "button", expected || "archive", false).verb;
  assert.equal(verb("Archive"), "archive");
  assert.equal(verb("Archive conversation"), "archive"); // a known safe noun variant is allowed
  assert.equal(verb("  mark   as  read ", "read"), "read"); // normalised: trim + collapse whitespace + case
  assert.equal(verb("Unarchive"), ""); // never mistake unarchive for archive
  assert.equal(verb("Archive / Unarchive"), ""); // a mixed label is refused outright
  assert.equal(verb("Mark as read", "read"), "read");
  assert.equal(verb("Mark as unread", "unread"), "unread"); // unread checked first, never read
  assert.equal(verb("Delete"), "");
  assert.equal(verb("Block & report spam"), "");
  assert.equal(verb("Report spam"), "");
  assert.equal(verb(""), "");
  // WHOLE-label match, not a substring: a combined/destructive control is refused even though it contains
  // an allowed phrase (the security-hardening guard -- it must never authorize a click that deletes).
  assert.equal(verb("Mark as read and delete", "read"), "");
  assert.equal(verb("Delete and archive"), "");
  assert.equal(verb("Archive and delete"), "");
});

test("driveDecision: clicks ONLY an allow-listed, expected verb in live mode -- never on dry-run/mismatch/refused", () => {
  // allow-listed + expected + live -> click.
  assert.deepEqual(driveDecision("Archive", "button", "archive", false), { allowed: true, verb: "archive", role: "button", click: true });
  // same control, DRY-RUN -> probe only, never click.
  assert.equal(driveDecision("Archive", "button", "archive", true).click, false);
  // verb mismatch (an archive control when this driver expects read) -> refused, never click.
  assert.deepEqual(driveDecision("Archive", "menuitem", "read", false), { allowed: false, verb: "archive", role: "menuitem", click: false });
  // off-allow-list label (a destructive control a drifted selector found) -> verb "", refused, never click.
  assert.deepEqual(driveDecision("Delete", "menuitem", "archive", false), { allowed: false, verb: "", role: "menuitem", click: false });
  // combined label that merely contains "archive" -> refused, never click (the whole-label guard).
  assert.equal(driveDecision("Delete and archive", "button", "archive", false).click, false);
  // read/unread expected and matched -> click live, probe on dry-run.
  assert.equal(driveDecision("Mark as read", "menuitem", "read", false).click, true);
  assert.equal(driveDecision("Mark as unread", "menuitem", "unread", true).click, false);
});

test("probeDiag: CONTENT-FREE -- scalars + key names only, never conversation text", () => {
  const diag = probeDiag({ found: true, allowed: true, verb: "archive", role: "menuitem", host: "messages.google.com" });
  // type and host are the only string values; every other value is a number or boolean.
  for (const [k, v] of Object.entries(diag)) {
    if (k === "type" || k === "host") {
      assert.equal(typeof v, "string");
    } else {
      assert.notEqual(typeof v, "string", `probeDiag.${k} must not be a string value`);
    }
  }
  assert.equal(diag.type, "messages-mirror-probe");
  assert.equal(diag.found, 1); // 0/1 scalar, not a boolean-as-string
  assert.equal(diag.allowed, 1);
  assert.equal(diag.probeArchive, true); // the verb rides in the KEY
  assert.equal(diag.roleMenuitem, true); // and the role too (content-free camelCase per ARIA role)

  // The role maps to a single content-free key: button/menuitem/link|a/other.
  assert.equal(probeDiag({ found: true, allowed: true, verb: "archive", role: "button", host: "h" }).roleButton, true);
  assert.equal(probeDiag({ found: true, allowed: true, verb: "archive", role: "a", host: "h" }).roleLink, true);
  assert.equal(probeDiag({ found: true, allowed: true, verb: "archive", role: "slider", host: "h" }).roleOther, true);

  // Each verb maps to its own key; read/unread likewise.
  assert.equal(probeDiag({ found: true, allowed: true, verb: "read", role: "button", host: "h" }).probeRead, true);
  assert.equal(probeDiag({ found: true, allowed: true, verb: "unread", role: "button", host: "h" }).probeUnread, true);

  // A control found but NOT on the allow-list: probeRefused, no verb key.
  const refused = probeDiag({ found: true, allowed: false, verb: "", role: "button", host: "h" });
  assert.equal(refused.found, 1);
  assert.equal(refused.allowed, 0);
  assert.equal(refused.probeRefused, true);
  assert.equal("probeArchive" in refused, false);

  // Nothing found: no verb key, no refused key, no role key.
  const miss = probeDiag({ found: false, allowed: false, verb: "", role: "", host: "h" });
  assert.equal(miss.found, 0);
  assert.equal("probeRefused" in miss, false);
  assert.equal("probeArchive" in miss, false);

  // No conversation text ever leaks: the raw label is never a value anywhere in the object.
  const withLabel = probeDiag({ found: true, allowed: false, verb: "", role: "menuitem", host: "h" });
  assert.ok(!Object.values(withLabel).includes("Delete")); // a destructive label never appears
});

test("probeDiag: an ABSENT conversation gets its own probeAbsent key, no verb/refused/role", () => {
  const diag = probeDiag({ absent: true, host: "h" });
  assert.equal(diag.found, 0);
  assert.equal(diag.allowed, 0);
  assert.equal(diag.probeAbsent, true);
  assert.equal("probeArchive" in diag, false);
  assert.equal("probeRefused" in diag, false);
  assert.equal("roleButton" in diag, false);
});

// ---- the per-action outcome mapper (what the server sees for each action) ----

test("applyResult absent: completes as a no-op (ok:true) in BOTH dry-run and live, never a miss", () => {
  // The three live-run misses: a conversation archived out of view. The mirror goal is already met, so it
  // completes (complete_action ok) rather than re-probing (dry-run) or rolling back (live) forever.
  for (const dry of [true, false]) {
    const r = applyResult(7, "absent", null, dry);
    assert.deepEqual(r, { id: 7, ok: true, noop: true, error: "" });
    assert.equal("dry_run" in r, false); // must NOT re-queue as a dry-run probe
    assert.equal("retry" in r, false); // must NOT hold -- it is terminal
  }
});

test("applyResult timeout: HELD (retry:true), never ok, so a hung menu is re-tried not burned", () => {
  for (const dry of [true, false]) {
    const r = applyResult(7, "timeout", null, dry);
    assert.equal(r.id, 7);
    assert.equal(r.ok, false);
    assert.equal(r.retry, true);
    assert.equal("dry_run" in r, false); // retry branch, not the dry-run probe branch
  }
});

test("applyResult driver dry-run: a content-free probe that keeps the action queued", () => {
  const r = applyResult(7, "driver", { found: true, allowed: true, verb: "archive", role: "menuitem", label: "Archive" }, true);
  assert.equal(r.ok, false);
  assert.equal(r.dry_run, true);
  assert.deepEqual(r.probe, { found: true, allowed: true, verb: "archive", role: "menuitem", label_hash: hash("Archive") });
  assert.equal("noop" in r, false);
});

test("applyResult driver live: clicked is ok, refused/mismatch/missing are misses", () => {
  assert.deepEqual(applyResult(7, "driver", { clicked: "clicked" }, false), { id: 7, ok: true, error: "" });
  assert.equal(applyResult(7, "driver", { found: true, allowed: false }, false).error, "Messages control not on allow-list");
  assert.equal(applyResult(7, "driver", { clicked: "click-failed", found: true, allowed: true }, false).error, "Messages control click failed");
  assert.equal(applyResult(7, "driver", { found: false }, false).error, "Messages control not found");
});

// ---- the inbox-truth removal floor (deleted conversations drop out; virtualised ones never do) ----

test("removalFloor: the DELETED case -- a drawn, unpinned list floors at the OLDEST row rounded up", () => {
  // Newest-first, as the web list is. The floor is the oldest drawn row ("2:14 PM") rounded UP to the
  // next minute (clock labels are minute-coarse), so a conversation deleted from ABOVE it (newer, now
  // absent) is swept while nothing at or below the oldest label is touched.
  const rows = [{ whenText: "2:50 PM" }, { whenText: "2:30 PM" }, { whenText: "2:14 PM" }];
  assert.equal(removalFloor(rows, NOW), parseWhen("2:14 PM", NOW) + 60);
});

// The next local midnight after an epoch-seconds instant -- the floor a day-coarse label must round to.
function nextLocalMidnight(epochSec) {
  const d = new Date(epochSec * 1000);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  return Math.floor(d.getTime() / 1000);
}

test("removalFloor: a day-coarse oldest row rounds UP to the next local midnight", () => {
  // A weekday/month-day/numeric-date label names a whole day, so its floor is the next midnight -- the
  // whole day (and any off-screen row sharing it) sits below the floor and is never swept.
  assert.equal(removalFloor([{ whenText: "1:00 PM" }, { whenText: "Dec 3" }], NOW), nextLocalMidnight(parseWhen("Dec 3", NOW)));
  assert.equal(removalFloor([{ whenText: "Mon" }], NOW), nextLocalMidnight(parseWhen("Mon", NOW)));
});

test("removalFloor: a day-coarse floor clears a 25-hour autumn DST day (no fixed +86400)", () => {
  // Nov 1 2026 is the US fall-back day: clocks go back, so the local day is 25 hours long. A flat +86400
  // would land an hour BEFORE the next midnight, inside Nov 1, and could leave a later same-day row above
  // the floor. The floor must be the next local midnight (Nov 2 00:00), a full 25 hours on.
  const prevTz = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    const now = new Date(2026, 10, 2, 12, 0); // Nov 2 2026, noon
    const base = parseWhen("Nov 1", now);
    const floor = removalFloor([{ whenText: "Nov 1" }], now);
    assert.equal(floor - base, 90000); // 25 hours, not 24
    assert.equal(floor, Math.floor(new Date(2026, 10, 2, 0, 0).getTime() / 1000)); // exactly next local midnight
  } finally {
    process.env.TZ = prevTz;
  }
});

test("removalFloor: a relative top row contributes no floor; the oldest absolute row still sets it", () => {
  // "2 min"/"now" at the very top (newest) parse to null and are skipped; the floor comes from the
  // oldest parseable row. The removal pass still proceeds, floored below those fresh top rows.
  const rows = [{ whenText: "now" }, { whenText: "2 min" }, { whenText: "1:00 PM" }];
  assert.equal(removalFloor(rows, NOW), parseWhen("1:00 PM", NOW) + 60);
});

test("removalFloor: a PINNED top row is EXCLUDED, not aborting -- the unpinned rows still set the floor", () => {
  // Scott pins conversations, which sit at the top out of recency order. A pin must never ANCHOR the
  // floor (it would wrongly raise it), but it must not abort the pass either: the unpinned rows below
  // still floor it. Here "2:50 PM" is pinned and ignored; the floor comes from the oldest UNPINNED row.
  const rows = [{ whenText: "2:50 PM", pinned: true }, { whenText: "2:30 PM" }, { whenText: "2:14 PM" }];
  assert.equal(removalFloor(rows, NOW), parseWhen("2:14 PM", NOW) + 60);
});

test("removalFloor: an ALL-pinned drawn block yields no floor (no recency row to anchor it)", () => {
  const rows = [{ whenText: "2:50 PM", pinned: true }, { whenText: "2:14 PM", pinned: true }];
  assert.equal(removalFloor(rows, NOW), null);
});

test("removalFloor: the VIRTUALISED/PARTIAL cases return null -- never empty a list you can't trust", () => {
  assert.equal(removalFloor([], NOW), null); // an empty (not-yet-loaded) list
  assert.equal(removalFloor(undefined, NOW), null); // defensive on a non-array
  // Every drawn row is a relative/unparseable time: there is no floor, so no removal.
  assert.equal(removalFloor([{ whenText: "2 min" }, { whenText: "now" }], NOW), null);
});

test("removalPass: pinned-on-top FIRES, floored by the unpinned rows, reason empty (the a2784 bug)", () => {
  // The regression a2785 fixes: a pin used to abort the whole pass, so with pins at the top (Scott's
  // setup) removal NEVER fired. Now the pass fires with a floor from the unpinned rows and no skip reason.
  const rows = [{ whenText: "2:50 PM", pinned: true }, { whenText: "2:30 PM" }, { whenText: "2:14 PM" }];
  const pass = removalPass(rows, false, true, NOW);
  assert.equal(pass.reason, "");
  assert.equal(pass.floor, parseWhen("2:14 PM", NOW) + 60);
});

test("removalPass: a deleted unpinned conversation falls ABOVE the floor (swept); a pin is spared", () => {
  // The floor is the oldest UNPINNED row ("2:14 PM") rounded up. A conversation at "2:40 PM" deleted in
  // Messages is newer than the floor, so absent-from-ids it is swept server-side; the pinned "2:50 PM" is
  // always drawn (always in ids) so the server never removes it even though it too sits above the floor.
  const rows = [{ whenText: "2:50 PM", pinned: true }, { whenText: "2:30 PM" }, { whenText: "2:14 PM" }];
  const floor = removalPass(rows, false, true, NOW).floor;
  assert.ok(parseWhen("2:40 PM", NOW) >= floor); // the deleted unpinned row is eligible for removal
  assert.ok(parseWhen("2:50 PM", NOW) >= floor); // the pin is above the floor too -- kept only by being seen
});

// Build a scrapeDiag options object with the removal result under test; the counts/open/host are fixed.
function diagFor(removal) {
  return scrapeDiag({ conversations: 5, rows: 7, unread: 2, failures: 0, removal, open: 1, host: "h", now: NOW });
}

test("scrapeDiag: a FIRED pass reports removalFired + a COARSE age in days, never the floor epoch", () => {
  const nowSec = Math.floor(NOW.getTime() / 1000);
  const floor = nowSec - 3 * 86400 - 100; // the oldest drawn row, ~3 days back
  const diag = diagFor({ floor: floor, reason: "" });
  assert.equal(diag.type, "messages-scrape");
  assert.equal(diag.conversations, 5);
  assert.equal(diag.rows, 7);
  assert.equal(diag.removalFired, true);
  assert.equal(diag.removalFloorAgeDays, 3); // whole days only
  assert.equal("removalFloor" in diag, false); // the exact epoch is NEVER sent -- it would time the list
});

test("scrapeDiag: a floor at or just ahead of now reports age 0, never a negative", () => {
  const nowSec = Math.floor(NOW.getTime() / 1000);
  const diag = diagFor({ floor: nowSec + 30, reason: "" }); // a rounded-up floor can sit just ahead of now
  assert.equal(diag.removalFired, true);
  assert.equal(diag.removalFloorAgeDays, 0);
});

test("scrapeDiag: a SKIPPED pass names the reason in ONE camelCase boolean key, no floor fields", () => {
  const diag = diagFor({ floor: null, reason: "top-not-drawn" });
  assert.equal(diag.removalSkipTopNotDrawn, true);
  assert.equal("removalFired" in diag, false);
  assert.equal("removalFloorAgeDays" in diag, false);
  assert.equal(diagFor({ floor: null, reason: "pinned" }).removalSkipPinned, true);
  assert.equal(diagFor({ floor: null, reason: "no-time" }).removalSkipNoTime, true);
  assert.equal(diagFor({ floor: null, reason: "truncated" }).removalSkipTruncated, true);
  assert.equal(diagFor({ floor: null, reason: "empty" }).removalSkipEmpty, true);
});

test("removalPass: each UNTRUSTWORTHY list reports its skip reason, floor null", () => {
  const rows = [{ whenText: "2:30 PM" }, { whenText: "2:14 PM" }];
  assert.deepEqual(removalPass(rows, true, true, NOW), { floor: null, reason: "truncated" }); // hit the row cap
  assert.deepEqual(removalPass(rows, false, false, NOW), { floor: null, reason: "top-not-drawn" }); // scrolled off top
  assert.deepEqual(removalPass([], false, true, NOW), { floor: null, reason: "empty" });
  assert.deepEqual(
    removalPass([{ whenText: "2:50 PM", pinned: true }, { whenText: "2:14 PM", pinned: true }], false, true, NOW),
    { floor: null, reason: "pinned" } // every drawn row is pinned -> no recency anchor
  );
  assert.deepEqual(
    removalPass([{ whenText: "2 min" }, { whenText: "now" }], false, true, NOW),
    { floor: null, reason: "no-time" } // no parseable time among the unpinned rows
  );
});

// --- a2801: exact id/direction/sender/time from the page, and phantom rejection ---

test("parseAbsWhen: a full 'Month D, YYYY at H:MM AM/PM' label parses to that exact instant", () => {
  const exp = Math.floor(new Date(2026, 11, 23, 14, 34).getTime() / 1000); // Dec 23 2026 2:34 PM local
  assert.equal(parseAbsWhen("December 23, 2026 at 2:34 PM"), exp);
  const am = Math.floor(new Date(2026, 11, 24, 5, 3).getTime() / 1000); // 5:03 AM
  assert.equal(parseAbsWhen("December 24, 2026 at 5:03 AM"), am);
  const noon = Math.floor(new Date(2026, 0, 1, 12, 0).getTime() / 1000); // 12 PM -> 12, not 24
  assert.equal(parseAbsWhen("January 1, 2026 at 12:00 PM"), noon);
  const mid = Math.floor(new Date(2026, 0, 1, 0, 0).getTime() / 1000); // 12 AM -> 0
  assert.equal(parseAbsWhen("Jan 1, 2026 at 12:00 AM"), mid);
});

test("parseAbsWhen: a non-absolute or malformed label returns null (no reference needed)", () => {
  assert.equal(parseAbsWhen(""), null);
  assert.equal(parseAbsWhen("2:34 PM"), null); // a bare clock is the relative parser's job, not this one
  assert.equal(parseAbsWhen("Dec 23"), null);
  assert.equal(parseAbsWhen("Notamonth 5, 2026 at 2:34 PM"), null);
});

test("tsOf: prefers the exact absolute time, falls back to the relative label, else null", () => {
  assert.equal(tsOf("December 23, 2026 at 2:34 PM", NOW), parseAbsWhen("December 23, 2026 at 2:34 PM"));
  assert.equal(tsOf("12/25/24", NOW), parseWhen("12/25/24", NOW)); // relative/list label
  assert.equal(tsOf("", NOW), null);
  assert.equal(tsOf("2 min ago", NOW), null); // drifting -> null, never the scrape clock
});

test("ariaWhen: pulls the exact time out of a bubble's aria-label, incoming and outgoing", () => {
  assert.equal(
    ariaWhen("Alice said: hey there. Received on December 23, 2026 at 2:34 PM. End-to-end encrypted."),
    "December 23, 2026 at 2:34 PM"
  );
  assert.equal(
    ariaWhen("You said: on my way. Sent on December 24, 2026 at 5:03 AM. Read."),
    "December 24, 2026 at 5:03 AM"
  );
});

test("ariaWhen: anchors on the date shape, so message text mentioning 'sent on' can't fool it", () => {
  const label = "Bob said: I already sent on Monday, remember?. Received on December 23, 2026 at 2:34 PM.";
  assert.equal(ariaWhen(label), "December 23, 2026 at 2:34 PM");
  assert.equal(ariaWhen("Bob said: no timestamp here."), "");
});

test("ariaSender / ariaOutgoing: read the sender name and whether it is Scott's own", () => {
  assert.equal(ariaSender("Alice Smith said: hey. Received on December 23, 2026 at 2:34 PM."), "Alice Smith");
  assert.equal(ariaSender("You said: ok. Sent on December 24, 2026 at 5:03 AM."), "You");
  assert.equal(ariaSender("no colon here"), "");
  assert.equal(ariaOutgoing("You said: ok. Sent on December 24, 2026 at 5:03 AM."), true);
  assert.equal(ariaOutgoing("Alice said: hey. Received on December 23, 2026 at 2:34 PM."), false);
});

test("reactors: reactor names out of a reaction badge's label, read-only, nobody invented (a2878)", () => {
  // The emoji is the boundary between the count and the names; the client's reaction words are stripped.
  assert.deepEqual(reactors("Reacted with 👍 by Kim Lee and Sam Ray", "👍"), ["Kim Lee", "Sam Ray"]);
  assert.deepEqual(reactors("👍 2 · Kim Lee, Sam Ray", "👍"), ["Kim Lee", "Sam Ray"]);
  // The heart's variation selector is dropped, as elsewhere.
  assert.deepEqual(reactors("❤️ Kim Lee", "❤"), ["Kim Lee"]);
  // A duplicate is kept once, in order.
  assert.deepEqual(reactors("👍 Kim Lee and Kim Lee", "👍"), ["Kim Lee"]);
  // A bare count badge names nobody, and empty in is empty out.
  assert.deepEqual(reactors("👍 2", "👍"), []);
  assert.deepEqual(reactors("", "👍"), []);
});

test("isTimeLabel: true for any time/date label, false for real text", () => {
  assert.equal(isTimeLabel("December 23, 2026 at 2:34 PM"), true);
  assert.equal(isTimeLabel("2:34 PM", NOW), true);
  assert.equal(isTimeLabel("Thu", NOW), true);
  assert.equal(isTimeLabel("Dec 23", NOW), true);
  assert.equal(isTimeLabel("now"), true);
  assert.equal(isTimeLabel("Yesterday", NOW), true);
  assert.equal(isTimeLabel("see you soon", NOW), false);
  assert.equal(isTimeLabel("", NOW), false);
});

test("messageRow: a bubble whose whole body is a time label is a phantom -> null", () => {
  assert.equal(messageRow({ cid: "c1", body: "December 23, 2026 at 2:34 PM", rawId: "mid1" }, NOW), null);
  assert.equal(messageRow({ cid: "c1", body: "2:34 PM", rawId: "mid1" }, NOW), null);
  assert.equal(messageRow({ cid: "c1", body: "Thu", rawId: "mid1" }, NOW), null);
});

test("messageRow: the exact aria time becomes ts; the id is the stable msg-id regardless of body/index", () => {
  const exp = parseAbsWhen("December 23, 2026 at 2:34 PM");
  const row = messageRow(
    { cid: "c1", body: "hey there", outgoing: false, convName: "Alice", sender: "Alice",
      rawId: "MID_STABLE", whenText: "December 23, 2026 at 2:34 PM" },
    NOW
  );
  assert.equal(row.ts, exp);
  assert.equal(row.date, "December 23, 2026 at 2:34 PM");
  // The id is seeded on the stable msg-id, so a different body/index yields the SAME id (re-scrape updates in place).
  const same = messageRow({ cid: "c1", body: "totally different", index: 9, rawId: "MID_STABLE" }, NOW);
  assert.equal(same.source_message_id, row.source_message_id);
});

test("messageRow: incoming uses the aria sender (names a group member), outgoing is me", () => {
  const inc = messageRow(
    { cid: "c1", body: "hi all", outgoing: false, convName: "Weekend Trip", sender: "Dana", rawId: "m1" },
    NOW
  );
  assert.equal(inc.from_name, "Dana"); // the actual sender, not the conversation name
  assert.equal(inc.from_address, "");
  const out = messageRow(
    { cid: "c1", body: "running late", outgoing: true, convName: "Weekend Trip", rawId: "m2" },
    NOW
  );
  assert.equal(out.from_name, "me");
  assert.equal(out.from_address, "self");
  assert.equal(out.to, "Weekend Trip");
});

test("scrapeDiag: carries the counts-only open-thread bubble numbers when given them", () => {
  const diag = scrapeDiag({
    conversations: 20, rows: 35, unread: 0, failures: 0,
    removal: { floor: null, reason: "no-time" },
    bubbles: { seen: 15, text: 15, withId: 15, timed: 15, skippedNoText: 0, skippedTimeOnly: 2 },
    open: 1, host: "messages.google.com", now: NOW,
  });
  assert.equal(diag.bubblesSeen, 15);
  assert.equal(diag.bubblesWithId, 15);
  assert.equal(diag.bubblesTimed, 15);
  assert.equal(diag.bubblesSkippedTimeOnly, 2);
  assert.equal(diag.bubblesSkippedNoText, 0);
});

// --- a2801 follow-up: relative age labels resolve to a ts but never drift the list id ---

test("parseAge: Now/N min/N hr resolve against nowDate, rounded to the unit; junk is null", () => {
  assert.equal(parseAge("Now", NOW), Math.floor(new Date(2026, 11, 28, 12, 0).getTime() / 1000));
  assert.equal(parseAge("just now", NOW), Math.floor(new Date(2026, 11, 28, 12, 0).getTime() / 1000));
  assert.equal(parseAge("5 min", NOW), Math.floor(new Date(2026, 11, 28, 11, 55).getTime() / 1000));
  assert.equal(parseAge("59 minutes", NOW), Math.floor(new Date(2026, 11, 28, 11, 1).getTime() / 1000));
  assert.equal(parseAge("2 hr", NOW), Math.floor(new Date(2026, 11, 28, 10, 0).getTime() / 1000));
  assert.equal(parseAge("1 hour", NOW), Math.floor(new Date(2026, 11, 28, 11, 0).getTime() / 1000));
  assert.equal(parseAge("", NOW), null);
  assert.equal(parseAge("2 min ago", NOW), null); // spelled "ago" is not the list shape
  assert.equal(parseAge("garbage", NOW), null);
});

test("tsOf: an age resolves to a ts; isTimeLabel treats an age as a label", () => {
  assert.equal(tsOf("5 min", NOW), parseAge("5 min", NOW));
  assert.equal(tsOf("Now", NOW), parseAge("Now", NOW));
  assert.equal(isTimeLabel("5 min", NOW), true);
  assert.equal(isTimeLabel("Now", NOW), true);
  assert.equal(isTimeLabel("2 hr", NOW), true);
});

test("listRow: an age gives the row a ts but never the id (so a drifting label never resurrects)", () => {
  const early = new Date(2026, 11, 28, 12, 0);
  const later = new Date(2026, 11, 28, 12, 7); // 7 min on, the same message now labelled "12 min"
  const a = listRow({ cid: "c1", name: "Alice", snippet: "hi", whenText: "5 min" }, early);
  const b = listRow({ cid: "c1", name: "Alice", snippet: "hi", whenText: "12 min" }, later);
  assert.equal(a.source_message_id, b.source_message_id); // id is seeded on the absolute parse -> stable
  assert.ok(typeof a.ts === "number"); // the age still gives it an order
  assert.equal(a.ts, b.ts); // and both point to the SAME real instant (11:55), not the scrape moment
});

// --- a2801 gatehouse: the weekday label must be exact, not any word that starts like a day ---

test("parseWhen: real words that merely start like a weekday are NOT dates", () => {
  for (const w of ["Sunny", "Monster", "Wedding", "Satisfied", "Mondays", "Thursday!", "Friday night"]) {
    assert.equal(parseWhen(w, NOW), null, w);
    assert.equal(isTimeLabel(w, NOW), false, w);
  }
});

test("parseWhen: exact weekday names (full/abbrev, optional clock) still parse to a past day", () => {
  for (const w of ["Thu", "Thursday", "Mon", "Sunday"]) {
    const r = parseWhen(w, NOW);
    assert.equal(typeof r, "number", w);
    assert.ok(r <= Math.floor(NOW.getTime() / 1000), w);
    assert.equal(isTimeLabel(w, NOW), true, w);
  }
  // A weekday followed by a clock lands on that day at that time.
  const wt = parseWhen("Thu 2:34 PM", NOW);
  assert.equal(typeof wt, "number");
});

// --- which conversation is really open (a2819) ---
const A = { cid: "a", name: "Alex", group: false };
const B = { cid: "b", name: "Sam", group: false };
// The pane after each [cid, ids] step, one second apart.
const paneAfter = (...steps) => steps.reduce((pane, [cid, ids], i) => paneNote(pane, cid, ids, i * 1000), null);
const prove = (over) => p(Object.assign({ row: B, selected: ["b"], pane: paneAfter(["b", ["m9"]]), proven: null, composer: "", now: 99000 }, over));
const TO_SAM = "Type an RCS message to Sam";

test("proven: the address's conversation is selected and its pane has settled", () => {
  assert.deepEqual(prove({}), { cid: "b", name: "Sam", group: false, reason: "" });
  assert.equal(prove({ composer: TO_SAM }).cid, "b");
  const number = { cid: "b", name: "\u202a+1 555\u202c", group: false };
  assert.equal(prove({ row: number, composer: "Type an SMS message to +1\u00a0555" }).cid, "b");
});

test("proven in a background tab: the old row stays selected, but the compose box names this person", () => {
  assert.equal(prove({ selected: ["a"], composer: TO_SAM }).cid, "b");
  assert.equal(prove({ selected: ["a"] }).reason, "unconfirmed");
  // Two people called Sam: the name alone can't say which.
  const row = Object.assign({ shared: true }, B);
  assert.equal(prove({ row, selected: ["a"], composer: TO_SAM }).reason, "unconfirmed");
  assert.equal(prove({ row, composer: TO_SAM }).cid, "b");
});

test("mid-switch states harvest nothing", () => {
  assert.equal(prove({ selected: ["a", "b"] }).reason, "unconfirmed");
  assert.equal(prove({ selected: [] }).reason, "unconfirmed");
  assert.equal(prove({ row: null }).reason, "not-listed");
  assert.equal(prove({ pane: paneAfter(["", []]) }).reason, "nothing-open");
  assert.equal(prove({ now: 400 }).reason, "settling");
  assert.equal(prove({ composer: "Type an RCS message to Alex" }).reason, "composer-mismatch");
  // The address moved on but the previous person's bubbles are still drawn, however long that lasts.
  assert.equal(prove({ pane: paneAfter(["a", ["m1", "m2"]], ["b", ["m1", "m2"]]), composer: TO_SAM }).reason, "previous-bubbles");
});

test("proven: a quick there-and-back whose bubbles never changed is still that conversation's", () => {
  const pane = paneAfter(["a", ["m1"]], ["b", ["m1"]], ["a", ["m1"]]);
  assert.equal(prove({ row: A, selected: ["a"], pane }).reason, "previous-bubbles");
  assert.equal(prove({ row: A, selected: ["a"], pane, proven: { cid: "a", ids: ["m1"] } }).cid, "a");
});

test("a group's compose box may name it differently, so it never vetoes, and never proves by a wrong name", () => {
  const row = { cid: "b", name: "Sam, Alex", group: true };
  const composer = "Type an RCS message to group";
  assert.equal(prove({ row, composer }).group, true);
  assert.equal(prove({ row, composer, selected: ["a"] }).reason, "unconfirmed");
});

test("places: a text's place counts from the start of its minute, and is unknown while the minute may be cut off", () => {
  const run = (whole, minutes) => minutes.map(places(whole));
  assert.deepEqual(run(false, ["1", "1", "2", "2", "3"]), [0, 0, 1, 2, 1]);
  assert.deepEqual(run(true, ["1", "1", "2"]), [1, 2, 1]);
  assert.deepEqual(run(false, ["", "1", "2", "1", "2"]), [0, 0, 1, 0, 2], "one that came late, back in its minute");
  assert.equal(run(true, Array(1200).fill("1")).pop(), 999, "never into the next second");
});

// --- the history walk (a2819) ---
function walkEnv(over) {
  const log = [];
  const env = Object.assign({
    at: "home", log,
    busy: () => false,
    wanted: () => false,
    provenCid: () => env.at,
    open: (cid) => { log.push("open " + cid); env.at = cid; return Promise.resolve(); },
    harvest: (cid) => { log.push("harvest " + cid); return Promise.resolve(true); },
    drawing: () => Promise.resolve(true),
    older: () => Promise.resolve("end"),
    saveMarks: () => Promise.resolve(),
    isUnread: () => false,
    settle: () => { log.push("settle"); return Promise.resolve(); },
    noneOpen: () => env.at === "",
    leave: () => { log.push("leave"); env.at = ""; return Promise.resolve(); },
  }, over);
  return env;
}
const CONVS = [
  { cid: "a", latest: "1", unread: false },
  { cid: "b", latest: "2", unread: true },
  { cid: "c", latest: "3", unread: false },
];

test("walk: opens nothing when Scott is there, or when his place can't be proven", async () => {
  for (const over of [{ busy: () => true }, { provenCid: () => "" }, { at: "", noneOpen: () => false }]) {
    const env = walkEnv(over);
    await walkHistory(env, CONVS, {}, {});
    assert.deepEqual(env.log, []);
  }
});

test("walk: opens each read conversation one at a time and never an unread one, then returns", async () => {
  const env = walkEnv();
  const marks = {};
  assert.deepEqual(await walkHistory(env, CONVS, marks, {}), { opened: 2, olderPages: 0, leftUnread: 1, unproven: 0, unsaved: 0, waiting: 0 });
  assert.deepEqual(env.log, ["a", "c"].flatMap((c) => ["open " + c, "harvest " + c, "settle"]).concat("open home"));
  assert.deepEqual(marks, { a: "1", c: "3" });
});

test("walk: with no conversation open it still collects, and ends with none open, even after a failure", async () => {
  const env = walkEnv({ at: "" });
  assert.equal((await walkHistory(env, CONVS, {}, {})).opened, 2);
  assert.deepEqual(env.log, ["a", "c"].flatMap((c) => ["open " + c, "harvest " + c, "settle"]).concat("leave"));
  assert.equal(env.at, "");
  await walkHistory(env, [CONVS[1]], {}, {}); // only an unread one: nothing was opened, so there is nothing to leave
  assert.equal(env.log.filter((step) => step === "leave").length, 1);
  const broken = walkEnv({ at: "", harvest: () => Promise.reject(new Error("harvest broke")) });
  await assert.rejects(walkHistory(broken, CONVS, {}, {}), /harvest broke/);
  assert.deepEqual(broken.log, ["open a", "leave"]);
});

test("walk: an unread conversation is collected on the next pass after Scott reads it", async () => {
  const env = walkEnv();
  const marks = { a: "1", c: "3" };
  const finished = { ...marks };
  await walkHistory(env, CONVS, marks, finished);
  assert.deepEqual(env.log, []);
  await walkHistory(env, CONVS.map((c) => Object.assign({}, c, { unread: false })), marks, finished);
  assert.deepEqual(env.log, ["open b", "harvest b", "settle", "open home"]);
});

test("walk: a conversation the page can't prove is never harvested or marked", async () => {
  const env = walkEnv({ open: (cid) => { env.log.push("open " + cid); return Promise.resolve(); } });
  const marks = {};
  assert.equal((await walkHistory(env, CONVS, marks, {})).unproven, 1);
  assert.deepEqual(env.log.filter((step) => step.startsWith("open")), ["open a", "open home"]); // and goes no further
  assert.deepEqual(marks, {});
  assert.ok(!env.log.includes("harvest a"));
});

test("walk: stops without moving the page once Scott comes back", async () => {
  let here = false;
  const env = walkEnv({ busy: () => here, harvest: () => { here = true; return Promise.resolve(true); } });
  await walkHistory(env, CONVS, {}, {});
  assert.deepEqual(env.log, ["open a", "settle"]);
});

test("walk: a failure returns to where Scott was and reports the original error", async () => {
  const boom = () => Promise.reject(new Error("harvest broke"));
  const env = walkEnv({ harvest: boom });
  const marks = {};
  await assert.rejects(walkHistory(env, CONVS, marks, {}), /harvest broke/);
  assert.deepEqual(env.log, ["open a", "open home"]);
  assert.deepEqual(marks, {});
  // Going back fails too: the first error still wins.
  const lost = walkEnv({ harvest: boom });
  const { open } = lost;
  lost.open = (cid) => (cid === "home" ? Promise.reject(new Error("no way back")) : open(cid));
  await assert.rejects(walkHistory(lost, CONVS, {}, {}), /harvest broke/);
});

test("walk: a failure while Scott is using the tab never moves his page", async () => {
  let here = false;
  const env = walkEnv({ busy: () => here, harvest: () => { here = true; return Promise.reject(new Error("harvest broke")); } });
  await assert.rejects(walkHistory(env, CONVS, {}, {}), /harvest broke/);
  assert.deepEqual(env.log, ["open a"]);
});

test("walk: opens at most five conversations a pass, then goes back", async () => {
  const env = walkEnv();
  const many = Array.from({ length: 8 }, (_, i) => ({ cid: "c" + i, latest: "x", unread: false }));
  assert.equal((await walkHistory(env, many, {}, {})).opened, 5);
  assert.deepEqual(env.log.filter((step) => step.startsWith("open")), ["open c0", "open c1", "open c2", "open c3", "open c4", "open home"]);
});

test("walk: a conversation that won't open is not harvested or marked, and the error is reported", async () => {
  const env = walkEnv();
  const { open } = env;
  env.open = (cid) => (cid === "a" ? Promise.reject(new Error("no such row")) : open(cid));
  const marks = {};
  await assert.rejects(walkHistory(env, CONVS, marks, {}), /no such row/);
  assert.deepEqual(env.log, ["open home"]);
  assert.deepEqual(marks, {});
});

test("walk: a text arriving mid-pass keeps its conversation, and the starting one, unopened", async () => {
  const env = walkEnv({ isUnread: (cid) => cid === "c" || cid === "home" });
  assert.deepEqual(await walkHistory(env, CONVS, {}, {}), { opened: 1, olderPages: 0, leftUnread: 2, unproven: 0, unsaved: 0, waiting: 0 });
  assert.deepEqual(env.log, ["open a", "harvest a", "settle", "leave"]); // nor is the last one left open
});

test("scrapeDiag: an unproven open conversation says why, as a key", () => {
  assert.equal(scrapeDiag({ unproven: "previous-bubbles" }).openSkipPreviousBubbles, true);
});

test("messageRow: a bubble the page gave no id is marked weak, one with an id is not", () => {
  assert.match(messageRow({ cid: "c", body: "ok", index: 0 }, NOW).source_message_id, /^Mc_~/);
  assert.doesNotMatch(messageRow({ cid: "c", body: "ok", rawId: "x=y" }, NOW).source_message_id, /~/);
});

test("walk: a conversation Bento didn't store is not marked, and nothing more is opened", async () => {
  const env = walkEnv({ harvest: (cid) => Promise.resolve(cid !== "a") });
  const marks = {};
  assert.deepEqual(await walkHistory(env, CONVS, marks, {}), { opened: 1, olderPages: 0, leftUnread: 1, unproven: 0, unsaved: 1, waiting: 0 });
  assert.deepEqual(marks, {});
});

test("messageRow: a collected bubble carries no unread flag, so history can't arrive unread", () => {
  assert.equal("unread" in messageRow({ cid: "c", body: "hi", rawId: "x" }, NOW), false);
});

test("walk: pages back through older history, storing each page, and marks only a finished conversation", async () => {
  let pages = 0;
  const env = walkEnv({ older: () => { env.log.push("older"); return Promise.resolve(pages-- > 0 ? "page" : "end"); } });
  const one = [CONVS[0]];
  pages = 2;
  let marks = {};
  assert.equal((await walkHistory(env, one, marks, {})).olderPages, 2);
  assert.deepEqual(env.log, ["open a", "harvest a", "older", "harvest a", "older", "harvest a", "older", "settle", "open home"]);
  assert.deepEqual(marks, { a: "1" });
  pages = 1000; // endless history: stops at the cap
  assert.equal((await walkHistory(env, one, marks = {}, {})).olderPages, 10);
  // Scott comes back part-way: no more scrolling, and it is not marked finished.
  let here = false;
  const cut = walkEnv({ busy: () => here, older: () => { here = true; return Promise.resolve("page"); } });
  const finished = {};
  await walkHistory(cut, one, marks = {}, finished);
  assert.deepEqual([marks, finished], [{ a: "1" }, {}]);
});

test("walk: older pages wait for a drawn window; new texts don't, and come first", async () => {
  let drawn = false;
  const env = walkEnv({ drawing: () => Promise.resolve(drawn), older: (cid) => { env.log.push("older " + cid); return Promise.resolve("end"); } });
  const opens = () => env.log.splice(0).filter((step) => /^(open|older) (?!home)/.test(step));
  const convs = ["a", "b", "c"].map((cid) => ({ cid, latest: "1", unread: false }));
  const marks = { a: "1", b: "1" };
  const finished = {};
  assert.equal((await walkHistory(env, convs, marks, finished)).waiting, 3);
  assert.deepEqual(opens(), ["open c"]); // only the one with something new
  await walkHistory(env, convs, marks, finished);
  assert.deepEqual(opens(), [], "covered, with nothing new, opens nothing");
  drawn = true;
  convs[2].latest = "2"; // a new text while it was covered
  await walkHistory(env, convs, marks, finished);
  assert.deepEqual(opens(), ["open c", "older c", "open a", "older a", "open b", "older b"]);
  assert.deepEqual(finished, { a: "1", b: "1", c: "2" });
  await walkHistory(env, convs, marks, finished);
  assert.deepEqual(opens(), []);
});

test("walk: covered part-way, a conversation stays unfinished and only new texts are still collected", async () => {
  const env = walkEnv({ older: () => Promise.resolve("covered") });
  const convs = [{ cid: "a", latest: "1" }, { cid: "b", latest: "1" }, { cid: "c", latest: "1" }];
  const marks = { b: "1", c: "1" };
  const finished = {};
  assert.equal((await walkHistory(env, convs, marks, finished)).waiting, 3);
  assert.deepEqual(env.log.filter((step) => step.startsWith("open")), ["open a", "open home"]);
  assert.deepEqual([marks.a, finished], ["1", {}]);
});

test("walk: the conversation he is already in is collected where it is, and nothing is opened", async () => {
  const env = walkEnv();
  const marks = {};
  await walkHistory(env, [{ cid: "home", latest: "9", unread: false }], marks, {});
  assert.deepEqual(env.log, ["harvest home", "settle"]);
  assert.deepEqual(marks, { home: "9" });
});

test("fileBytes: a size as the page writes it, in bytes; anything else is unknown (a2982)", () => {
  assert.deepEqual(["53 B", " 1.2 KB ", "1,5 MB", "1 gb", "", "B", "plan 2 B.txt"].map(fileBytes), [53, 1229, 1572864, 1073741824, 0, 0, 0]);
});

test("mediaLabel: a bubble with no words says what it holds; a wordless or text-only one holds nothing", () => {
  assert.equal(mediaLabel(["DIV", "MWS-IMAGE-MESSAGE-PART", "IMG"]), "Photo");
  assert.match(mediaLabel(["MWS-HOLOGRAM-MESSAGE-PART"]), /^Attachment/);
  assert.match(mediaLabel(["MWS-MESSAGE-PART-ROUTER", "MWS-AWAITING-DOWNLOAD-PART"]), /^Picture message, not downloaded/);
  assert.equal(mediaLabel(["DIV", "MWS-TEXT-MESSAGE-PART", "MWS-MESSAGE-PART-ROUTER"]), "");
});
