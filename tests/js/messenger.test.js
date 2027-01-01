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
  mediaId,
  convIdFromHref,
  hrefIsE2ee,
  parseWhen,
  parseAge,
  tsOf,
  parseAriaLabel,
  parseConvHeader,
  namesAgree,
  proveOpenThread,
  hrefIsNavTrap,
  isChatListAnchor,
  logName,
  isUnreadLabel,
  words,
  sameMessage,
  isPlaceholderName,
  sanitizeNameList,
  parseDay,
  parseAriaTime,
  isTimeLabel,
  pickText,
  cleanName,
  subjectOf,
  toSnippet,
  isSearchSummary,
  removalFloor,
  removalPass,
  scrapeDiag,
  listRow,
  messageRow,
  collect,
  walkBack,
  listWalk,
  backfill,
  actionControl,
  reportTaken,
  reactionItem,
  parseReactions,
  reactionSig,
  readReactorDialog,
  attachReactors,
  isPending,
  supersededId,
  shareUrl,
  readMedia,
  REACTIONS,
  requestClass,
  isLeftGroupRow,
  MESSENGER_ACCOUNT,
} = require("../../extension/chrome/messenger-content.js");

// A fake VIRTUALIZED log for the walk-back: each scrollUp()+settle() grows scrollHeight by `perPage`
// until `pagesAvailable` older pages are exhausted (after which scrollHeight is flat -> top of history).
// The article COUNT stays fixed (older bubbles recycle out), so progress is read from scrollHeight; every
// step calls harvest(). `oldest` is the oldest visible epoch, decremented each page so a floor can stop it.
function fakeLog(opts) {
  opts = opts || {};
  var s = {
    top: opts.startTop === undefined ? 500 : opts.startTop,
    height: opts.startHeight === undefined ? 1000 : opts.startHeight,
    pagesLeft: opts.pagesAvailable === undefined ? 3 : opts.pagesAvailable,
    focused: !!opts.focused,
    hasC: opts.hasContainer !== false,
    harvests: 0,
    oldest: opts.oldest === undefined ? null : opts.oldest,
  };
  var per = opts.perPage === undefined ? 500 : opts.perPage;
  var olderPerPage = opts.olderPerPage === undefined ? 0 : opts.olderPerPage; // seconds the oldest moves back per page
  var env = {
    hasContainer: function () { return s.hasC; },
    focused: function () { return s.focused; },
    scrollTop: function () { return s.top; },
    scrollHeight: function () { return s.height; },
    oldestEpoch: function () { return s.oldest; },
    scrollUp: function () { s.top = 0; },
    restore: function (t) { s.top = t; },
    harvest: function () { s.harvests += 1; },
    settle: function () {
      if (s.pagesLeft > 0) { s.height += per; s.pagesLeft -= 1; if (s.oldest !== null) s.oldest -= olderPerPage; }
      return Promise.resolve();
    },
  };
  return { state: s, env: env };
}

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

test("mediaId: stable per (message id, position), colon-free, position-keyed (a2795 media)", () => {
  // A re-scrape of the same bubble's Nth image yields the same id, so the server's INSERT-OR-IGNORE keeps one
  // copy; different positions (and different messages) get different ids; never a colon (set_inbox_truth splits).
  assert.equal(mediaId("M8462_abc", 0), mediaId("M8462_abc", 0));
  assert.notEqual(mediaId("M8462_abc", 0), mediaId("M8462_abc", 1));
  assert.notEqual(mediaId("M8462_abc", 0), mediaId("M1708_xyz", 0));
  assert.ok(mediaId("M8462_abc", 0).startsWith("P")); // shares the media "P" prefix with Google Messages
  for (const s of ["", "M1:2:3", "weird\x1fseed"]) assert.ok(!mediaId(s, 0).includes(":"));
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

test("hrefIsE2ee: true for an /e2ee/ path, false for a plain /t/ chat or empty", () => {
  assert.equal(hrefIsE2ee("https://www.messenger.com/e2ee/t/9988776655"), true);
  assert.equal(hrefIsE2ee("/e2ee/requests/t/abc123/"), true);
  assert.equal(hrefIsE2ee("https://www.messenger.com/t/1234567890/"), false);
  assert.equal(hrefIsE2ee("/t/alice.vanity"), false);
  assert.equal(hrefIsE2ee(""), false);
  assert.equal(hrefIsE2ee(undefined), false);
});

test("listRow: carries e2ee only for an encrypted conversation", () => {
  assert.equal(listRow({ cid: "c1", snippet: "hi", e2ee: true }, NOW).e2ee, true);
  // A plain chat omits the flag rather than sending a falsey one.
  assert.equal("e2ee" in listRow({ cid: "c1", snippet: "hi" }, NOW), false);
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
  assert.equal(own.to, "Alice");               // the conversation name rides the to-line
});

test("listRow: Messenger's unread label is sent whoever wrote the last line", () => {
  const ownBold = listRow({ cid: "c1", name: "Alice", snippet: "You: see you soon", unread: true, whenText: "" }, NOW);
  assert.equal(ownBold.from_address, "self");
  assert.equal(ownBold.unread, true); // he marked the chat unread; the server knows if the line is new
  const incoming = listRow({ cid: "c1", name: "Alice", snippet: "see you soon", unread: true, whenText: "" }, NOW);
  assert.equal(incoming.unread, true); // a genuinely incoming newest line still lights it
});

test("listRow: a non-'You:' preview keeps the contact as sender and is untouched", () => {
  const row = listRow({ cid: "c1", name: "Alice", snippet: "see you soon", whenText: "" }, NOW);
  assert.equal(row.from_name, "Alice");
  assert.equal(row.from_address, "");
  assert.equal(row.snippet, "see you soon");
  assert.equal(row.to, "Alice"); // the conversation name rides the to-line (both directions)

  // "You" not immediately followed by a colon + whitespace must never trigger the rule.
  const youish = listRow({ cid: "c1", name: "Bob", snippet: "You should see this", whenText: "" }, NOW);
  assert.equal(youish.from_name, "Bob");
  assert.equal(youish.from_address, "");
  assert.equal(youish.snippet, "You should see this");
});

test("isSearchSummary: recognises Messenger's 'N matched messages' count, nothing else (a2967)", () => {
  assert.equal(isSearchSummary("3 matched messages"), true);
  assert.equal(isSearchSummary("1 matched message"), true); // singular
  assert.equal(isSearchSummary("  12 matched messages  "), true); // surrounding space
  assert.equal(isSearchSummary("1,234 matched messages"), true); // comma-grouped
  assert.equal(isSearchSummary("3 MATCHED MESSAGES"), true); // case-insensitive
  assert.equal(isSearchSummary("matched messages"), false); // no count
  assert.equal(isSearchSummary("3 matched messages about the old plan"), false); // a real line, not the bare count
  assert.equal(isSearchSummary("we matched 3 messages"), false);
  assert.equal(isSearchSummary(""), false);
  assert.equal(isSearchSummary(undefined), false);
});

test("listRow: a search-hit 'N matched messages' count is never stored as the message text (a2967)", () => {
  // Messenger's search-results row draws this COUNT where a chat row shows its latest message. Filed as a message it
  // surfaced a conversation whose latest line read "N matched messages" (a2967: 39 such rows stored, 28 in the inbox).
  const row = listRow({ cid: "c1", name: "Alice", snippet: "3 matched messages", whenText: "" }, NOW);
  assert.ok(row, "the conversation still builds (so a genuine search hit can surface)");
  assert.equal(row.snippet, ""); // the count is never kept as text...
  assert.equal(row.body_text, ""); // ...in any field
  assert.equal(row.subject, "Alice"); // the title falls back to the conversation name, never the count
  // A singular count, and a real preview that merely mentions the word, behave as expected.
  assert.equal(listRow({ cid: "c2", name: "Bob", snippet: "1 matched message", whenText: "" }, NOW).snippet, "");
  assert.equal(listRow({ cid: "c3", name: "Carol", snippet: "see you soon", whenText: "" }, NOW).snippet, "see you soon");
});

test("listRow: the to-line carries the conversation name for both directions", () => {
  const own = listRow({ cid: "c1", name: "Alice", snippet: "You: see you soon", whenText: "2:47 PM" }, NOW);
  assert.equal(own.from_name, "me");
  assert.equal(own.to, "Alice");

  const inc = listRow({ cid: "c1", name: "Alice", snippet: "see you soon", whenText: "2:47 PM" }, NOW);
  assert.equal(inc.from_name, "Alice");
  assert.equal(inc.to, "Alice");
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

test("listRow id: the id is the conversation id, stable across snippet and time changes", () => {
  // One row per conversation, updated in place: a new preview or a new time keeps the SAME id (the
  // inbox-truth pass, not the id, owns resurrection). a2795 / Dolza-4 Messages parity.
  const a = listRow({ cid: "c1", name: "Alex", snippet: "see you", whenText: "2:47 PM" }, NOW);
  const b = listRow({ cid: "c1", name: "Alex", snippet: "running late", whenText: "3:10 PM" }, NOW);
  assert.equal(a.source_message_id, b.source_message_id);
  const other = listRow({ cid: "c2", name: "Alex", snippet: "see you", whenText: "2:47 PM" }, NOW);
  assert.notEqual(a.source_message_id, other.source_message_id); // a different conversation is a different row
});

test("listRow id: re-scraped on two different days keeps the same id (no weekday/Yesterday drift)", () => {
  const day1 = new Date(2026, 11, 28, 12, 0);
  const day2 = new Date(2026, 11, 31, 9, 0);
  // the label resolves to a different absolute day as time passes, but the conversation-id-only seed
  // means the row never mints a new id and never resurrects an archived conversation.
  const a = listRow({ cid: "c1", name: "Alex", snippet: "see you", whenText: "Yesterday" }, day1);
  const b = listRow({ cid: "c1", name: "Alex", snippet: "see you", whenText: "Monday" }, day2);
  assert.equal(a.source_message_id, b.source_message_id);
});

// ---- message rows (open conversation) ----------------------------------------------------------

test("messageRow: returns null for an empty body or empty cid", () => {
  assert.equal(messageRow({ cid: "c1", body: "" }, NOW), null);
  assert.equal(messageRow({ cid: "", body: "hey" }, NOW), null);
});

test("messageRow: a full bubble read flags reactions_read and always carries reactions, even empty (batch 11)", () => {
  // A harvested bubble with no badge sends reactions_read:true + reactions:"" so the server clears a removed
  // reaction, rather than preserving the stale stored value.
  const bare = messageRow({ cid: "c1", body: "hey", rawId: "r1" }, NOW);
  assert.equal(bare.reactions_read, true);
  assert.equal(bare.reactions, "");
  const withReact = messageRow({ cid: "c1", body: "hey", rawId: "r1", reactions: '[{"emoji":"👍","count":1}]' }, NOW);
  assert.equal(withReact.reactions_read, true);
  assert.equal(withReact.reactions, '[{"emoji":"👍","count":1}]');
});

test("listRow: a summary row never sets reactions_read and omits an empty reactions (batch 11)", () => {
  const row = listRow({ cid: "c1", snippet: "hi" }, NOW);
  assert.equal("reactions_read" in row, false);
  assert.equal("reactions" in row, false);
});

test("messageRow: outgoing is self/me, incoming carries the conv name", () => {
  const out = messageRow({ cid: "c1", body: "hey", outgoing: true, convName: "Bob", rawId: "r1" }, NOW);
  assert.equal(out.source, "messenger");
  assert.equal(out.from_address, "self");
  assert.equal(out.from_name, "me");

  const inc = messageRow({ cid: "c1", body: "hey", outgoing: false, convName: "Bob", rawId: "r1" }, NOW);
  assert.equal(inc.from_address, "Bob"); // an open-thread bubble carries its sender's identity, never blank (a2795)
  assert.equal(inc.from_name, "Bob");
});

test("messageRow: an incoming bubble carries the sender as its from_address, never blank (a2795)", () => {
  // The list preview has no reliable sender (left blank), but an OPEN-thread bubble parses one from its own
  // accessible label -- so it must name who sent it. A group bubble carries the member; a 1:1 the other party.
  const member = messageRow(
    { cid: "c1", body: "who's in?", sender: "Toby Baker", convName: "TRIPS Riders", group: true, rawId: "r1" }, NOW);
  assert.equal(member.from_address, "Toby Baker"); // the member, not the group
  const oneToOne = messageRow(
    { cid: "c1", body: "hey", convName: "Drew Palmer", rawId: "r2" }, NOW);
  assert.equal(oneToOne.from_address, "Drew Palmer"); // falls back to the conversation party in a 1:1
  // Scott's own send is still "self", never the conv name.
  const mine = messageRow({ cid: "c1", body: "yo", sender: "You", convName: "Drew Palmer", rawId: "r3" }, NOW);
  assert.equal(mine.from_address, "self");
});

test("messageRow: every bubble carries the conversation name on its to-line", () => {
  const out = messageRow({ cid: "c1", body: "hey", outgoing: true, convName: "Bob", rawId: "r1" }, NOW);
  assert.equal(out.to, "Bob");

  const inc = messageRow({ cid: "c1", body: "hi", outgoing: false, convName: "Bob", rawId: "r2" }, NOW);
  assert.equal(inc.to, "Bob"); // the server titles the thread from this; carried both directions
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

test("messageRow: a bubble with no rawId keys on body+ts, not its drawn position (batch 13)", () => {
  // A just-sent bubble has no data-message-id until the send settles; keying its id on the drifting index
  // minted a second row as the thread grew. With no rawId the id now depends on body + ts, so the same
  // pending bubble read at different positions keeps ONE id, and two sends differ by their ts.
  const p1 = messageRow({ cid: "c1", body: "hello there", index: 3, ts: 1700000000 }, NOW);
  const p2 = messageRow({ cid: "c1", body: "hello there", index: 9, ts: 1700000000 }, NOW); // later position
  assert.equal(p1.source_message_id, p2.source_message_id); // position no longer drifts the id
  const later = messageRow({ cid: "c1", body: "hello there", index: 3, ts: 1700000099 }, NOW);
  assert.notEqual(p1.source_message_id, later.source_message_id); // a different send (ts) is a different id
  // A fallback (no rawId) id is marked "_~" so the server collapses only a pending/sent twin; a real id isn't.
  assert.ok(p1.source_message_id.indexOf("_~") !== -1, "a no-rawId bubble id carries the _~ fallback marker");
  const real = messageRow({ cid: "c1", body: "hello there", rawId: "mid.$real", ts: 1700000000 }, NOW);
  assert.equal(real.source_message_id.indexOf("_~"), -1, "a real-id bubble carries no fallback marker");
});

test("isPending: an outgoing bubble still sending is skipped; a settled one and any incoming are not (batch 15)", () => {
  // Pending (skip): outgoing with no stable id, aria-busy, or a "Sending" status.
  assert.equal(isPending(true, "", false, ""), true); // no id yet
  assert.equal(isPending(true, "mid.$abc", true, ""), true); // aria-busy
  assert.equal(isPending(true, "mid.$abc", false, "Sending"), true); // sending status
  // Settled (harvest): outgoing with a real id and a sent/seen status.
  assert.equal(isPending(true, "mid.$abc", false, "Sent · Seen 10:30 AM"), false);
  // Incoming is never pending-outbound, even without an id.
  assert.equal(isPending(false, "", false, "Sending"), false);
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

// a2795: the five Messenger list/thread parsing bugs. Each block below covers one bug.

// bug 1: the compact relative age ("1w","5d","1h") becomes a real timestamp.

test("parseAge: compact ages convert to a rounded past epoch; coarse by unit", () => {
  // minutes/hours round to the top of the unit; days/weeks/years to local midnight.
  assert.equal(parseAge("2m", NOW), Math.floor(new Date(2026, 11, 28, 11, 58).getTime() / 1000));
  assert.equal(parseAge("1h", NOW), Math.floor(new Date(2026, 11, 28, 11, 0).getTime() / 1000));
  assert.equal(parseAge("22h", NOW), Math.floor(new Date(2026, 11, 27, 14, 0).getTime() / 1000));
  assert.equal(parseAge("5d", NOW), Math.floor(new Date(2026, 11, 23).getTime() / 1000));
  assert.equal(parseAge("1w", NOW), Math.floor(new Date(2026, 11, 21).getTime() / 1000));
  assert.equal(parseAge("1y", NOW), Math.floor(new Date(2025, 11, 28).getTime() / 1000));
});

test("parseAge: empty, spelled-out, 'now' and unrecognised forms return null", () => {
  assert.equal(parseAge("", NOW), null);
  assert.equal(parseAge("now", NOW), null);
  assert.equal(parseAge("just now", NOW), null);
  assert.equal(parseAge("2 min ago", NOW), null); // spelled-out, not the compact form
  assert.equal(parseAge("garbage", NOW), null);
  assert.equal(parseAge("2:47 PM", NOW), null); // an absolute time is parseWhen's job, not parseAge's
});

test("tsOf: an absolute time wins; else the compact age; else null", () => {
  assert.equal(tsOf("2:47 PM", NOW), parseWhen("2:47 PM", NOW)); // open-thread exact time
  assert.equal(tsOf("1w", NOW), parseAge("1w", NOW)); // list age
  assert.equal(tsOf("garbage", NOW), null);
});

test("listRow: a compact relative age now yields a ts (the fix for all-rows-at-scrape-time)", () => {
  const row = listRow({ cid: "c1", snippet: "hey", whenText: "1w" }, NOW);
  assert.equal(typeof row.ts, "number");
  assert.equal(row.ts, parseAge("1w", NOW));
});

// ---- bug 4: rows sort newest first (ts drives the server's ORDER BY) --------------------------

test("listRow: a newer age carries a larger ts than an older one (newest-first ordering)", () => {
  const recent = listRow({ cid: "a", snippet: "x", whenText: "1h" }, NOW).ts;
  const mid = listRow({ cid: "b", snippet: "x", whenText: "5d" }, NOW).ts;
  const old = listRow({ cid: "c", snippet: "x", whenText: "1w" }, NOW).ts;
  assert.ok(recent > mid && mid > old, "1h > 5d > 1w by ts");
});

// The resurrection contract still holds: the drifting age is NOT in the id, only in the ts.
test("listRow id: a drifting compact age keeps the same id while its ts updates", () => {
  const a = listRow({ cid: "c1", name: "Alex", snippet: "see you", whenText: "1w" }, NOW);
  const b = listRow({ cid: "c1", name: "Alex", snippet: "see you", whenText: "2w" }, NOW);
  assert.equal(a.source_message_id, b.source_message_id); // same id -> no false resurrection
  assert.notEqual(a.ts, b.ts); // but the ordering ts moved
});

// ---- bug 2: the snippet is the real preview, never the name+age --------------------------------

test("isTimeLabel: true for any bare time/age, false for real text", () => {
  for (const t of ["1w", "5d", "22h", "1h", "2m", "1y", "now", "just now", "2:47 PM", "Dec 25", "Mon"]) {
    assert.equal(isTimeLabel(t, NOW), true, `${t} is a time label`);
  }
  for (const t of ["see you soon", "Full Name", "ok", "", "9 minutes of fame"]) {
    assert.equal(isTimeLabel(t, NOW), false, `${t} is not a time label`);
  }
});

test("pickText: drops the name and the age, keeps the real preview", () => {
  // the exact a2795 symptom: the only extra span was "Full Name: 1w" -> no preview, returns ""
  assert.equal(pickText(["Full Name: 1w"], "Full Name", "1w", NOW), "");
  // a real preview span survives alongside the name and age spans
  assert.equal(pickText(["Full Name", "see you soon", "1w"], "Full Name", "1w", NOW), "see you soon");
  // a preview that itself contains a colon is untouched when it is not the name
  assert.equal(pickText(["Alice: let's ride"], "TRIPS Riders", "5d", NOW), "Alice: let's ride");
  // nothing but a name and a time -> "" (no bogus snippet)
  assert.equal(pickText(["Full Name", "1w"], "Full Name", "1w", NOW), "");
});

// ---- bug 3: the full conversation name, groups not truncated -----------------------------------

test("cleanName: keeps the whole name (groups not truncated) and strips a trailing age", () => {
  assert.equal(cleanName("TRIPS, Trip Planning, Riders", "5d"), "TRIPS, Trip Planning, Riders");
  assert.equal(cleanName("Alex Morales", "1w"), "Alex Morales");
  assert.equal(cleanName("Alex Morales 1w", "1w"), "Alex Morales"); // trailing age tag removed
  assert.equal(cleanName("Casey Morgan — 9m", "9m"), "Casey Morgan"); // the title's age suffix removed
});

test("listRow: stores the full group name (the builder sanitises it too, no truncation)", () => {
  const grp = listRow({ cid: "c1", name: "TRIPS, Trip Planning, Riders", snippet: "who's in?", whenText: "5d" }, NOW);
  assert.equal(grp.from_name, "TRIPS, Trip Planning, Riders"); // not cut to "TRIPS"
  const tagged = listRow({ cid: "c1", name: "Alex Morales 1w", snippet: "hey", whenText: "1w" }, NOW);
  assert.equal(tagged.from_name, "Alex Morales"); // trailing age stripped at the builder
});

// ---- bug 5: no phantom messages from the per-message timestamp; title has no age suffix --------

test("messageRow: a bubble whose whole body is a time/age label is NOT a message", () => {
  for (const age of ["3m", "5m", "8m", "9m", "1w", "2:47 PM"]) {
    assert.equal(messageRow({ cid: "c1", body: age, rawId: "r" + age }, NOW), null, `${age} is not a message`);
  }
  // real text still becomes a row
  assert.ok(messageRow({ cid: "c1", body: "on my way", rawId: "r1" }, NOW));
});

test("subjectOf: an age-only latest line never becomes the title (no '— 9m' suffix)", () => {
  assert.equal(subjectOf("9m", "Casey Morgan", NOW), "Casey Morgan");
  assert.equal(subjectOf("", "Casey Morgan", NOW), "Casey Morgan");
  assert.equal(subjectOf("on my way", "Casey Morgan", NOW), "on my way");
});

test("messageRow: the title falls back to the contact when the body is real but the subject empties", () => {
  const row = messageRow({ cid: "c1", body: "see you", convName: "Casey Morgan", rawId: "r1" }, NOW);
  assert.equal(row.subject, "see you"); // real text drives the subject
});

// ---- a2795 vibe: the open-thread reads each bubble's "At <time>, <sender>: <text>" aria-label ----

test("parseAriaLabel: splits time, sender and text from the accessible label", () => {
  assert.deepEqual(parseAriaLabel("At 10:00 PM, You: on my way"),
    { timeText: "10:00 PM", sender: "You", text: "on my way" });
  assert.deepEqual(parseAriaLabel("At 3:15 PM, Toby Baker: see you there"),
    { timeText: "3:15 PM", sender: "Toby Baker", text: "see you there" });
  // a full date carrying its OWN commas (both after the day and after the year) stays with the time:
  // the meridiem anchors the time boundary, not the commas (Prime's live DOM, a2795)
  assert.deepEqual(parseAriaLabel("At June 8, 2026, 1:31 PM, Alex Morales: hey there"),
    { timeText: "June 8, 2026, 1:31 PM", sender: "Alex Morales", text: "hey there" });
  assert.deepEqual(parseAriaLabel("At December 21, 2026, 2:15 PM, Tom: hi"),
    { timeText: "December 21, 2026, 2:15 PM", sender: "Tom", text: "hi" });
  // text that itself contains ": " is kept whole
  assert.deepEqual(parseAriaLabel("At 9:00 AM, Tom: re: the plan"),
    { timeText: "9:00 AM", sender: "Tom", text: "re: the plan" });
  // a multi-line body preserves its newlines (only spaces/tabs collapse)
  assert.deepEqual(parseAriaLabel("At 9:00 AM, Tom: line one\nline two"),
    { timeText: "9:00 AM", sender: "Tom", text: "line one\nline two" });
});

test("parseConvHeader: the header control names the thread and flags a group vs a DM", () => {
  assert.deepEqual(parseConvHeader("Conversation titled TRIPS, Trip Planning, Riders"),
    { group: true, name: "TRIPS, Trip Planning, Riders" }); // group: name is the whole group title
  assert.deepEqual(parseConvHeader("Conversation information about Alex Morales"),
    { group: false, name: "Alex Morales" }); // DM: the contact's name
  // anything else, or an empty name, is not the header control
  assert.equal(parseConvHeader("Conversation titled "), null);
  assert.equal(parseConvHeader("Group options"), null);
  assert.equal(parseConvHeader(""), null);
});

test("parseConvHeader: an UNNAMED group uses the DM 'about' prefix but names multiple members -> group", () => {
  // a2795 QE: an unnamed group reads "Conversation information about Ira, Kim, Dana" -- same prefix as a
  // 1:1 DM, but comma-separated members. A comma marks the group; a single name stays a DM.
  assert.deepEqual(parseConvHeader("Conversation information about Ira, Kim, Dana"),
    { group: true, name: "Ira, Kim, Dana" });
  assert.deepEqual(parseConvHeader("Conversation information about Drew Palmer"),
    { group: false, name: "Drew Palmer" });
  // the "a participant" placeholder is stripped from the stored name on both header forms
  assert.deepEqual(parseConvHeader("Conversation information about a participant, Nadia, me"),
    { group: true, name: "Nadia, me" });
});

test("hrefIsNavTrap: the left-rail nav links that also carry a thread id are excluded", () => {
  // From Scott's live DOM (a2795 Sev1): these all carry aria-current + a thread id but are NOT the chat row.
  assert.equal(hrefIsNavTrap("/t/1000000000000001/?focus_target=1"), true); // the "Chats" nav link
  assert.equal(hrefIsNavTrap("/marketplace/t/123/"), true);
  assert.equal(hrefIsNavTrap("/requests/t/123/"), true);
  assert.equal(hrefIsNavTrap("/archived/t/123/"), true);
  assert.equal(hrefIsNavTrap("/c/somecommunity/t/123/"), true);
  assert.equal(hrefIsNavTrap("/t/1000000000000001/"), false); // a real chat row
  assert.equal(hrefIsNavTrap("/e2ee/t/1000000000000001/"), false); // the self-chat row (e2ee)
});

test("isChatListAnchor: only a gridcell row counts; the open chat's earlier nav traps are rejected (a2795 C04)", () => {
  // The self-chat is open: its "Chats" trap (focus_target) and community/archived traps carry the SAME id and
  // come BEFORE the real row in the DOM. Only the /e2ee/t/ row inside a gridcell is a chat-list anchor, so the
  // de-dup can no longer collapse the open chat onto a trap (which left every row action holding, and the L row
  // reading off the trap).
  assert.equal(isChatListAnchor("/t/1000000000000001/?focus_target=1", "Chats", true), false); // trap, even if in a cell
  assert.equal(isChatListAnchor("/t/1000000000000001/?focus_target=1", "", false), false);
  assert.equal(isChatListAnchor("/archived/t/1000000000000001/", "", true), false);
  assert.equal(isChatListAnchor("/c/somecommunity/t/1000000000000001/", "", true), false);
  assert.equal(isChatListAnchor("/e2ee/t/1000000000000001/", "", false), false); // real href but NOT in a gridcell
  assert.equal(isChatListAnchor("/e2ee/t/1000000000000001/", "", true), true); // the real open-chat row
  assert.equal(isChatListAnchor("/t/123/", "", true), true); // an ordinary chat row
  assert.equal(isChatListAnchor("/settings/", "", true), false); // not a thread link at all
});

test("logName: the message-log label names the conversation the pane is showing", () => {
  assert.equal(logName("Messages in conversation with Scott McCarty"), "Scott McCarty");
  assert.equal(logName("Messages in conversation titled BOOK CLUB CHAT!"), "BOOK CLUB CHAT!");
  assert.equal(logName("Chats"), ""); // not a conversation-log label
});

test("proveOpenThread: proven when the log and the active row name the same conversation", () => {
  // The self-chat: the active row is Scott's own chat and the log says it is showing that same conversation.
  assert.equal(proveOpenThread({ currentCid: "S", rowName: "Scott McCarty", logName: "Scott McCarty" }), "S");
});

test("proveOpenThread: a URL-switched-but-DOM-stale pane proves nothing (harvest zero)", () => {
  // The active row is now the group, but the log still shows the previous self-chat (the pane lags) -> the
  // names disagree -> harvest nothing, so the self-chat's bubbles can never land under the group (a2795 Sev1).
  assert.equal(proveOpenThread({ currentCid: "G", rowName: "BOOK CLUB CHAT!", logName: "Scott McCarty" }), "");
});

test("proveOpenThread: nothing is proven without a current row, a row name, or a log name", () => {
  assert.equal(proveOpenThread({ currentCid: "", rowName: "Scott McCarty", logName: "Scott McCarty" }), "");
  assert.equal(proveOpenThread({ currentCid: "S", rowName: "", logName: "Scott McCarty" }), "");
  assert.equal(proveOpenThread({ currentCid: "S", rowName: "Scott McCarty", logName: "" }), "");
});

test("proveOpenThread: an unnamed group is proven by its member list, joined either way (a2795)", () => {
  const prove = (rowName, logName) => proveOpenThread({ currentCid: "G", rowName, logName });
  assert.equal(prove("Ann, Bob, Cy", "Ann, Bob and Cy"), "G");
  assert.equal(prove("Ann, Bob", "Ann and Bob"), "G");
  assert.equal(prove("Ann, Bob, Cy", "Ann, Bob, and Cy"), "G");
  assert.equal(prove("Ann, Bob, Cy", "Ann, Bob and Dee"), ""); // another group, mid-switch
  assert.equal(prove("Ann, Bob, Cy", "Ann and Bob"), "");
  assert.equal(prove("Ann", "Ann and Bob"), "");
});

test("proveOpenThread: a prefix is not proof -- 'Ann' never proves 'Anna' (r5090524136)", () => {
  assert.equal(proveOpenThread({ currentCid: "A", rowName: "Ann", logName: "Anna" }), "");
  assert.equal(proveOpenThread({ currentCid: "A", rowName: "Anna", logName: "Ann" }), "");
  // ...but a sidebar row visibly truncated with an ellipsis matches the full log name by prefix.
  assert.equal(proveOpenThread({ currentCid: "G", rowName: "BOOK CLUB CH…", logName: "BOOK CLUB CHAT!" }), "G");
  assert.equal(proveOpenThread({ currentCid: "G", rowName: "BOOK CLUB CH...", logName: "BOOK CLUB CHAT!" }), "G");
});

test("isUnreadLabel: matches the live leaf-DIV / wrapper-SPAN shape, not just an exact span", () => {
  // Live DOM: SPAN > [DIV "Unread message:", SPAN "<preview>"] -- the wrapper span's text is the whole string.
  assert.equal(isUnreadLabel("div", "Unread message:", true), true); // the leaf label
  assert.equal(isUnreadLabel("span", "Unread message: see you then", false), true); // the wrapper span
  assert.equal(isUnreadLabel("span", "Unread message:", true), true);
  assert.equal(isUnreadLabel("div", "Unread message: see you then", false), false); // a non-span, non-leaf
  assert.equal(isUnreadLabel("span", "See you then", false), false);
  assert.equal(isUnreadLabel("span", "", true), false);
});

test("isPlaceholderName / sanitizeNameList: 'a participant' is never a real name", () => {
  assert.equal(isPlaceholderName("a participant"), true);
  assert.equal(isPlaceholderName(" A Participant "), true);
  assert.equal(isPlaceholderName("Nadia"), false);
  assert.equal(sanitizeNameList("a participant, Nadia, me"), "Nadia, me");
  assert.equal(sanitizeNameList("Drew Palmer"), "Drew Palmer"); // a single plain name passes through
  assert.equal(sanitizeNameList("a participant"), ""); // nothing real left
});

test("tsOf / parseAriaTime: never yield an epoch-zero (or earlier) time (a2795 system-notice guard)", () => {
  // Messenger stamps the e2ee "messages are secured" notice with the epoch-zero date; it must never become a
  // stored timestamp. A pre-epoch date resolves to null, not a negative/zero ts.
  assert.equal(parseAriaTime("Dec 31, 1969, 7:00 PM", NOW), null);
  assert.equal(tsOf("Dec 31, 1969", NOW), null);
  // a normal recent time is unaffected
  assert.ok(parseAriaTime("2:47 PM", NOW) > 0);
});

test("the header control drives the chip end to end: DM fixture vs group (live-confirmed)", () => {
  // Prime's live DM DOM: [role=main] holds one "Conversation information about <contact>" header and no
  // "titled" header, so parseConvHeader resolves a DM -> the stored row carries the plain "DM" chip.
  const dm = parseConvHeader("Conversation information about Casey Morgan");
  assert.deepEqual(dm, { group: false, name: "Casey Morgan" });
  const dmRow = messageRow(
    { cid: "c1", body: "on my way", sender: "Casey Morgan", convName: dm.name, group: dm.group, rawId: "mid.$1" }, NOW);
  assert.equal(dmRow.chip, "DM");
  assert.equal(dmRow.from_name, "Casey Morgan");
  // the group counterpart: a "titled" header makes it a Group DM, with the group name as the title
  const grp = parseConvHeader("Conversation titled TRIPS, Trip Planning, Riders");
  const grpRow = messageRow(
    { cid: "c2", body: "who's in?", sender: "Tom", convName: grp.name, group: grp.group, rawId: "mid.$2" }, NOW);
  assert.equal(grpRow.chip, "Group DM");
  assert.equal(grpRow.subject, "who's in?"); // the message text titles the row, not the group name
});

test("parseAriaLabel: a meridiem-less weekday label falls back to the ': '/', ' split", () => {
  assert.deepEqual(parseAriaLabel("At Monday, Tom: see you"),
    { timeText: "Monday", sender: "Tom", text: "see you" });
});

test("parseAriaLabel: null when the label is not the 'At …, …: …' shape", () => {
  assert.equal(parseAriaLabel(""), null);
  assert.equal(parseAriaLabel("Message sent"), null);        // not "At "
  assert.equal(parseAriaLabel("At 10:00 PM You on my way"), null); // no ": " head/text boundary
  assert.equal(parseAriaLabel("At 10:00 PM: hi"), null);     // no ", " time/sender boundary
});

test("parseDay: 'Mon D, YYYY' and the parseWhen forms resolve to a day epoch", () => {
  assert.equal(parseDay("Dec 20, 2026", NOW), Math.floor(new Date(2026, 11, 20).getTime() / 1000));
  assert.equal(parseDay("Dec 20 2026", NOW), Math.floor(new Date(2026, 11, 20).getTime() / 1000));
  assert.equal(parseDay("12/20/26", NOW), parseWhen("12/20/26", NOW));
  assert.equal(parseDay("garbage", NOW), null);
});

test("parseAriaTime: the clock is always kept -- never collapsed to midnight (a2795)", () => {
  // bare clock -> TODAY at that exact hour and minute (NOW is Mon Dec 28 2026 12:00)
  assert.equal(parseAriaTime("10:00 PM", NOW), Math.floor(new Date(2026, 11, 28, 22, 0).getTime() / 1000));
  assert.equal(parseAriaTime("9:30 AM", NOW), Math.floor(new Date(2026, 11, 28, 9, 30).getTime() / 1000));
  assert.equal(parseAriaTime("2:15 PM", NOW), Math.floor(new Date(2026, 11, 28, 14, 15).getTime() / 1000));
  // weekday + clock -> that weekday, at the clock time (NOT midnight: the old prefix match dropped it)
  assert.equal(parseAriaTime("Monday 3:00 PM", NOW), Math.floor(new Date(2026, 11, 21, 15, 0).getTime() / 1000));
  // "Month D, YYYY, h:mm PM" with the date's own commas -> that date, at the clock time
  assert.equal(
    parseAriaTime("December 21, 2026, 2:15 PM", NOW),
    Math.floor(new Date(2026, 11, 21, 14, 15).getTime() / 1000),
  );
  // the minute is preserved, never zeroed
  assert.equal(new Date(parseAriaTime("4:45 PM", NOW) * 1000).getMinutes(), 45);
  // a bare age/garbage still resolve as before
  assert.equal(parseAriaTime("1w", NOW), parseAge("1w", NOW));
  assert.equal(parseAriaTime("garbage", NOW), null);
});

test("parseWhen: a bare weekday is midnight, but a weekday with a trailing clock is not matched here", () => {
  assert.equal(parseWhen("Mon", NOW), Math.floor(new Date(2026, 11, 21).getTime() / 1000)); // bare weekday
  assert.equal(parseWhen("Monday 3:00 PM", NOW), null); // not a bare weekday -> parseAriaTime handles it
});

test("messageRow: the per-message sender drives from_name; 'You' marks Scott's own", () => {
  // an incoming GROUP bubble is attributed to the MEMBER who sent it, not the group's name
  const member = messageRow(
    { cid: "c1", body: "who's in?", sender: "Toby Baker", convName: "TRIPS Riders", group: true, rawId: "mid.$1" }, NOW);
  assert.equal(member.from_name, "Toby Baker");
  assert.equal(member.from_address, "Toby Baker"); // the member's identity, carried on the bubble (a2795)
  assert.equal(member.subject, "who's in?"); // the subject is still the message text, not the member
  // "You" is Scott's own send: self/me, and the conversation is the recipient
  const mine = messageRow(
    { cid: "c1", body: "on my way", sender: "You", convName: "TRIPS Riders", group: true, rawId: "mid.$2" }, NOW);
  assert.equal(mine.from_name, "me");
  assert.equal(mine.from_address, "self");
  assert.equal(mine.to, "TRIPS Riders");
});

test("messageRow: a pre-parsed ts wins over the raw displayed time", () => {
  const fixed = 1_700_000_000;
  const row = messageRow({ cid: "c1", body: "hi", sender: "Tom", rawId: "r1", whenText: "garbage", ts: fixed }, NOW);
  assert.equal(row.ts, fixed); // the label parse (ts) beats re-parsing whenText
});

test("messageRow: the real data-message-id is the id seed (stable across scrapes)", () => {
  const a = messageRow({ cid: "c1", body: "hey", sender: "Tom", rawId: "mid.$abc" }, NOW);
  const b = messageRow({ cid: "c1", body: "hey EDITED", sender: "Tom", rawId: "mid.$abc" }, NOW);
  assert.equal(a.source_message_id, b.source_message_id); // same mid -> same row, even if the text changed
});

// ---- a2802: bounded history walk-back (virtualized log) ----------------------------------------

test("walkBack: harvests every step and stops at the top when scrollHeight goes flat", async () => {
  const f = fakeLog({ pagesAvailable: 3, perPage: 500, startTop: 500 });
  const r = await walkBack(f.env, { maxSteps: 20 });
  // 3 pages grow scrollHeight, then 4 flat steps confirm the top -> 7 steps
  assert.equal(r.steps, 7);
  assert.equal(r.harvested, 8);     // one harvest before the first scroll, then one per step
  assert.equal(f.state.harvests, 8);
  assert.equal(r.restored, true);
  assert.equal(f.state.top, 500);   // the view is put back exactly where Scott left it
});

test("walkBack: never scrolls more than maxSteps, still restores", async () => {
  const f = fakeLog({ pagesAvailable: 100, perPage: 500, startTop: 300 });
  const r = await walkBack(f.env, { maxSteps: 5 });
  assert.equal(r.steps, 5);         // capped
  assert.equal(r.harvested, 6);
  assert.equal(r.restored, true);
  assert.equal(f.state.top, 300);
});

test("walkBack: stops once the oldest visible message is older than the floor", async () => {
  // oldest starts at 1000 and moves back 100/page; with floor 750 the pass stops when it reaches 700
  const f = fakeLog({ pagesAvailable: 100, perPage: 500, oldest: 1000, olderPerPage: 100 });
  const r = await walkBack(f.env, { maxSteps: 20, floorEpoch: 750 });
  assert.equal(r.steps, 3);         // 1000 -> 900 -> 800 -> 700, then 700 < 750 -> stop
  assert.equal(r.restored, true);
});

test("walkBack: does nothing while Scott is viewing the tab, or with no log", async () => {
  const viewing = fakeLog({ focused: true });
  const r1 = await walkBack(viewing.env, { maxSteps: 20 });
  assert.deepEqual(r1, { steps: 0, harvested: 0, restored: false });
  assert.equal(viewing.state.harvests, 0); // never harvested

  const none = fakeLog({ hasContainer: false });
  const r2 = await walkBack(none.env, { maxSteps: 20 });
  assert.deepEqual(r2, { steps: 0, harvested: 0, restored: false });
});

test("walkBack: a superseded pass (newer generation) stops scrolling and restores (a2795 M22)", async () => {
  const f = fakeLog({ pagesAvailable: 100, perPage: 500, startTop: 300 });
  let newer = false;
  f.env.superseded = function () { return newer; };
  // The next step would scroll, but a newer pass has started: the walk must finish without walking further.
  newer = true;
  const r = await walkBack(f.env, { maxSteps: 20 });
  assert.equal(r.steps, 0); // never scrolled a page
  assert.equal(r.restored, true);
  assert.equal(f.state.top, 300); // put back where Scott left it
});

// ---- a2795: conversation-list enumeration + backfill -------------------------------------------

// A fake VIRTUALIZED chat list for the list walk: each scrollDown()+settle() grows scrollHeight and
// reveals a fresh window of `perWindow` rows (older ones recycle out) until `rowsTotal` is exhausted.
function fakeChatList(opts) {
  opts = opts || {};
  var total = opts.rowsTotal === undefined ? 9 : opts.rowsTotal;
  var all = [];
  for (var i = 0; i < total; i++) all.push({ cid: "c" + i, unread: opts.unread ? opts.unread.indexOf("c" + i) >= 0 : false });
  var per = opts.perWindow === undefined ? 3 : opts.perWindow;
  var s = {
    all: all, per: per, offset: 0,
    top: opts.startTop === undefined ? 0 : opts.startTop,
    height: 1000,
    focused: !!opts.focused,
    hasC: opts.hasContainer !== false,
    harvests: 0,
  };
  var env = {
    hasContainer: function () { return s.hasC; },
    focused: function () { return s.focused; },
    scrollTop: function () { return s.top; },
    scrollHeight: function () { return s.height; },
    restore: function (t) { s.top = t; },
    scrollDown: function () { s.top += 400; },
    harvest: function () { s.harvests += 1; },
    visibleConvs: function () { return s.all.slice(s.offset, s.offset + s.per); },
    settle: function () {
      if (s.offset + s.per < s.all.length) { s.offset += s.per; s.height += 500; }
      return Promise.resolve();
    },
  };
  return { state: s, env: env };
}

test("listWalk: scrolls the virtualized list and enumerates every conversation once", async () => {
  const f = fakeChatList({ rowsTotal: 9, perWindow: 3 });
  const r = await listWalk(f.env, 20);
  assert.deepEqual(r.convs.map((c) => c.cid), ["c0", "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"]);
  assert.equal(r.restored, true);
  assert.equal(f.state.top, 0); // list scroll position restored
  assert.ok(f.state.harvests > 0); // harvested rows while scrolling
});

test("listWalk: carries each conversation's unread flag and does nothing while Scott views", async () => {
  const f = fakeChatList({ rowsTotal: 6, perWindow: 3, unread: ["c1", "c4"] });
  const r = await listWalk(f.env, 20);
  const unread = r.convs.filter((c) => c.unread).map((c) => c.cid);
  assert.deepEqual(unread, ["c1", "c4"]);
  // A walk that reaches the bottom naturally (stale) is authoritative for the A01 inbox sweep.
  assert.equal(r.complete, true);

  const viewing = fakeChatList({ focused: true });
  const r2 = await listWalk(viewing.env, 20);
  assert.deepEqual(r2, { convs: [], steps: 0, restored: false, complete: false });
});

test("listWalk: resets to the top and carries each row's whenText, so the removal floor is trustworthy (a2884)", async () => {
  // Parked mid-list (pos 2): without toTop the walk would miss the two newest rows above it and floor on a row
  // that is not actually the oldest drawn. toTop jumps to the newest row first, so the drawn set is a
  // top-contiguous prefix; every row's whenText survives so bentoMsgrRemovalFloor can read the oldest.
  const rows = [
    { cid: "c0", whenText: "2m" },
    { cid: "c1", whenText: "1h" },
    { cid: "c2", whenText: "Dec 3" },
    { cid: "c3", whenText: "Nov 1" },
  ];
  const s = { pos: 2, top: 500, topped: false };
  const env = {
    hasContainer: () => true,
    focused: () => false,
    scrollTop: () => s.top,
    restore: (t) => { s.top = t; },
    scrollDown: () => { s.pos += 2; },
    harvest: () => {},
    visibleConvs: () => rows.slice(s.pos, s.pos + 2),
    settle: () => Promise.resolve(),
    toTop: () => { s.topped = true; s.pos = 0; s.top = 0; },
  };
  const r = await listWalk(env, 20);
  assert.equal(s.topped, true); // jumped to the newest row before reading
  assert.deepEqual(r.convs.map((c) => c.cid), ["c0", "c1", "c2", "c3"]); // the top rows a mid-list park would miss
  assert.deepEqual(r.convs.map((c) => c.whenText), ["2m", "1h", "Dec 3", "Nov 1"]);
  assert.equal(r.complete, true);
  assert.equal(s.top, 500); // Scott's scroll position restored
  assert.equal(removalFloor(r.convs, NOW), nextLocalMidnight(parseWhen("Nov 1", NOW))); // floors on the oldest drawn
});

test("listWalk: a walk cut short by the step cap is not marked complete (a2795 A01)", async () => {
  // More rows than the cap can reach: the walk stops on maxSteps, not on a natural bottom, so it must NOT
  // be trusted as the whole list -- complete stays false so the sweep never runs off a partial walk.
  const f = fakeChatList({ rowsTotal: 50, perWindow: 3 });
  const r = await listWalk(f.env, 2);
  assert.equal(r.complete, false);
});

// A fake backfill driver: enumerate() yields a fixed [{cid, unread}]; openConv records opens; walkBack
// counts; restore records the cid returned to.
function fakeBackfill(opts) {
  opts = opts || {};
  var s = {
    convs: opts.convs || [{ cid: "c1", unread: false }, { cid: "c2", unread: false }, { cid: "c3", unread: false }],
    start: opts.start === undefined ? "c0" : opts.start,
    current: opts.start === undefined ? "c0" : opts.start,
    focused: !!opts.focused,
    done: Object.create(null),
    opened: [],
    walks: 0,
    restoredTo: null,
    focusAfter: opts.focusAfter === undefined ? -1 : opts.focusAfter,
  };
  var env = {
    focused: function () { return s.focused; },
    currentCid: function () { return s.current; },
    enumerate: function () { return Promise.resolve(s.convs.slice()); },
    done: function (cid) { return !!s.done[cid]; },
    markDone: function (cid) { s.done[cid] = true; },
    openConv: function (cid) {
      s.opened.push(cid);
      s.current = cid;
      if (s.focusAfter >= 0 && s.opened.length >= s.focusAfter) s.focused = true;
      return Promise.resolve(true);
    },
    walkBack: function () { s.walks++; return Promise.resolve({ steps: 0, harvested: 0, restored: false }); },
    restore: function (cid) { s.restoredTo = cid; return Promise.resolve(!!cid); },
  };
  return { state: s, env: env };
}

test("backfill: opens every readable conversation, walks each, returns to where Scott was", async () => {
  const f = fakeBackfill({
    convs: [{ cid: "c1", unread: false }, { cid: "c2", unread: false }, { cid: "c3", unread: false }],
    start: "c0",
  });
  const r = await backfill(f.env, 25);
  assert.deepEqual(f.state.opened, ["c1", "c2", "c3"]);
  assert.equal(f.state.walks, 3);
  assert.equal(r.opened, 3);
  assert.equal(r.skippedUnread, 0);
  assert.equal(f.state.restoredTo, "c0");
  assert.equal(r.restored, true);
});

test("backfill: NEVER opens an unread conversation (opening marks it read)", async () => {
  const f = fakeBackfill({
    convs: [{ cid: "c1", unread: true }, { cid: "c2", unread: false }, { cid: "c3", unread: true }],
    start: "",
  });
  const r = await backfill(f.env, 25);
  assert.deepEqual(f.state.opened, ["c2"]); // only the read one
  assert.equal(r.opened, 1);
  assert.equal(r.skippedUnread, 2);
});

test("backfill: caps the opened count and skips conversations already done this session", async () => {
  const f = fakeBackfill({
    convs: [{ cid: "c1", unread: false }, { cid: "c2", unread: false }, { cid: "c3", unread: false }],
    start: "",
  });
  f.state.done["c1"] = true; // already backfilled earlier this session
  const r = await backfill(f.env, 1); // cap OPENED at 1
  assert.deepEqual(f.state.opened, ["c2"]); // c1 skipped (done), c2 opened, cap reached
  assert.equal(r.opened, 1);
  assert.equal(f.state.restoredTo, ""); // no conversation was open -> restore is a no-op on ""
  assert.equal(r.restored, false);
});

test("backfill: does nothing while Scott is viewing, and stops the moment he returns", async () => {
  const viewing = fakeBackfill({ focused: true });
  const r1 = await backfill(viewing.env, 25);
  assert.deepEqual(r1, { opened: 0, skippedUnread: 0, restored: false });
  assert.deepEqual(viewing.state.opened, []);

  const returns = fakeBackfill({
    convs: [{ cid: "c1", unread: false }, { cid: "c2", unread: false }, { cid: "c3", unread: false }],
    start: "c9",
    focusAfter: 1,
  });
  const r2 = await backfill(returns.env, 25);
  assert.deepEqual(returns.state.opened, ["c1"]);
  assert.equal(r2.opened, 1);
  assert.equal(returns.state.restoredTo, "c9");
});

test("backfill: emits phase 5 (restore start) then 6 (restore resolved) on finish (a2795 M22 beacons)", async () => {
  const f = fakeBackfill({
    convs: [{ cid: "c1", unread: false }, { cid: "c2", unread: false }],
    start: "c0",
  });
  const phases = [];
  f.env.phase = function (code) { phases.push(code); };
  await backfill(f.env, 25);
  // 1 enumerate, 2 enumerated, then 3/4 per conversation, then 5 restore-start and 6 restore-resolved last.
  assert.deepEqual(phases.slice(-2), [5, 6]);
  assert.ok(phases.indexOf(5) < phases.indexOf(6)); // a 5 with no 6 would be a restore hang
});

test("backfill: a newer pass (superseded) stops the loop at once but still restores and finishes", async () => {
  // The watchdog can free the lease and start a second pass; the generation guard must halt THIS pass so two
  // never open conversations together. Once superseded flips true, no further conversation opens, and the pass
  // still returns Scott to where he was and emits its restore beacons.
  const f = fakeBackfill({
    convs: [{ cid: "c1", unread: false }, { cid: "c2", unread: false }, { cid: "c3", unread: false }],
    start: "c0",
  });
  let newer = false;
  f.env.superseded = function () { return newer; };
  const phases = [];
  f.env.phase = function (code) { phases.push(code); };
  // Make a newer pass "start" right after the first conversation opens.
  const openConv = f.env.openConv;
  f.env.openConv = function (cid) { return openConv(cid).then(function (ok) { newer = true; return ok; }); };
  const r = await backfill(f.env, 25);
  assert.deepEqual(f.state.opened, ["c1"]); // c2/c3 never opened -- the newer pass took over
  assert.equal(f.state.restoredTo, "c0"); // still restored
  assert.deepEqual(phases.slice(-2), [5, 6]);
  assert.equal(r.opened, 1);
});

// ---- a2795: write channel (row-menu actions) ---------------------------------------------------

test("actionControl: archive matches 'Archive chat' but never 'Unarchive'", () => {
  const c = actionControl("archive");
  assert.ok(c.label.test("Archive chat"));
  assert.ok(!c.label.test("Unarchive chat")); // the label regex is anchored, so Unarchive never matches
  assert.ok(c.exclude.test("Unarchive")); // and the exclude is a belt-and-braces guard
  assert.equal(c.already, undefined); // NO idempotent word: it let openRowMenu report done with no click (a2884)
  assert.equal(c.code, 0); // numeric diag code (diag strings redact to lengths)
});

test("actionControl: mark-unread and mute map to their row-menu labels", () => {
  assert.ok(actionControl("unread").label.test("Mark as unread"));
  assert.ok(!actionControl("unread").label.test("Mark as read"));
  assert.equal(actionControl("unread").code, 1);
  assert.ok(actionControl("read").label.test("Mark as read"));
  assert.ok(!actionControl("read").label.test("Mark as unread"));
  assert.equal(actionControl("read").code, 7);
  assert.ok(actionControl("mute").label.test("Mute notifications"));
  assert.ok(!actionControl("mute").label.test("Unmute notifications")); // mute never matches Unmute
  assert.ok(actionControl("mute").exclude.test("Unmute notifications"));
  assert.equal(actionControl("mute").code, 2);
  assert.ok(actionControl("unmute").label.test("Unmute notifications"));
  assert.equal(actionControl("unmute").code, 3);
  // Mute is a TWO-step dialog: keep the pre-checked radio -> Next -> "Until I turn it back on" -> Mute.
  const muteSteps = actionControl("mute").steps;
  assert.equal(muteSteps.length, 3);
  assert.ok(muteSteps[0].test("Next"));
  assert.ok(muteSteps[1].test("Until I turn it back on"));
  assert.ok(muteSteps[2].test("Mute"));
  assert.ok(!muteSteps[2].test("Mute message notifications")); // anchored: the confirm button, not a radio
});

test("reportTaken: only words that say Messenger has the report count (a2923)", () => {
  for (const said of ["Thanks for letting us know", "Thank you for your report. Done", "We've received your report", "Report submitted",
    "Your report was sent", "Submitted to Messenger for review", "You\u2019ve reported Pat", "You reported this chat"]) assert.ok(reportTaken(said), said);
  for (const said of ["", "Submit", "Report", "Submitting your report", "Select a problem to report", "Spam Submit Cancel", "Something went wrong. Thanks",
    "Your report couldn\u2019t be sent", "Report not submitted. Try again", "Block Pat?",
    "This chat will be reported and sent for review"]) assert.ok(!reportTaken(said), said);
});

test("actionControl: unarchive matches 'Unarchive chat' and never 'Delete chat'", () => {
  const c = actionControl("unarchive");
  assert.ok(c.label.test("Unarchive chat"));
  assert.ok(!c.label.test("Delete chat"));
  assert.ok(c.exclude.test("Delete chat")); // guarded off the archived menu's only other item
  assert.equal(c.code, 6);
});

test("actionControl: delete matches 'Delete chat' and carries the confirm-dialog button regex", () => {
  const c = actionControl("delete");
  assert.ok(c.label.test("Delete chat"));
  assert.ok(!c.label.test("Delete message")); // anchored: only the chat-level control, never a message one
  assert.equal(c.code, 4);
  assert.ok(c.confirm.test("Delete chat")); // the dialog's button, as Messenger labels it (read live)
  assert.ok(c.confirm.test("Delete"));
  assert.ok(!c.confirm.test("Cancel"));
  assert.ok(!c.confirm.test("Delete message"));
});

test("actionControl: spam matches 'Report' and carries the Other -> Spam -> Submit step sequence", () => {
  const c = actionControl("spam");
  assert.ok(c.label.test("Report")); // the row-menu entry that opens the report flow
  assert.ok(c.exclude.test("Unreport"));
  assert.equal(c.code, 5);
  assert.equal(c.confirm, undefined); // it uses a multi-step sequence, not a single confirm
  assert.equal(c.steps.length, 2);
  assert.ok(c.steps[0].test("Other"));
  assert.ok(c.steps[1].test("Spam"));
  assert.ok(c.submit.test("Submit") && c.submit.test("Report")); // the final button reads either, and wants proof (a2923)
});

test("actionControl: a verb Messenger has no control for (star, trash) is null", () => {
  for (const verb of ["star", "trash", "unstar", "nonsense"]) {
    assert.equal(actionControl(verb), null);
  }
});

// A fake "Messages reactions" menu: each item is a [role=menuitemradio] with an inner <img alt> and an
// aria-checked. Mirrors the live DOM Prime mapped (the items carry no aria-label of their own).
function fakeReactionsMenu(items) {
  const nodes = items.map(function (it) {
    const img = it.alt == null ? null : { getAttribute: (a) => (a === "alt" ? it.alt : null) };
    return {
      querySelector: (sel) => (sel === "img[alt]" ? img : null),
      getAttribute: (a) => (a === "aria-checked" ? (it.checked ? "true" : "false") : null),
    };
  });
  return { querySelectorAll: (sel) => (sel === '[role="menuitemradio"]' ? nodes : []) };
}

test("REACTIONS: the six quick reactions, heart is the bare U+2764 with no variation selector", () => {
  assert.deepEqual(REACTIONS, ["❤", "😆", "😮", "😢", "😡", "👍"]);
  assert.equal(REACTIONS[0], "❤"); // no trailing ️ -- the live <img alt> carries no VS16
});

test("reactionItem: matches an emoji by its img alt and reports whether Scott already reacted", () => {
  const menu = fakeReactionsMenu([
    { alt: "❤", checked: false }, { alt: "😆", checked: true }, { alt: "👍", checked: false },
  ]);
  const thumb = reactionItem(menu, "👍");
  assert.ok(thumb && thumb.item);
  assert.equal(thumb.checked, false);
  assert.equal(reactionItem(menu, "❤").checked, false); // bare heart matches
  assert.equal(reactionItem(menu, "😆").checked, true); // already reacted -> a react must not click it
  assert.equal(reactionItem(menu, "😮"), null); // not offered in this menu
});

test("reactionItem: a null menu or missing emoji is null, never a throw", () => {
  assert.equal(reactionItem(null, "👍"), null);
  assert.equal(reactionItem(fakeReactionsMenu([{ alt: "👍", checked: false }]), ""), null);
});

test("requestClass: the Requests tab name classifies a row, unknown tabs don't misfile", () => {
  assert.equal(requestClass("Spam"), "spam");
  assert.equal(requestClass("You may know"), "request");
  assert.equal(requestClass("YOU MAY KNOW"), "request"); // case-insensitive
  assert.equal(requestClass("Chats"), ""); // a non-requests tab never classifies
  assert.equal(requestClass(""), "");
  assert.equal(requestClass(undefined), "");
});

test("isLeftGroupRow: a group 'left the group' system line is never a request (M22)", () => {
  assert.equal(isLeftGroupRow("Alex left the group"), true);
  assert.equal(isLeftGroupRow("You left the group."), true);
  assert.equal(isLeftGroupRow("Hey, are we still on for the group dinner?"), false); // ordinary message
  assert.equal(isLeftGroupRow(""), false);
  assert.equal(isLeftGroupRow(undefined), false);
});

test("listRow: a message-request row carries its request class onto the stored row", () => {
  const spam = listRow({ cid: "500", name: "Stranger", snippet: "hi", request: "spam" });
  assert.equal(spam.request, "spam");
  assert.equal(spam.source_thread_id, "500");
  // An ordinary list row omits request (so a flagless re-scrape never clobbers a stored flag).
  const plain = listRow({ cid: "501", name: "Tom", snippet: "hey" });
  assert.equal(plain.request, undefined);
});

// ---- Prime's coarse diag: counts-only open-thread bubble stats ---------------------------------

test("scrapeDiag: open-thread bubble counts ride through, content-free", () => {
  const diag = scrapeDiag({
    conversations: 5, rows: 7, unread: 2, failures: 0,
    removal: { floor: null, reason: "empty" },
    bubbles: { seen: 6, withMid: 5, text: 4, timed: 3, distinctSenders: 2, skippedNoText: 1, skippedTimeOnly: 1 },
    open: 1, host: "h", now: NOW,
  });
  assert.equal(diag.bubblesSeen, 6);
  assert.equal(diag.bubblesWithMid, 5);
  assert.equal(diag.bubblesText, 4);
  assert.equal(diag.bubblesTimed, 3);
  assert.equal(diag.bubblesDistinctSenders, 2);
  assert.equal(diag.bubblesSkippedNoText, 1);
  assert.equal(diag.bubblesSkippedTimeOnly, 1);
});

test("scrapeDiag: no bubble counts when no conversation is open", () => {
  const diag = scrapeDiag({
    conversations: 5, rows: 5, unread: 0, failures: 0,
    removal: { floor: null, reason: "empty" }, open: 0, host: "h", now: NOW,
  });
  assert.equal("bubblesSeen" in diag, false);
});

test("words: the same words read the same however Messenger's editor spaces and marks them, and no others do (a2830)", () => {
  assert.equal(words("Hello\u200b  there\nteam \u2764\ufe0f"), words("Hello there team \u2764"));
  assert.notEqual(words("Hello there team!"), words("Hello there team"));
  assert.equal(words(" \u200b\n"), "");
});

test("sameMessage: a bubble is matched as Messenger draws it, and never by an empty match (a2830)", () => {
  assert.equal(sameMessage("this is bold \u{1F642}", "this is *bold* :)"), true);
  assert.equal(sameMessage("this is bold too", "this is *bold*"), false);
  assert.equal(sameMessage("great \u{1F600} see you", "great :D see you"), true);
  assert.equal(sameMessage("hello?", "hello!"), false, "what Messenger doesn't change has to match");
  assert.equal(sameMessage("hello \u{1F44D}", "hello \u{1F4A3}"), false, "an emoji he chose is not another");
  assert.equal(sameMessage("a.b (c) see x_y", "*a.b* (c)\nsee x_y"), true);
  assert.equal(sameMessage("", "***"), false);
  assert.equal(sameMessage("\u{1F44D}", "\u{1F44D}"), true);
  assert.equal(sameMessage("\u{1F606}", "\u{1F44D}"), false);
  // An emoticon on its own is drawn as an emoji; other punctuation is not, and one emoji is never another.
  for (const typed of [":)", ":D", ";-)", "<3"]) assert.equal(sameMessage("\u{1F642}", typed), true, typed);
  assert.equal(sameMessage("\u{1F642}", "..."), false);
  assert.equal(sameMessage("ok", ":)"), false);
  assert.equal(sameMessage("ok \u{1F642}", ":)"), false);
});

test("parseReactions: harvests the known quick reactions from a badge, ignores body emoji noise (a2795 #18)", () => {
  // A single 👍 reaction badge.
  assert.equal(parseReactions("👍"), JSON.stringify([{ emoji: "👍", count: 1 }]));
  // A heart badge (bare U+2764, as Messenger's menu uses) even when rendered with a VS16 selector.
  assert.equal(parseReactions("❤️"), JSON.stringify([{ emoji: "❤", count: 1 }]));
  // Two distinct reactions, deduped and in the known order.
  assert.equal(parseReactions("reacted 😆 👍 👍"), JSON.stringify([{ emoji: "😆", count: 1 }, { emoji: "👍", count: 1 }]));
  // No known reaction -> "".
  assert.equal(parseReactions("See who reacted"), "");
  assert.equal(parseReactions(""), "");
});

// --- Who reacted: the Reactions dialog (a2898) -------------------------------------------------------

// A fake of the live Reactions dialog (read 2026-12-31): each person is a plain block (no list/row role) holding
// an avatar <svg><image>, a known-emoji <img alt>, a name leaf and a "Click to ..." hint; the tab header carries an
// emoji img but no avatar. Nodes expose just what the reader walks: parentElement, children, textContent,
// getAttribute and the two selectors it uses.
function fakeNode(text, kids = [], extra = {}) {
  const n = Object.assign({ textContent: text, children: kids, parentElement: null }, extra);
  kids.forEach((k) => { k.parentElement = n; });
  const all = () => kids.flatMap((k) => [k, ...(k._all ? k._all() : [])]);
  n._all = all;
  n.querySelectorAll = (sel) => {
    if (sel === "img[alt]") return all().filter((x) => x.tag === "img" && x.alt !== null);
    if (sel === "span, div") return all().filter((x) => x.tag === "div");
    return [];
  };
  n.querySelector = (sel) => (sel === "svg image, img:not([alt])" ? all().find((x) => x.tag === "avatar") || null : null);
  n.tag = n.tag || "div";
  return n;
}
function fakeImg(alt) { return fakeNode("", [], { tag: "img", alt, getAttribute: (a) => (a === "alt" ? alt : null) }); }
function fakeReactorRow(name, emoji, hint = "Click to view profile") {
  const kids = [fakeNode("", [], { tag: "avatar" })];
  if (emoji) kids.push(fakeNode("", [fakeImg(emoji)]));
  kids.push(fakeNode(name), fakeNode(hint));
  return fakeNode(name + hint, kids);
}
function fakeReactorDialog(rows, tabEmoji = "") {
  const tab = fakeNode("All " + rows.length, tabEmoji ? [fakeImg(tabEmoji), fakeNode("All " + rows.length)] : []);
  return fakeNode("", [tab, fakeNode("", rows)]);
}

test("reactionSig: a stable, order-free signature of a badge's emoji set", () => {
  assert.equal(reactionSig(JSON.stringify([{ emoji: "👍", count: 1 }, { emoji: "😆", count: 1 }])),
    reactionSig(JSON.stringify([{ emoji: "😆", count: 2 }, { emoji: "👍", count: 3 }]))); // order- and count-free
  assert.notEqual(reactionSig(JSON.stringify([{ emoji: "👍", count: 1 }])),
    reactionSig(JSON.stringify([{ emoji: "👍", count: 1 }, { emoji: "❤", count: 1 }]))); // a new emoji -> stale
  assert.equal(reactionSig(""), "");
  assert.equal(reactionSig("not json"), "");
});

test("readReactorDialog: names each reactor under the emoji they used, trimmed, deduped and ordered", () => {
  const dialog = fakeReactorDialog([
    fakeReactorRow("  June  Parrish \n", "😆"), // whitespace collapsed and trimmed to the name
    fakeReactorRow("Pat Lee", "👍"),
    fakeReactorRow("June Parrish", "😆"), // the same person twice (two tabs) -> one name
    fakeReactorRow("Ana", "👍"),
  ], "😆"); // the "All" tab's emoji img has no avatar beside it and names nobody
  assert.deepEqual(readReactorDialog(dialog), { "😆": ["June Parrish"], "👍": ["Pat Lee", "Ana"] });
});

test("readReactorDialog: Scott's own row ('Click to remove') reads You; non-names and emoji-less rows drop; never throws", () => {
  assert.deepEqual(readReactorDialog(fakeReactorDialog([
    fakeReactorRow("Uzoma N", "😆"), fakeReactorRow("Scott M", "😆", "Click to remove"),
  ])), { "😆": ["Uzoma N", "You"] });
  // A bare count, a system stand-in, no name, or no known reaction all contribute nothing.
  assert.deepEqual(readReactorDialog(fakeReactorDialog([
    fakeReactorRow("12", "👍"), fakeReactorRow("A participant", "👍"),
    fakeReactorRow("", "👍"), fakeReactorRow("Ana", ""),
  ])), {});
  assert.deepEqual(readReactorDialog(null), {});
  assert.deepEqual(readReactorDialog({}), {});
});

test("attachReactors: folds reactor names into the matching entries, leaves the rest as count-only", () => {
  const badge = JSON.stringify([{ emoji: "😆", count: 1 }, { emoji: "👍", count: 2 }]);
  assert.equal(attachReactors(badge, { "😆": ["June Parrish"] }),
    JSON.stringify([{ emoji: "😆", count: 1, reactors: ["June Parrish"] }, { emoji: "👍", count: 2 }]));
  // Nothing to add -> the input JSON is returned unchanged (never a spurious rewrite).
  assert.equal(attachReactors(badge, {}), badge);
  assert.equal(attachReactors(badge, { "❤": ["Nobody here"] }), badge); // emoji not on the badge
  assert.equal(attachReactors("", { "👍": ["Ana"] }), "");
});

// --- Settling ids and attachments, from the live page (a2795 M19 + media) ---------------------------------

test("isPending: an encrypted send still under its bare number is pending; both settled id forms are not", () => {
  assert.equal(isPending(true, "7000000000000000001", false, ""), true);
  assert.equal(isPending(true, "687900000@msgr.7000000000000000001", false, ""), false);
  assert.equal(isPending(true, "mid.$cAAAAexample", false, ""), false);
  assert.equal(isPending(false, "7000000000000000001", false, ""), false); // never skip someone else's message
});

test("supersededId: names the row a mid-send harvest stored for the same bubble", () => {
  const stray = messageRow({ cid: "42", body: "hi", sender: "You", rawId: "7000000000000000001", ts: 1 });
  const settled = messageRow({ cid: "42", body: "hi", sender: "You", rawId: "687900000@msgr.7000000000000000001", ts: 1 });
  assert.notEqual(stray.source_message_id, settled.source_message_id);
  assert.equal(settled.supersedes, stray.source_message_id);
  assert.equal(supersededId("42", "mid.$cAAAAexample"), "");
  const theirs = messageRow({ cid: "42", body: "hi", sender: "Sam", rawId: "687900000@msgr.7000000000000000001", ts: 1 });
  assert.equal("supersedes" in theirs, false);
});

test("readMedia: knows Messenger's own attachment lines and leaves pictures and prose alone", () => {
  const kindOf = (line) => (readMedia({ querySelector: () => null }, line)[0] || {}).kind;
  assert.equal(kindOf("One video attached"), "video");
  assert.equal(kindOf("3 videos attached"), "video");
  assert.equal(kindOf("One audio file attached"), "audio");
  assert.equal(kindOf("One file attached"), "file");
  assert.equal(kindOf("One rich content attachment attached"), "link");
  for (const line of ["One image attached", "One sticker attached", "the video I attached", "see you at 8", ""]) {
    assert.equal(kindOf(line), undefined, line);
  }
});

test("shareUrl: unwraps Facebook's redirect and refuses anything that is not a web address", () => {
  assert.equal(shareUrl("https://l.facebook.com/l.php?u=https%3A%2F%2Fexample.com%2Fa&h=x"), "https://example.com/a");
  assert.equal(shareUrl("https://www.facebook.com/share/r/abc/"), "https://www.facebook.com/share/r/abc/");
  assert.equal(shareUrl("https://l.facebook.com/l.php?u=javascript%3Aalert(1)"), "");
  assert.equal(shareUrl("javascript:alert(1)"), "");
  assert.equal(shareUrl(""), "");
});

// A bubble as the live page draws it: the new-tab share link, found by the selector the script uses.
function shareBubble(attrs, words) {
  const card = { textContent: words, getAttribute: (n) => attrs[n] || null };
  return { querySelector: (sel) => (sel === 'a[role="link"][target="_blank"][href]' ? card : null) };
}

test("readMedia: a plain chat's share is titled by its label, an encrypted one by the card's words", () => {
  const line = "One rich content attachment attached";
  assert.deepEqual(
    readMedia(shareBubble({ href: "https://www.facebook.com/share/r/abc/", "aria-label": "Open attachment, Trail  map" }, "Poster"), line),
    [{ kind: "link", url: "https://www.facebook.com/share/r/abc/", title: "Trail map" }],
  );
  assert.deepEqual(
    readMedia(shareBubble({ href: "https://www.facebook.com/share/r/abc/", "aria-label": "Open reel" }, "View on Facebook"), line),
    [{ kind: "link", url: "https://www.facebook.com/share/r/abc/", title: "View on Facebook" }],
  );
  const bare = { querySelector: () => null };
  assert.deepEqual(readMedia(bare, line), [{ kind: "link", url: "", title: "" }]);
  assert.deepEqual(readMedia(bare, "One audio file attached"), [{ kind: "audio", url: "", title: "" }]);
  assert.deepEqual(readMedia(shareBubble({ href: "https://example.com/" }, "x"), "look at https://example.com/"), []);
});

test("readMedia: a call's entry is named as the call, not as shared content", () => {
  const leaf = (words) => ({ children: [], textContent: words });
  const bubble = { // as the live page draws it: no link, a "Call again" button, the call and its length as text
    querySelector: (sel) => (sel === '[role="button"][aria-label="Call again"]' ? {} : null),
    querySelectorAll: () => [{ children: [{}], textContent: "Video call10 mins" }, leaf("You sent"), leaf("Video call"),
      leaf("10 mins"), leaf("Call again")],
  };
  assert.deepEqual(readMedia(bubble, "One rich content attachment attached"),
    [{ kind: "call", url: "", title: "Video call · 10 mins" }]);
});
