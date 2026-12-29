"use strict";

// Unit tests for planAfterPoll (extension/chrome/common.js): the decision the content script's
// long-poll makes after each /api/sync/wait response. The browser wiring (the long-poll fetch, the
// page reload) is skipped under node; only this pure helper runs here, and it is the source of truth
// for the branch that fixes the dead-worker-after-reload bug (a2808).

const test = require("node:test");
const assert = require("node:assert/strict");

const { planAfterPoll, RELOAD_SELF_DELAY_MS } = require("../../extension/chrome/common.js");

test("planAfterPoll: a reload signal relays it, reloads the page, and stops polling", () => {
  // The fix: on reload we do NOT re-open the long-poll (that would orphan-die when the extension
  // restarts). We reload the page so a fresh content script re-opens the poll and wakes the worker.
  assert.deepEqual(planAfterPoll({ sync: false, reload: true }), {
    relayReload: true,
    reloadPage: true,
    repoll: false,
  });
});

test("planAfterPoll: reload wins even when a sync or sweep rides the same response", () => {
  assert.deepEqual(planAfterPoll({ sync: true, sweep: { full: true }, reload: true }), {
    relayReload: true,
    reloadPage: true,
    repoll: false,
  });
});

test("planAfterPoll: an ordinary response just re-opens the poll, never reloads", () => {
  assert.deepEqual(planAfterPoll({ sync: true, reload: false }), {
    relayReload: false,
    reloadPage: false,
    repoll: true,
  });
  assert.deepEqual(planAfterPoll({ sync: false }), {
    relayReload: false,
    reloadPage: false,
    repoll: true,
  });
});

test("planAfterPoll: a null or empty response re-polls and never reloads", () => {
  assert.deepEqual(planAfterPoll(null), { relayReload: false, reloadPage: false, repoll: true });
  assert.deepEqual(planAfterPoll(undefined), { relayReload: false, reloadPage: false, repoll: true });
  assert.deepEqual(planAfterPoll({}), { relayReload: false, reloadPage: false, repoll: true });
});

test("planAfterPoll: the self-reload delay leaves the extension time to swap its build", () => {
  // Must be a positive wait: reloading the page before the new build is installed would load the old
  // content scripts (or none). Kept modest so recovery is prompt.
  assert.ok(RELOAD_SELF_DELAY_MS >= 1000, "delay should outlast an unpacked extension reload");
});
