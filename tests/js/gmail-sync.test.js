"use strict";

// Unit tests for what the Gmail page script reads out of Gmail's sync responses (a2821): the label
// catalog and the conversations. The browser wiring in gmail-sync.js is skipped under node (no
// window); only the exported parsers run here. The row shapes are the ones seen live.

const test = require("node:test");
const assert = require("node:assert/strict");

const { scanLabelCatalog, listIsWhole, parseThreads, parseDrafts } = require("../../extension/chrome/gmail-sync.js");

test("scanLabelCatalog: reads every catalog row, nested paths and empty labels included", () => {
  const row = (id, name, count) => [id, name, null, null, null, null, count, null];
  const root = [null, [[7, [row("^x_7", "Archives", 12), row("^x_9", "Customers/Acme", 0)]]]];
  assert.deepEqual(scanLabelCatalog(root), { "^x_7": "Archives", "^x_9": "Customers/Acme" });
});

test("scanLabelCatalog: a label whose name is all digits or symbols is still a label", () => {
  assert.deepEqual(scanLabelCatalog([["^x_3", "2026"]]), { "^x_3": "2026" });
});

test("scanLabelCatalog: a message's label list (tokens only) yields nothing", () => {
  const root = [[["msg-f:123", [1, "a@b.com", "A"], null, null, null, null, 0, null, null, "snip",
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
