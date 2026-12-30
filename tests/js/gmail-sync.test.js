"use strict";

// Unit tests for scanLabelCatalog, the pure walk the Gmail page script runs over Gmail's own sync
// responses to pull label name -> '^x_N' pairs out of the first sync stream (a2821). The browser
// wiring in gmail-sync.js is skipped under node (no window); only this exported helper runs here.
// The implementation is the source of truth. The exact catalog shape is Gmail's and not fully known,
// so the walk is a generous heuristic: a wrong guess is harmless because the server only caches a
// name that already maps a Gmail label for the account and ignores every other.

const test = require("node:test");
const assert = require("node:assert/strict");

const { scanLabelCatalog } = require("../../extension/chrome/gmail-sync.js");

test("scanLabelCatalog: pairs a user-label id with the name beside it", () => {
  const root = [5, [["^x_7", "Archives", 0, 12], ["^x_9", "Customers/Acme", 0, 3]]];
  assert.deepEqual(scanLabelCatalog(root), { Archives: "^x_7", "Customers/Acme": "^x_9" });
});

test("scanLabelCatalog: a message's label list (tokens only, no name) yields no pair", () => {
  // A message carries labels like ["^i", "^u", "^x_7"] with no human name -- must not mislead.
  const root = [[["msg-f:123", [1, "a@b.com", "A"], null, null, null, null, 0, null, null, "snip",
    ["^i", "^u", "^x_7"]]]];
  assert.deepEqual(scanLabelCatalog(root), {});
});

test("scanLabelCatalog: an array with two user-label ids is ambiguous and skipped", () => {
  assert.deepEqual(scanLabelCatalog([["^x_7", "^x_8", "Work"]]), {});
});

test("scanLabelCatalog: colours, token refs and non-letter strings are not taken as names", () => {
  // "#ffd6a5" (colour), "^i" (token) and "12345" (no letter) must all be rejected; only "Travel" wins.
  const root = [["^x_3", "#ffd6a5", "^i", "12345", "Travel"]];
  assert.deepEqual(scanLabelCatalog(root), { Travel: "^x_3" });
});

test("scanLabelCatalog: first name wins per id and the id is paired once", () => {
  // The same id reached twice keeps the first pairing; the second array is left alone.
  const root = [["^x_7", "Archives"], ["^x_7", "Archive (dup)"]];
  assert.deepEqual(scanLabelCatalog(root), { Archives: "^x_7" });
});

test("scanLabelCatalog: a multi-line blob (a snippet/body) is never a name", () => {
  assert.deepEqual(scanLabelCatalog([["^x_2", "line one\nline two"]]), {});
});

test("scanLabelCatalog: non-array input and empty input yield an empty map", () => {
  assert.deepEqual(scanLabelCatalog(null), {});
  assert.deepEqual(scanLabelCatalog("nope"), {});
  assert.deepEqual(scanLabelCatalog([]), {});
});
