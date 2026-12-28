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

const { whoamiReply } = require("../../extension/chrome/content.js");

test("whoamiReply: a tab whose page script saw a session reports session:true", () => {
  assert.deepEqual(whoamiReply("a@example.com", { session: true }), { account: "a@example.com", session: true });
});

test("whoamiReply: a timed-out or failed probe reports session:false, never throws", () => {
  // gm() resolves {status: 0, error: "session timed out"} when the page script never answers.
  assert.deepEqual(whoamiReply("a@example.com", { status: 0, error: "session timed out" }),
    { account: "a@example.com", session: false });
  assert.deepEqual(whoamiReply("a@example.com", undefined), { account: "a@example.com", session: false });
  assert.deepEqual(whoamiReply("a@example.com", { session: "yes" }), { account: "a@example.com", session: false });
});
