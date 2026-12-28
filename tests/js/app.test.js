// Unit tests for the web app's pure source/kind helpers (web/static/app.js). The file's DOM IIFE
// bails under node, so requiring it yields only the module-scope helpers -- the single predicate that
// decides "chat, not mail" and the account-kind label. The rest of the web UI (reply boxes, view
// modes, rendering) is exercised by the Playwright flow harness in tests/browser.
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { isChatSource, accountKindLabel } = require("../../web/static/app.js");

test("isChatSource: Slack and Messages are chat; Gmail and the unknown are not", () => {
  assert.equal(isChatSource("slack"), true);
  assert.equal(isChatSource("messages"), true);
  assert.equal(isChatSource("gmail"), false);
  assert.equal(isChatSource(""), false);
  assert.equal(isChatSource(undefined), false);
  assert.equal(isChatSource("Slack"), false); // exact token only
});

test("accountKindLabel: each known kind has its own label, unknown falls back to Gmail", () => {
  assert.equal(accountKindLabel("slack"), "Slack");
  assert.equal(accountKindLabel("messages"), "Messages");
  assert.equal(accountKindLabel("gmail"), "Gmail");
  assert.equal(accountKindLabel(""), "Gmail");
  assert.equal(accountKindLabel(undefined), "Gmail");
});
