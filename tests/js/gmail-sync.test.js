"use strict";

// Unit tests for the label catalog the Gmail page script reads out of Gmail's own sync responses
// (a2821). The browser wiring in gmail-sync.js is skipped under node (no window); only the exported
// parser runs here. The row shape, [id, full path, ...], is the one seen live on both accounts.

const test = require("node:test");
const assert = require("node:assert/strict");

const { scanLabelCatalog } = require("../../extension/chrome/gmail-sync.js");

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
