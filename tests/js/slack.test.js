"use strict";

// Unit tests for the Slack content script's pure helpers (the browser wiring is guarded off under node,
// so only the pure helpers run; the implementation is the source of truth): the self-DM recipient rule
// (a2813), scraped from the open Slack tab, and bentoSlackThreadGuard, the check that stops a reply
// posting into the wrong conversation.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  selfDmTo,
  bentoSlackThreadGuard,
  bentoSlackRowUnread,
} = require("../../extension/chrome/slack-content.js");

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

const ROOT = "1735241234.001200";
const DM = "D0ABC123";
const CHAN = "C0XYZ789";

test("empty slack_channel skips the check (older drafts)", () => {
  // No conversation named: fall back to the workspace match the caller already did.
  assert.equal(bentoSlackThreadGuard("", null, null), "");
  assert.equal(bentoSlackThreadGuard("", ROOT, DM), "");
});

test("a channel-thread ts proceeds only when that exact thread is open", () => {
  assert.equal(bentoSlackThreadGuard(ROOT, ROOT, CHAN), "");
});

test("a ts refuses when no thread pane is open", () => {
  assert.equal(bentoSlackThreadGuard(ROOT, null, CHAN), "open the Slack thread before sending");
});

test("a ts refuses when a DIFFERENT thread is open (never posts to the wrong thread)", () => {
  assert.equal(
    bentoSlackThreadGuard(ROOT, "1735240000.000100", CHAN),
    "open the Slack thread before sending",
  );
});

test("a conversation id proceeds only when that conversation is open", () => {
  assert.equal(bentoSlackThreadGuard(DM, null, DM), "");
  assert.equal(bentoSlackThreadGuard(CHAN, null, CHAN), "");
});

test("a conversation id refuses when a DIFFERENT conversation is open", () => {
  assert.equal(
    bentoSlackThreadGuard(DM, null, "D0OTHER99"),
    "open the Slack conversation before sending",
  );
});

test("a conversation id refuses when nothing is open", () => {
  assert.equal(bentoSlackThreadGuard(DM, null, ""), "open the Slack conversation before sending");
});

test("a ts draft is never satisfied by an open conversation id (and vice versa)", () => {
  // The open page is the DM D0ABC123, but the draft wants a channel thread ts: no thread pane -> refuse.
  assert.equal(bentoSlackThreadGuard(ROOT, null, DM), "open the Slack thread before sending");
  // The open page is a thread (root ts), but the draft wants a DM: the conversation id doesn't match.
  assert.equal(bentoSlackThreadGuard(DM, ROOT, ""), "open the Slack conversation before sending");
});

// --- bentoSlackRowUnread: is a sidebar row unread? -------------------------------------------------

test("a visible unread/mention marker makes the row unread", () => {
  assert.equal(bentoSlackRowUnread("p-channel_sidebar__channel", "general", true), true);
});

test("an --unread or --mention class modifier makes the row unread", () => {
  assert.equal(bentoSlackRowUnread("p-channel_sidebar__channel--unread", "general", false), true);
  assert.equal(bentoSlackRowUnread("p-channel_sidebar__channel--mention", "general", false), true);
});

test("an aria-label naming unread / a mention / new items makes the row unread", () => {
  assert.equal(bentoSlackRowUnread("", "Jane Doe, unread", false), true);
  assert.equal(bentoSlackRowUnread("", "general, 2 new items", false), true);
  assert.equal(bentoSlackRowUnread("", "team, 1 mention", false), true);
});

test("a plain read row is not unread", () => {
  assert.equal(bentoSlackRowUnread("p-channel_sidebar__channel", "general", false), false);
  assert.equal(bentoSlackRowUnread("", "", false), false);
});
