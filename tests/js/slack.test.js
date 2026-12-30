"use strict";

// Unit tests for the Slack DOM scraper's self-DM recipient rule (a2813). The content script's browser
// wiring is guarded off under node (no window), so only the pure helper runs here. The implementation
// is the source of truth. This is the path Prime's live test exercised: a message typed into the open
// Slack tab is scraped from the DOM, NOT through the web-API toLineFor path, so it needs its own rule.

const test = require("node:test");
const assert = require("node:assert/strict");

const { selfDmTo } = require("../../extension/chrome/slack-content.js");

test("selfDmTo: a self-DM titled '<name> (you)' addresses the line to me", () => {
  assert.equal(selfDmTo("dm", "Jordan Example (you)", "Jordan Example"), "me");
});

test("selfDmTo: the '(you)' marker alone is enough, even if the self name read differently", () => {
  // The live DOM may render the self name in a form that doesn't exactly match loggedInUserName();
  // Slack's explicit "(you)" suffix settles it regardless.
  assert.equal(selfDmTo("dm", "Jordan Example (you)", ""), "me");
});

test("selfDmTo: a self-DM titled with the bare self name addresses the line to me", () => {
  assert.equal(selfDmTo("dm", "Jordan Example", "Jordan Example"), "me");
});

test("selfDmTo: a DM with someone else is NOT self-addressed (keeps today's behaviour)", () => {
  assert.equal(selfDmTo("dm", "Alex Rivera", "Jordan Example"), "");
});

test("selfDmTo: a channel or group DM is never a self-DM, whatever its title", () => {
  assert.equal(selfDmTo("channel", "Jordan Example", "Jordan Example"), "");
  assert.equal(selfDmTo("mpim", "Jordan Example (you)", "Jordan Example"), "");
});

test("selfDmTo: missing title or self name yields no recipient (no false positive)", () => {
  assert.equal(selfDmTo("dm", "", "Jordan Example"), "");
  assert.equal(selfDmTo("dm", "Jordan Example", ""), "");
});
