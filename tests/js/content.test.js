"use strict";

// Unit tests for the pure not-ready reply the Gmail content script sends when a mirror batch finds
// the tab not ready. The content script's browser wiring is skipped under node (no window), so only
// this pure helper runs here. The implementation is the source of truth.

const test = require("node:test");
const assert = require("node:assert/strict");

const { notReadyResults } = require("../../extension/chrome/content.js");

test("notReadyResults: every action is reported retry:true, not a bare failure", () => {
  const out = notReadyResults([{ id: 1, action: "archive" }, { id: 2, action: "relabel" }]);
  assert.deepEqual(out, [
    { id: 1, ok: false, retry: true, error: "Gmail session not ready" },
    { id: 2, ok: false, retry: true, error: "Gmail session not ready" },
  ]);
});

test("notReadyResults: keeps each action's id so the server can match the outcome", () => {
  const out = notReadyResults([{ id: 264 }]);
  assert.equal(out[0].id, 264);
  // retry:true is the whole point -- without it the server treats not-ready as a Gmail refusal and
  // burns the action's terminal tries, bouncing the mail back into the inbox.
  assert.equal(out[0].retry, true);
  assert.equal(out[0].ok, false);
});

test("notReadyResults: an empty or missing batch yields an empty reply, never throws", () => {
  assert.deepEqual(notReadyResults([]), []);
  assert.deepEqual(notReadyResults(undefined), []);
});
