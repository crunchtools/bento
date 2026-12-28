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

const { inboxCategories } = require("../../extension/chrome/content.js");

test("inboxCategories: groups each message's hex under its category, across both label families", () => {
  const out = inboxCategories([
    { hex: "a1", labels: ["^i", "^smartlabel_promo"] },
    { hex: "a2", labels: ["^sq_ig_i_social"] },         // the older family maps too
    { hex: "a3", labels: ["^i", "^u"] },               // Primary -> no non-primary category
    { hex: "a4", labels: ["^smartlabel_promo"] },       // a second promotion
    { hex: "a5", labels: [] },                           // no labels -> uncategorised
    { hex: "a6", labels: ["^smartlabel_notification"] }, // Updates
    { hex: "a7", labels: ["^smartlabel_group"] },        // Forums
    { hex: "a8", labels: ["^i", "^u", "^smartlabel_personal"] }, // Primary marker -> not emitted
    { hex: "a9", labels: ["^x_42"] },                    // a user label is not a category
  ]);
  assert.deepEqual(out.categories, {
    promotions: ["a1", "a4"],
    social: ["a2"],
    updates: ["a6"],
    forums: ["a7"],
  });
});

test("inboxCategories: a message sits in at most one category, decided by label order", () => {
  const out = inboxCategories([{ hex: "a1", labels: ["^smartlabel_social", "^smartlabel_promo"] }]);
  assert.deepEqual(out.categories.social, ["a1"]);
  assert.deepEqual(out.categories.promotions, []);
});

test("inboxCategories: categoryShapes tallies every category-looking id, even an unknown family", () => {
  const out = inboxCategories([
    { hex: "a1", labels: ["^i", "^smartlabel_promo"] },
    { hex: "a2", labels: ["^smartlabel_promo"] },
    { hex: "a3", labels: ["^sq_ig_i_social"] },
    // An id Bento does not map yet must still surface in the diag so the real string is confirmed...
    { hex: "a4", labels: ["^smartlabel_newfangled"] },
  ]);
  assert.deepEqual(out.categoryShapes, {
    "^smartlabel_promo": 2,
    "^sq_ig_i_social": 1,
    "^smartlabel_newfangled": 1,
  });
  // ...while an unmapped id adds no category membership.
  assert.deepEqual(out.categories, { promotions: ["a1", "a2"], social: ["a3"], updates: [], forums: [] });
});

test("inboxCategories: empty, missing, or malformed input is safe and never throws", () => {
  assert.deepEqual(inboxCategories([]).categories,
    { promotions: [], social: [], updates: [], forums: [] });
  assert.deepEqual(inboxCategories([]).categoryShapes, {});
  assert.deepEqual(inboxCategories(undefined).categoryShapes, {});
  // A cell missing hex or labels is skipped, not a crash.
  const out = inboxCategories([{ labels: ["^smartlabel_promo"] }, { hex: "a1" }, null]);
  assert.deepEqual(out.categories.promotions, []); // no hex -> not added to a category
  assert.deepEqual(out.categoryShapes, { "^smartlabel_promo": 1 }); // but still tallied
});
