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

test("selfInitial: name source uses his sent-Gmail name (Scott McCarty -> S)", () => {
  // The name/address are his identity from sent Gmail (server-resolved), not an account label.
  assert.equal(selfInitial("name", "", "Scott McCarty", "scott.mccarty@gmail.com"), "S");
  assert.equal(selfInitial(undefined, "", "Scott McCarty", "scott.mccarty@gmail.com"), "S"); // name is the default
  assert.equal(selfInitial("name", "", "  @scott ", ""), "S"); // leading non-alphanumerics stripped, cased
});

test("selfInitial: username source uses the address local part, not the display name", () => {
  assert.equal(selfInitial("username", "", "Scott McCarty", "smccarty@redhat.com"), "S");
  assert.equal(selfInitial("username", "", "Scott McCarty", "fatherlinux@example.com"), "F");
  assert.equal(selfInitial("username", "", "", "handle"), "H"); // no @ -> the whole string
});

test("selfInitial: manual source uses the typed letter, uppercased; blank falls back to the name", () => {
  assert.equal(selfInitial("manual", "b", "Scott McCarty", "smccarty@redhat.com"), "B");
  assert.equal(selfInitial("manual", "  z ", "Scott McCarty", "smccarty@redhat.com"), "Z");
  assert.equal(selfInitial("manual", "", "Scott McCarty", "smccarty@redhat.com"), "S"); // blank -> name
});

test("selfInitial: name falls back to the username when there is no display name", () => {
  assert.equal(selfInitial("name", "", "", "smccarty@redhat.com"), "S");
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
