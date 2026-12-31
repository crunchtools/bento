"use strict";

// Unit tests for the feedback vocabulary (#121 step 2): the pure bentoOpState helper and the row / thread /
// toast descriptors it feeds. No DOM: the vocabulary returns plain data so the wiring (step 4) can render it.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  bentoOpState,
  bentoOpForRow,
  bentoRowFeedback,
  bentoThreadFeedback,
  bentoRefusedToast,
  BENTO_SYNCED_FADE_MS,
  BENTO_IN_PLATFORM_MS,
} = require("../../web/static/app-opstate.js");

const ROW = { thread_id: "gmail:abc" };
function ops(state, extra) {
  return { "k-1": Object.assign({ state: state, source: "gmail", tier: "native", targets: ["gmail:abc"] }, extra || {}) };
}

// ---- bentoOpState: the four states ----

test("bentoOpState: no op targeting the row is the default 'bento' state", () => {
  assert.equal(bentoOpState(ROW, {}), "bento");
  assert.equal(bentoOpState(ROW, ops("queued", { targets: ["gmail:other"] })), "bento");
});

test("bentoOpState: a held or queued op is 'pending'", () => {
  assert.equal(bentoOpState(ROW, ops("queued")), "pending");
  assert.equal(bentoOpState(ROW, ops("held")), "pending");
});

test("bentoOpState: a done op is 'synced'", () => {
  assert.equal(bentoOpState(ROW, ops("done")), "synced");
});

test("bentoOpState: a failed op is 'failed'", () => {
  assert.equal(bentoOpState(ROW, ops("failed")), "failed");
});

test("bentoOpState: a bento-tier action never shows pending or synced", () => {
  assert.equal(bentoOpState(ROW, ops("queued", { tier: "bento" })), "bento");
  assert.equal(bentoOpState(ROW, ops("done", { tier: "bento" })), "bento");
});

test("bentoOpState: a failure wins over a pending op on the same row", () => {
  const both = Object.assign(ops("queued"), {
    "k-2": { state: "failed", source: "gmail", tier: "native", reason: "rate limited", targets: ["gmail:abc"] },
  });
  assert.equal(bentoOpState(ROW, both), "failed");
  assert.equal(bentoOpForRow(ROW, both).reason, "rate limited");
});

// ---- the row vocabulary: two glyphs only, the ring and the dot ----

test("row feedback: ring while pending, with a platform-named caption", () => {
  const fb = bentoRowFeedback(ROW, ops("queued"), "Gmail");
  assert.equal(fb.mark, "ring");
  assert.equal(fb.fading, false);
  assert.equal(fb.caption, "Pending in Gmail");
});

test("row feedback: a held op's caption points at the sleeping tab", () => {
  assert.equal(bentoRowFeedback(ROW, ops("held"), "Gmail").caption, "Waiting for your Gmail tab");
});

test("row feedback: the ring fades on synced, the dot shows on failed, nothing on bento", () => {
  assert.deepEqual(bentoRowFeedback(ROW, ops("done"), "Gmail"), { state: "synced", mark: "ring", fading: true, caption: "" });
  assert.deepEqual(bentoRowFeedback(ROW, ops("failed"), "Gmail"), { state: "failed", mark: "dot", fading: false, caption: "" });
  assert.deepEqual(bentoRowFeedback(ROW, {}, "Gmail"), { state: "bento", mark: null, fading: false, caption: "" });
});

// ---- the thread vocabulary ----

test("thread feedback: ring pending, muted 'In <Platform>' for 2 s on synced, banner on failed", () => {
  assert.equal(bentoThreadFeedback(ROW, ops("queued"), "Gmail").mark, "ring");
  const synced = bentoThreadFeedback(ROW, ops("done"), "Gmail");
  assert.equal(synced.text, "In Gmail");
  assert.equal(synced.holdMs, BENTO_IN_PLATFORM_MS);
  const sent = bentoThreadFeedback(ROW, ops("done", { kind: "send" }), "Gmail");
  assert.equal(sent.text, "Sent");
  const failed = bentoThreadFeedback(ROW, ops("failed", { reason: "quota exceeded" }), "Gmail");
  assert.equal(failed.mark, "dot");
  assert.deepEqual(failed.banner, { text: "Gmail refused: quota exceeded", action: "Try again" });
});

// ---- the refused toast ----

test("refused toast: names the platform and reason, offers Put back / Try again, and sticks; null otherwise", () => {
  const toast = bentoRefusedToast(ROW, ops("failed", { reason: "quota exceeded" }), "Gmail");
  assert.equal(toast.text, "Gmail refused: quota exceeded. Put back");
  assert.equal(toast.action, "Try again");
  assert.equal(toast.sticky, true);
  assert.equal(bentoRefusedToast(ROW, ops("queued"), "Gmail"), null);
});

test("the synced ring fade is a short, fixed duration", () => {
  assert.equal(BENTO_SYNCED_FADE_MS, 300);
});
