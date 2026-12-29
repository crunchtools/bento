"use strict";

// Unit tests for the pure (DOM-free) exports of messenger-content.js. The content script's browser
// wiring (the IIFE) is skipped under node (no window), so only the module-scope helpers and row
// builders run here. The implementation is the source of truth. Mirrors tests/js/messages.test.js,
// adapted to the READ-ONLY Messenger source: no archive/read mirror and no photos, so there is no
// mediaId/notReadyResults/actionKind -- but firstLineOf/toSnippet are exported and covered here.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  hash,
  convIdFromHref,
  parseWhen,
  isSelfConversation,
  removalFloor,
  removalPass,
  scrapeDiag,
  firstLineOf,
  toSnippet,
  listRow,
  messageRow,
  collect,
  MESSENGER_ACCOUNT,
} = require("../../extension/chrome/messenger-content.js");

// A fixed "now" for every time-sensitive assertion: Mon Dec 28 2026, 12:00 local.
const NOW = new Date(2026, 11, 28, 12, 0);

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

test("convIdFromHref: extracts <id> from a '/t/<id>/' Messenger URL", () => {
  assert.equal(convIdFromHref("https://www.messenger.com/t/1234567890/"), "1234567890");
  assert.equal(convIdFromHref("/t/alice.vanity"), "alice.vanity");
});

test("convIdFromHref: extracts <id> from an '/e2ee/t/<id>' (encrypted) URL", () => {
  assert.equal(convIdFromHref("https://www.messenger.com/e2ee/t/9988776655"), "9988776655");
  assert.equal(convIdFromHref("/e2ee/t/abc123/"), "abc123");
});

test("convIdFromHref: stops at ?/#/trailing slash", () => {
  assert.equal(convIdFromHref("/t/qq11?foo=1"), "qq11");
  assert.equal(convIdFromHref("/t/qq11#frag"), "qq11");
  assert.equal(convIdFromHref("/t/qq11/"), "qq11");
});

test("convIdFromHref: returns '' when there is no match", () => {
  assert.equal(convIdFromHref("https://www.messenger.com/"), "");
  assert.equal(convIdFromHref("/marketplace/"), "");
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

// ---- the content helpers (firstLineOf / toSnippet) ---------------------------------------------

test("firstLineOf: the first non-blank line, whitespace-collapsed", () => {
  assert.equal(firstLineOf("hello world"), "hello world");
  assert.equal(firstLineOf("\n\n  first \n second"), "first"); // skips leading blanks, collapses spaces
  assert.equal(firstLineOf("   line one\nline two"), "line one");
  assert.equal(firstLineOf(""), "");
  assert.equal(firstLineOf("   \n  \n"), ""); // all blank -> ""
  assert.equal(firstLineOf(undefined), "");
});

test("firstLineOf: a very long first line is truncated", () => {
  const long = "x".repeat(500);
  assert.equal(firstLineOf(long).length, 200);
});

test("toSnippet: whitespace-collapsed and length-capped", () => {
  assert.equal(toSnippet("  hi   there \n you "), "hi there you");
  assert.equal(toSnippet(""), "");
  assert.equal(toSnippet(undefined), "");
  assert.equal(toSnippet("y".repeat(500)).length, 200); // capped at the snippet length
});

// ---- list rows --------------------------------------------------------------------------------

test("listRow: returns null without a cid", () => {
  assert.equal(listRow({ cid: "", name: "A", snippet: "hi" }, NOW), null);
  assert.equal(listRow({ name: "A", snippet: "hi" }, NOW), null);
});

test("listRow: shape, source 'messenger', chip, unread, and a colon-free 'L' id", () => {
  const row = listRow({ cid: "c1", name: "Alice", snippet: "see you soon", group: false, unread: true, whenText: "" }, NOW);
  assert.equal(row.source, "messenger");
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
  assert.equal(own.to, "Alice");               // a "You:" row is from me, sent TO the contact

  // The id is seeded on the RAW name + UNSTRIPPED snippet (what it was before this fix), so an
  // already-stored row upserts in place. Proof: it is NOT the id the stripped text would mint.
  const stripped = listRow({ cid: "c1", name: "Alice", snippet: "see you soon", whenText: "" }, NOW);
  assert.notEqual(own.source_message_id, stripped.source_message_id);
});

test("listRow: a non-'You:' preview keeps the contact as sender and is untouched", () => {
  const row = listRow({ cid: "c1", name: "Alice", snippet: "see you soon", whenText: "" }, NOW);
  assert.equal(row.from_name, "Alice");
  assert.equal(row.from_address, "");
  assert.equal(row.snippet, "see you soon");
  assert.equal(row.to, "me"); // an incoming preview is from the contact, sent TO me

  // "You" not immediately followed by a colon + whitespace must never trigger the rule.
  const youish = listRow({ cid: "c1", name: "Bob", snippet: "You should see this", whenText: "" }, NOW);
  assert.equal(youish.from_name, "Bob");
  assert.equal(youish.from_address, "");
  assert.equal(youish.snippet, "You should see this");
});

test("listRow: to names the other party for both directions", () => {
  const own = listRow({ cid: "c1", name: "Alice", snippet: "You: see you soon", whenText: "2:47 PM" }, NOW);
  assert.equal(own.from_name, "me");
  assert.equal(own.to, "Alice"); // self row -> the OTHER party is the recipient

  const inc = listRow({ cid: "c1", name: "Alice", snippet: "see you soon", whenText: "2:47 PM" }, NOW);
  assert.equal(inc.from_name, "Alice");
  assert.equal(inc.to, "me"); // incoming row -> sent to me; the contact is the sender
});

test("listRow: ts present for an absolute whenText, absent for a drifting/empty one", () => {
  const abs = listRow({ cid: "c1", snippet: "hi", whenText: "12/25/24" }, NOW);
  assert.equal(typeof abs.ts, "number");

  const drift = listRow({ cid: "c1", snippet: "hi", whenText: "2 min ago" }, NOW);
  assert.equal(drift.ts, undefined);

  const empty = listRow({ cid: "c1", snippet: "hi", whenText: "" }, NOW);
  assert.equal(empty.ts, undefined);
});

// The resurrection-safety contract for the list-row id.
test("listRow id: a drifting RELATIVE time label keeps the same id (no false resurrection)", () => {
  const a = listRow({ cid: "c1", name: "Alex", snippet: "see you", whenText: "2 min ago" }, NOW);
  const b = listRow({ cid: "c1", name: "Alex", snippet: "see you", whenText: "5 min ago" }, NOW);
  // relative labels parse to null, so neither contributes to the id -> stable across the drift
  assert.equal(a.source_message_id, b.source_message_id);
});

test("listRow id: a changed snippet changes the id (a new message resurfaces)", () => {
  const a = listRow({ cid: "c1", name: "Alex", snippet: "see you", whenText: "2:47 PM" }, NOW);
  const b = listRow({ cid: "c1", name: "Alex", snippet: "running late", whenText: "2:47 PM" }, NOW);
  assert.notEqual(a.source_message_id, b.source_message_id);
});

test("listRow id: a repeated identical text at a new ABSOLUTE time changes the id", () => {
  // Two "ok" replies, same sender+snippet, different clock times -> different id, so the second
  // resurfaces an archived conversation (the parsed absolute time is the discriminator).
  const a = listRow({ cid: "c1", name: "Alex", snippet: "ok", whenText: "2:47 PM" }, NOW);
  const b = listRow({ cid: "c1", name: "Alex", snippet: "ok", whenText: "2:48 PM" }, NOW);
  assert.notEqual(a.source_message_id, b.source_message_id);
});

// ---- message rows (open conversation) ----------------------------------------------------------

test("messageRow: returns null for an empty body or empty cid", () => {
  assert.equal(messageRow({ cid: "c1", body: "" }, NOW), null);
  assert.equal(messageRow({ cid: "", body: "hey" }, NOW), null);
});

test("messageRow: outgoing is self/me, incoming carries the conv name", () => {
  const out = messageRow({ cid: "c1", body: "hey", outgoing: true, convName: "Bob", rawId: "r1" }, NOW);
  assert.equal(out.source, "messenger");
  assert.equal(out.from_address, "self");
  assert.equal(out.from_name, "me");

  const inc = messageRow({ cid: "c1", body: "hey", outgoing: false, convName: "Bob", rawId: "r1" }, NOW);
  assert.equal(inc.from_address, "");
  assert.equal(inc.from_name, "Bob");
});

test("messageRow: an outgoing bubble names the contact as recipient, incoming carries none", () => {
  const out = messageRow({ cid: "c1", body: "hey", outgoing: true, convName: "Bob", rawId: "r1" }, NOW);
  assert.equal(out.to, "Bob"); // from me -> sent to the contact

  const inc = messageRow({ cid: "c1", body: "hi", outgoing: false, convName: "Bob", rawId: "r2" }, NOW);
  assert.equal(inc.to, ""); // from the contact (from_name) -> no to-line needed
});

// A note-to-self chat (Messenger marks the self-thread with a "(You)" suffix, and its built-in self-chat
// is titled "Note to self") must emit `to: "me"` so the server marks it self-addressed and keeps it in
// the inbox; an ordinary contact chat must NOT (a2813).
test("isSelfConversation: a '(You)' suffix or 'Note to self' matches, a contact does not", () => {
  assert.equal(isSelfConversation("Scott McCarty (You)"), true);
  assert.equal(isSelfConversation("note to self"), true); // case-insensitive
  assert.equal(isSelfConversation("Alice"), false);
  assert.equal(isSelfConversation("You and Alice"), false);
  assert.equal(isSelfConversation(""), false);
});

test("listRow: a self-chat ('(You)') self preview is addressed to 'me', a contact's is not", () => {
  const self = listRow({ cid: "c1", name: "Scott McCarty (You)", snippet: "You: note", whenText: "2:47 PM" }, NOW);
  assert.equal(self.from_address, "self");
  assert.equal(self.to, "me"); // self-chat -> recipient is me, not the "(You)" name

  const contact = listRow({ cid: "c2", name: "Alice", snippet: "You: see you soon", whenText: "2:47 PM" }, NOW);
  assert.equal(contact.from_address, "self");
  assert.equal(contact.to, "Alice"); // ordinary outgoing preview to a contact is unchanged
});

test("messageRow: an outgoing bubble in a self-chat ('(You)') is addressed to 'me'", () => {
  const self = messageRow({ cid: "c1", body: "note", outgoing: true, convName: "Scott McCarty (You)", rawId: "r1" }, NOW);
  assert.equal(self.from_address, "self");
  assert.equal(self.to, "me"); // self-chat -> recipient is me

  const contact = messageRow({ cid: "c2", body: "hey", outgoing: true, convName: "Bob", rawId: "r2" }, NOW);
  assert.equal(contact.to, "Bob"); // ordinary outgoing bubble to a contact is unchanged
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

test("MESSENGER_ACCOUNT is the single fixed 'messenger' account", () => {
  assert.equal(MESSENGER_ACCOUNT, "messenger");
});

// ---- collect ----------------------------------------------------------------------------------

test("collect: pushes good rows, counts the throwers, and never aborts the scrape", () => {
  const out = [];
  const fails = collect(
    4,
    (i) => {
      if (i === 1) throw new Error("malformed row");
      if (i === 2) return null; // skipped (e.g. a divider/system row)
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

// ---- the inbox-truth removal floor (deleted conversations drop out; virtualised ones never do) ----

test("removalFloor: the DELETED case -- a drawn, unpinned list floors at the OLDEST row rounded up", () => {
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
  assert.equal(removalFloor([{ whenText: "1:00 PM" }, { whenText: "Dec 3" }], NOW), nextLocalMidnight(parseWhen("Dec 3", NOW)));
  assert.equal(removalFloor([{ whenText: "Mon" }], NOW), nextLocalMidnight(parseWhen("Mon", NOW)));
});

test("removalFloor: a day-coarse floor clears a 25-hour autumn DST day (no fixed +86400)", () => {
  // Nov 1 2026 is the US fall-back day: clocks go back, so the local day is 25 hours long. A flat +86400
  // would land an hour BEFORE the next midnight, inside Nov 1. The floor must be the next local midnight.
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
  const rows = [{ whenText: "now" }, { whenText: "2 min" }, { whenText: "1:00 PM" }];
  assert.equal(removalFloor(rows, NOW), parseWhen("1:00 PM", NOW) + 60);
});

test("removalFloor: a PINNED top row is EXCLUDED, not aborting -- the unpinned rows still set the floor", () => {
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
  assert.equal(removalFloor([{ whenText: "2 min" }, { whenText: "now" }], NOW), null);
});

// ---- the removal pass (DOM gates + floor + skip reason) ----------------------------------------

test("removalPass: a drawn, unpinned list FIRES with a floor and an empty reason", () => {
  const rows = [{ whenText: "2:50 PM" }, { whenText: "2:30 PM" }, { whenText: "2:14 PM" }];
  const pass = removalPass(rows, false, true, NOW);
  assert.equal(pass.reason, "");
  assert.equal(pass.floor, parseWhen("2:14 PM", NOW) + 60);
});

test("removalPass: pinned-on-top FIRES, floored by the unpinned rows, reason empty", () => {
  const rows = [{ whenText: "2:50 PM", pinned: true }, { whenText: "2:30 PM" }, { whenText: "2:14 PM" }];
  const pass = removalPass(rows, false, true, NOW);
  assert.equal(pass.reason, "");
  assert.equal(pass.floor, parseWhen("2:14 PM", NOW) + 60);
});

test("removalPass: a deleted unpinned conversation falls ABOVE the floor (swept); a pin is spared", () => {
  const rows = [{ whenText: "2:50 PM", pinned: true }, { whenText: "2:30 PM" }, { whenText: "2:14 PM" }];
  const floor = removalPass(rows, false, true, NOW).floor;
  assert.ok(parseWhen("2:40 PM", NOW) >= floor); // the deleted unpinned row is eligible for removal
  assert.ok(parseWhen("2:50 PM", NOW) >= floor); // the pin is above the floor too -- kept only by being seen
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

// ---- the counts-only diagnostic ----------------------------------------------------------------

// Build a scrapeDiag options object with the removal result under test; the counts/open/host are fixed.
function diagFor(removal) {
  return scrapeDiag({ conversations: 5, rows: 7, unread: 2, failures: 0, removal, open: 1, host: "h", now: NOW });
}

test("scrapeDiag: type is 'messenger-scrape' and the counts/open/host ride through", () => {
  const diag = diagFor({ floor: null, reason: "empty" });
  assert.equal(diag.type, "messenger-scrape");
  assert.equal(diag.conversations, 5);
  assert.equal(diag.rows, 7);
  assert.equal(diag.unread, 2);
  assert.equal(diag.failures, 0);
  assert.equal(diag.open, 1);
  assert.equal(diag.host, "h");
});

test("scrapeDiag: a FIRED pass reports removalFired + a COARSE age in days, never the floor epoch", () => {
  const nowSec = Math.floor(NOW.getTime() / 1000);
  const floor = nowSec - 3 * 86400 - 100; // the oldest drawn row, ~3 days back
  const diag = diagFor({ floor: floor, reason: "" });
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
