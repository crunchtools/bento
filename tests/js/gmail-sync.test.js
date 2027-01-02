"use strict";

// Unit tests for what the Gmail page script reads out of Gmail's sync responses (a2821): the label
// catalog and the conversations. The browser wiring in gmail-sync.js is skipped under node (no
// window); only the exported parsers run here. The row shapes are the ones seen live.

const test = require("node:test");
const assert = require("node:assert/strict");

const { scanLabelCatalog, listIsWhole, draftRequest, parseThreads, parseDrafts, isInboxHash, inboxFolderBucket, inboxFolderCapture, freshInboxFolder, freshInboxFolderUnion, noteInboxLabels, capOldest, INBOX_LABELS_MAX } = require("../../extension/chrome/gmail-sync.js");

test("scanLabelCatalog: reads every catalog row, nested paths and empty labels included", () => {
  const row = (id, name, count) => [id, name, null, null, null, null, count, null];
  const root = [null, [[7, [row("^x_7", "Archives", 12), row("^x_9", "Customers/Acme", 0)]]]];
  assert.deepEqual(scanLabelCatalog(root), { "^x_7": "Archives", "^x_9": "Customers/Acme" });
});

test("scanLabelCatalog: a label whose name is all digits or symbols is still a label", () => {
  assert.deepEqual(scanLabelCatalog([["^x_3", "2026"]]), { "^x_3": "2026" });
});

test("scanLabelCatalog: a message's label list (tokens only) yields nothing", () => {
  const root = [[["msg-f:123", [1, "a@example.com", "A"], null, null, null, null, 0, null, null, "snip",
    ["^i", "^u", "^x_7"]], ["^x_7", "^x_8"], ["^x_7"]]];
  assert.deepEqual(scanLabelCatalog(root), {});
});

test("scanLabelCatalog: an id beside mail text is not a catalog row", () => {
  // Bento labels real mail with these ids, so a subject near an id must never become a label's name.
  assert.deepEqual(scanLabelCatalog([["A subject line", "^x_5"], [1, "^x_5", "A subject line"]]), {});
});

test("scanLabelCatalog: system labels are not user labels", () => {
  assert.deepEqual(scanLabelCatalog([["^i", "Inbox"], ["^x_", "Broken"]]), {});
});

test("scanLabelCatalog: non-array input and empty input yield an empty catalog", () => {
  assert.deepEqual(scanLabelCatalog(null), {});
  assert.deepEqual(scanLabelCatalog("nope"), {});
  assert.deepEqual(scanLabelCatalog([]), {});
});

test("scanLabelCatalog: keyed by id, so a rename seen later replaces the old path", () => {
  const catalog = Object.assign({}, scanLabelCatalog([["^x_7", "Old"], ["^x_9", "Keep"]]),
    scanLabelCatalog([["^x_7", "New"]]));
  assert.deepEqual(catalog, { "^x_7": "New", "^x_9": "Keep" });
});

// --- conversations: Gmail's two id forms -----------------------------------------------------------
// Mail that arrived is thread-f:/msg-f:<decimal>. Mail composed in Gmail is thread-a:/msg-a:r<n>, and
// only its hex slot (19 on the thread, 55 on the message) carries the id Bento and Gmail's links use.
const HEX = "1a2c43cf139689bc";
const DEC = BigInt("0x" + HEX).toString();

function message(native, hex, labels) {
  const m = new Array(60).fill(null);
  m[0] = native; m[1] = [1, "you@example.com", "You"]; m[6] = 1000; m[9] = "snip"; m[10] = labels; m[55] = hex;
  return m;
}
function thread(native, hex, messages) {
  const t = new Array(25).fill(null);
  t[0] = "Subject"; t[1] = "snip"; t[2] = 1000; t[3] = native; t[4] = messages; t[19] = hex;
  return t;
}

test("parseThreads: a conversation started in Gmail is read, keyed by its legacy id", () => {
  const [row] = parseThreads([[thread("thread-a:r-55", HEX, [message("msg-a:r-55", HEX, ["^i", "^f"])])]]);
  assert.equal(row.thread, DEC);
  assert.equal(row.native, "thread-a:r-55"); // what a change must name
  assert.deepEqual(row.messages.map((m) => [m.id, m.native]), [[DEC, "msg-a:r-55"]]);
});

test("parseThreads: Scott's reply inside a received conversation is kept", () => {
  const [row] = parseThreads([thread("thread-f:77", "4d", [
    message("msg-f:77", "4d", ["^i"]), message("msg-a:r9", HEX, ["^f"])])]);
  assert.equal(row.thread, "77");
  assert.deepEqual(row.messages.map((m) => m.id), ["77", DEC]);
});

test("parseThreads: an unsent draft is not a message of the conversation", () => {
  const rows = parseThreads([thread("thread-f:77", "4d", [
    message("msg-f:77", "4d", ["^i"]), message("msg-a:r9", HEX, ["^r"])])]);
  assert.deepEqual(rows[0].messages.map((m) => m.id), ["77"]);
  assert.deepEqual(parseThreads([thread("thread-a:r9", HEX, [message("msg-a:r9", HEX, ["^r"])])]), []);
});

test("parseThreads: a composed message without its legacy id is dropped, never guessed", () => {
  assert.deepEqual(parseThreads([thread("thread-a:r9", HEX, [message("msg-a:r9", null, ["^i"])])]), []);
  assert.deepEqual(parseThreads([thread("thread-a:r9", undefined, [message("msg-a:r9", HEX, ["^i"])])]), []);
});

test("parseDrafts: only the drafts of a conversation, thread-less compose drafts included", () => {
  const { threads, shapes } = parseDrafts([
    thread("thread-f:77", "4d", [message("msg-f:77", "4d", ["^i"]), message("msg-a:r9", HEX, ["^r"])]),
    thread(null, null, [message("msg-a:r8", "1a2c43cf139689bd", ["^r"])]),
  ]);
  assert.deepEqual(threads.map((t) => [t.thread, t.messages.length]), [["77", 1], ["", 1]]);
  assert.equal(threads[0].messages[0].id, DEC);
  assert.deepEqual(shapes, { "thread-f:": 1, "msg-f:": 1, "msg-a:": 2, "(none)": 1 });
});

test("listIsWhole: only Gmail's own \"no more\" counts, and anything unreadable is a cut-off list", () => {
  assert.equal(listIsWhole([0, null, null, 0]), true);
  assert.equal(listIsWhole([0, null, null, 1]), false);
  for (const odd of [[0, null, null], [0, null, null, null], [0, null, null, "0"], {}, null]) assert.equal(listIsWhole(odd), false);
});

test("isInboxHash: the inbox, paged or at the bare app root -- but no other folder", () => {
  for (const h of ["#inbox", "inbox", "#inbox/p2", "", undefined, null]) assert.equal(isInboxHash(h), true);
  for (const h of ["#sent", "#label/Orders", "#category/promotions", "#search/x", "#all", "#spam", "#inboxish"]) {
    assert.equal(isInboxHash(h), false);
  }
});

test("inboxFolderCapture: keeps an inbox fd load, ignores other folders and endpoints", () => {
  const root = [thread("thread-f:77", "4d", [message("msg-f:77", "4d", ["^i"])])];
  const snap = inboxFolderCapture("fd", "#inbox", root, 1000);
  assert.ok(snap);
  assert.equal(snap.at, 1000);
  assert.deepEqual(snap.threads.map((t) => t.thread), ["77"]);
  // Not the inbox, or not the fd endpoint -> no capture, so the caller keeps its last good one.
  assert.equal(inboxFolderCapture("fd", "#sent", root, 1000), null);
  assert.equal(inboxFolderCapture("fd", "#label/Orders", root, 1000), null);
  assert.equal(inboxFolderCapture("bv", "#inbox", root, 1000), null);
});

test("inboxFolderCapture: another folder's answer under an inbox address gives no inbox mail (a2904)", () => {
  // The address turns to #inbox before Sent's answer is in: only what Gmail labels as inbox counts.
  const root = [thread("thread-f:77", "4d", [message("msg-f:77", "4d", ["^f"])]),
    thread("thread-f:88", "58", [message("msg-f:88", "58", ["^f"]), message("msg-f:89", "59", ["^i"])])];
  assert.deepEqual(inboxFolderCapture("fd", "#inbox", root, 1000).threads.map((t) => t.thread), ["88"]);
});

test("noteInboxLabels: keeps Gmail's latest word on each message, and an answer without one changes nothing (a2904)", () => {
  const known = {};
  const hear = (...messages) => {
    noteInboxLabels(known, parseThreads([thread("thread-f:77", "4d", messages)]));
    return { ...known["77"] };
  };
  assert.deepEqual(hear(message("msg-f:77", "4d", ["^f"]), message("msg-f:78", "4e", ["^i"])), { 77: false, 78: true });
  assert.deepEqual(hear(message("msg-f:79", "4f", ["^f"])), { 77: false, 78: true, 79: false }); // only his new reply
  assert.deepEqual(hear(message("msg-f:78", "4e", [])), { 77: false, 78: true, 79: false });
  assert.deepEqual(hear(message("msg-f:78", "4e", ["^all"])), { 77: false, 78: false, 79: false }); // archived
});

test("noteInboxLabels: bounds the thread map, so a long-open tab (no MV3 recycle) can't grow it forever", () => {
  const known = Object.create(null);
  for (let i = 0; i < INBOX_LABELS_MAX + 50; i++) {
    noteInboxLabels(known, [{ thread: "t" + i, messages: [{ id: "m" + i, labels: ["^i"] }] }]);
  }
  assert.equal(Object.keys(known).length, INBOX_LABELS_MAX);
  assert.ok(!("t0" in known)); // the oldest threads were evicted
  assert.ok(("t" + (INBOX_LABELS_MAX + 49)) in known); // the most recent survive
});

test("noteInboxLabels: a re-seen thread is kept fresh, so an actively shown thread is never evicted", () => {
  const known = Object.create(null);
  noteInboxLabels(known, [{ thread: "keep", messages: [{ id: "m0", labels: ["^i"] }] }]);
  for (let i = 0; i < INBOX_LABELS_MAX + 10; i++) {
    noteInboxLabels(known, [{ thread: "f" + i, messages: [{ id: "x" + i, labels: ["^i"] }] }]);
    noteInboxLabels(known, [{ thread: "keep", messages: [{ id: "m1", labels: ["^i"] }] }]); // still on screen
  }
  assert.equal(Object.keys(known).length, INBOX_LABELS_MAX);
  assert.ok("keep" in known); // re-seen every round, so never the least-recent
  assert.equal(known.keep.m0, true); // its accumulated rows survive the move-to-end
});

test("capOldest: drops the oldest keys past the cap, so the told-set / inboxLabels can't grow for the tab's life", () => {
  const obj = Object.create(null);
  for (let i = 0; i < 10; i++) obj["k" + i] = true;
  capOldest(obj, 4);
  assert.deepEqual(Object.keys(obj), ["k6", "k7", "k8", "k9"]); // only the four most recent survive, in order
  capOldest(obj, 4); // already at the cap: a no-op
  assert.deepEqual(Object.keys(obj), ["k6", "k7", "k8", "k9"]);
  capOldest(obj, 0); // a zero cap clears it
  assert.deepEqual(Object.keys(obj), []);
});

test("freshInboxFolder: a snapshot is used while fresh and dropped once stale", () => {
  const snap = { threads: [], whole: true, at: 1000 };
  assert.equal(freshInboxFolder(snap, 1000 + 5000, 10000), snap); // within the ttl
  assert.equal(freshInboxFolder(snap, 1000 + 10000, 10000), snap); // exactly at the ttl (inclusive)
  assert.equal(freshInboxFolder(snap, 1000 + 10001, 10000), null); // past the ttl -> stale, not used
  assert.equal(freshInboxFolder(null, 5000, 10000), null); // nothing captured yet
});

test("inboxFolderBucket: Primary for the inbox, the token for a category tab, null for other folders (a2876)", () => {
  assert.equal(inboxFolderBucket("#inbox"), "primary");
  assert.equal(inboxFolderBucket("inbox"), "primary");
  assert.equal(inboxFolderBucket("#inbox/p2"), "primary");
  assert.equal(inboxFolderBucket(""), "primary");
  assert.equal(inboxFolderBucket("#category/promotions"), "promotions");
  assert.equal(inboxFolderBucket("category/Social"), "social");
  assert.equal(inboxFolderBucket("#CATEGORY/Updates"), "updates");
  for (const h of ["#sent", "#label/Orders", "#search/x", "#all", "#spam"]) {
    assert.equal(inboxFolderBucket(h), null);
  }
});

test("inboxFolderCapture: captures a category tab's fd load too, keyed by its token (a2876)", () => {
  const root = [thread("thread-f:88", "58", [message("msg-f:88", "58", ["^i"])])];
  const snap = inboxFolderCapture("fd", "#category/promotions", root, 1000);
  assert.ok(snap);
  assert.equal(snap.key, "promotions");
  assert.deepEqual(snap.threads.map((t) => t.thread), ["88"]);
  assert.equal(inboxFolderCapture("fd", "#inbox", root, 1000).key, "primary");
});

test("freshInboxFolderUnion: unions every fresh category bucket, deduped, and drops stale ones (a2876)", () => {
  const primary = { threads: [{ thread: "1" }, { thread: "2" }], at: 95000 };
  const promos = { threads: [{ thread: "2" }, { thread: "3" }], at: 95000 }; // shares thread 2
  const stale = { threads: [{ thread: "9" }], at: 1000 }; // older than the ttl at now=100000
  const union = freshInboxFolderUnion({ primary, promotions: promos, forums: stale }, 100000, 10000);
  assert.deepEqual(union.threads.map((t) => t.thread).sort(), ["1", "2", "3"]);
  assert.equal(freshInboxFolderUnion({}, 100000, 10000), null); // nothing captured
  assert.equal(freshInboxFolderUnion({ stale }, 100000, 10000), null); // only a stale bucket
});

const DRAFT = { draft: "msg-a:r42", thread: "thread-f:77", parent: "msg-f:78", from: "me@example.com", name: "Me", to: ["a@example.com"],
  cc: ["b@example.com"], subject: "Re: Hi", html: "<div>Sure ^f ^i</div>", length: 4, ts: 5 };
// Every Gmail label token in a request, leaving out the words Scott wrote.
const labelTokens = (request) => JSON.stringify(request).replace(DRAFT.html, "").match(/\^[a-z_0-9]+/g) || [];

test("draftRequest: writes, edits and discards one draft, in the slots Gmail's own reply box uses", () => {
  const change = (op) => {
    const request = draftRequest({ ...DRAFT, op }, 9);
    assert.equal(request[1].length, 1); // one operation...
    assert.equal(request[1][0].length, 1); // ...with one change...
    const [, [thread, slots]] = request[1][0][0];
    assert.equal(thread, "thread-f:77"); // ...to one conversation...
    const used = slots.map((v, i) => (v === null ? -1 : i)).filter((i) => i >= 0);
    assert.equal(used.length, 1); // ...of one kind
    return [used[0], slots[used[0]]];
  };
  const [create, made] = change("create");
  assert.deepEqual([create, made[0][0], made[1]], [1, "msg-a:r42", "msg-f:78"]);
  assert.deepEqual([made[0][2], made[0][3], made[0][6], made[0][7]], [[[1, "a@example.com"]], [[1, "b@example.com"]], 5, "Re: Hi"]);
  assert.equal(change("update")[0], 13);
  assert.deepEqual(change("discard"), [9, ["msg-a:r42"]]);
});

test("draftRequest: can never carry anything that sends", () => {
  // Every label it can name is one Gmail puts on an unsent draft: none is Sent, Inbox or Outbox.
  for (const op of ["create", "update"]) {
    const request = draftRequest({ ...DRAFT, op, labels: ["^f"], send: true, token: "t" }, 9);
    assert.deepEqual([...new Set(labelTokens(request))].sort(), ["^all", "^io_im", "^io_imc3", "^r", "^r_bt"]);
    assert.ok(!JSON.stringify(request).includes('"t"')); // an extra field handed in goes nowhere
  }
  assert.deepEqual(labelTokens(draftRequest({ ...DRAFT, op: "discard" }, 9)), []);
  // Any other operation, and any id that isn't a draft Bento could have made, builds nothing at all.
  for (const op of ["send", "", undefined, "mutate", "constructor"]) assert.equal(draftRequest({ ...DRAFT, op }, 9), null);
  for (const id of ["msg-f:42", "msg-a:s:42", "msg-a:r-42", "thread-f:1", "", undefined]) {
    for (const op of ["create", "update", "discard"]) assert.equal(draftRequest({ ...DRAFT, draft: id, op }, 9), null);
  }
  assert.equal(draftRequest({ ...DRAFT, op: "create", parent: "" }, 9), null);
});
