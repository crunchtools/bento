// Unit tests for the web app's pure source/kind helpers (web/static/app.js). The file's DOM IIFE
// bails under node, so requiring it yields only the module-scope helpers -- the single predicate that
// decides "chat, not mail" and the account-kind label. The rest of the web UI (reply boxes, view
// modes, rendering) is exercised by the Playwright flow harness in tests/browser.
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { isChatSource, sourceCanSend, accountKindLabel, selfInitial, avatarTextColor } = require("../../web/static/app.js");

test("isChatSource: Slack, Messages and Messenger are chat; Gmail and the unknown are not", () => {
  assert.equal(isChatSource("slack"), true);
  assert.equal(isChatSource("messages"), true);
  assert.equal(isChatSource("messenger"), true);
  assert.equal(isChatSource("gmail"), false);
  assert.equal(isChatSource(""), false);
  assert.equal(isChatSource(undefined), false);
  assert.equal(isChatSource("Slack"), false); // exact token only
});

test("sourceCanSend: Gmail and Slack can send; Messages and Messenger are read-only", () => {
  assert.equal(sourceCanSend("gmail"), true);
  assert.equal(sourceCanSend("slack"), true); // Slack posts a reply into the thread
  assert.equal(sourceCanSend("messages"), false); // texts are read-only in Bento
  assert.equal(sourceCanSend("messenger"), false); // Messenger is a read-only mirror too
});

test("accountKindLabel: each known kind has its own label, unknown falls back to Gmail", () => {
  assert.equal(accountKindLabel("slack"), "Slack");
  assert.equal(accountKindLabel("messages"), "Messages");
  assert.equal(accountKindLabel("messenger"), "Messenger");
  assert.equal(accountKindLabel("gmail"), "Gmail");
  assert.equal(accountKindLabel(""), "Gmail");
  assert.equal(accountKindLabel(undefined), "Gmail");
});

test("selfInitial: name source uses the sent-Gmail identity name (Sam Rivera -> S)", () => {
  // The name/address are the identity from sent Gmail (server-resolved), not an account label.
  assert.equal(selfInitial("name", "", "Sam Rivera", "sam.rivera@example.com"), "S");
  assert.equal(selfInitial(undefined, "", "Sam Rivera", "sam.rivera@example.com"), "S"); // name is the default
  assert.equal(selfInitial("name", "", "  @sam ", ""), "S"); // leading non-alphanumerics stripped, cased
});

test("selfInitial: username source uses the address local part, not the identity name", () => {
  assert.equal(selfInitial("username", "", "Sam Rivera", "sam.rivera@example.com"), "S");
  assert.equal(selfInitial("username", "", "Sam Rivera", "quinn.lee@example.com"), "Q"); // username != name
  assert.equal(selfInitial("username", "", "", "handle"), "H"); // no @ -> the whole string
});

test("selfInitial: manual source uses the typed letter, uppercased; blank falls back to the name", () => {
  assert.equal(selfInitial("manual", "b", "Sam Rivera", "sam.rivera@example.com"), "B");
  assert.equal(selfInitial("manual", "  z ", "Sam Rivera", "sam.rivera@example.com"), "Z");
  assert.equal(selfInitial("manual", "", "Sam Rivera", "sam.rivera@example.com"), "S"); // blank -> name
});

test("selfInitial: name falls back to the username when there is no identity name", () => {
  assert.equal(selfInitial("name", "", "", "sam.rivera@example.com"), "S");
  assert.equal(selfInitial("name", "", "", ""), "?"); // nothing usable
});

test("avatarTextColor: a light background gets dark text, a dark one white", () => {
  assert.equal(avatarTextColor("#ffffff"), "#1f1f1f"); // Messenger white: the old blank disc is now readable
  assert.equal(avatarTextColor("#f0ab00"), "#1f1f1f"); // a light amber account colour
  assert.equal(avatarTextColor("#0066cc"), "#fff"); // a saturated blue
  assert.equal(avatarTextColor("#000000"), "#fff");
});

test("avatarTextColor: a non-hex background falls back to white", () => {
  assert.equal(avatarTextColor(""), "#fff");
  assert.equal(avatarTextColor("red"), "#fff");
  assert.equal(avatarTextColor(undefined), "#fff");
  assert.equal(avatarTextColor("#fff"), "#fff"); // 3-digit shorthand isn't accepted; safe default
});
