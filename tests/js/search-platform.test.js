"use strict";

// Platform phrase-search helpers (a2871): the searchable-account selection, the per-source status-strip
// model, and the DOM-free poll loop. All pure / dependency-injected, so they cover the runSearch
// orchestration without a browser -- the DOM wiring itself is exercised by the Playwright flow suite.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { searchableAccounts, noWebSearchNotices, searchStripRows, runPlatformSearch, _setSources } = require("../../web/static/app.js");

// The declarations as GET /api/sources serves them, reduced to the one new field these helpers read
// (``search`` = this source has a web history search Bento can drive). gmail and slack can; Google Messages
// is a chat source that CANNOT (its web app has no message search, a2943); a hypothetical "noindex" source
// can't either. Loaded by hand under node, as app-shell's fetch does in the browser.
const SOURCES = {
  gmail: { id: "gmail", label: "Gmail", search: true },
  slack: { id: "slack", label: "Slack", search: true },
  messages: { id: "messages", label: "Google Messages", search: false },
  noindex: { id: "noindex", label: "No Index", search: false },
};
_setSources(SOURCES);

test("noWebSearchNotices: a chat source with no web search gets a notice; a searchable or non-chat one does not (a2943)", () => {
  const accounts = [
    { address: "messages", kind: "messages", enabled: true },  // chat source, no web search -> notice
    { address: "me@example.com", kind: "gmail", enabled: true }, // searchable -> no notice
    { address: "messages2", kind: "messages", enabled: true },  // same kind -> deduped, one notice
    { address: "ni", kind: "noindex", enabled: true },          // no web search but NOT a chat source -> no notice
    { address: "off", kind: "messages", enabled: false },       // disabled -> out
    { address: "", kind: "messages", enabled: true },           // no address -> out
  ];
  assert.deepEqual(noWebSearchNotices(accounts, SOURCES), [{ kind: "messages", label: "Google Messages" }]);
  // Google Messages IS web-searchable is the bug this fixes: it must not be picked as a searchable account.
  assert.deepEqual(searchableAccounts(accounts, SOURCES).map((a) => a.address), ["me@example.com"]);
  // Fail closed when the declarations never loaded: no descriptor -> no notice.
  assert.deepEqual(noWebSearchNotices(accounts, {}), []);
  assert.deepEqual(noWebSearchNotices(null, SOURCES), []);
});

test("searchableAccounts: enabled, approved accounts whose source declares search:true", () => {
  const accounts = [
    { address: "me@example.com", kind: "gmail", enabled: true },
    { address: "slack", kind: "slack", enabled: true },
    { address: "off@example.com", kind: "gmail", enabled: false }, // disabled -> out
    { address: "ni", kind: "noindex", enabled: true },             // source can't search -> out
    { address: "", kind: "gmail", enabled: true },                 // no address -> out
    { address: "nokind", kind: "", enabled: true },                // no kind -> out
    { address: "unknown", kind: "whatsthis", enabled: true },      // no descriptor -> fail closed
  ];
  const picked = searchableAccounts(accounts, SOURCES).map((a) => a.address);
  assert.deepEqual(picked, ["me@example.com", "slack"]);
  // Fail closed when the declarations never loaded: no descriptor -> nothing is searchable.
  assert.deepEqual(searchableAccounts(accounts, {}), []);
  assert.deepEqual(searchableAccounts(null, SOURCES), []);
});

test("searchStripRows: one row per SOURCE label, deduped, with folded state and hit counts", () => {
  // Two Slack accounts + one Gmail submitted; the strip shows ONE Slack row (deduped by kind, by label).
  const submitted = [
    { address: "slackA", kind: "slack" },
    { address: "me@example.com", kind: "gmail" },
    { address: "slackB", kind: "slack" },
  ];
  // Mid-search: Gmail done with 2 hits, one Slack account running and the other not yet reported.
  const status = {
    accounts: [
      { account: "me@example.com", state: "done", found: 2 },
      { account: "slackA", state: "running", found: 0 },
    ],
    done: false,
  };
  const rows = searchStripRows(submitted, status, SOURCES, false);
  assert.deepEqual(rows, [
    { kind: "slack", label: "Slack", state: "running", found: 0 }, // one account running, one unreported
    { kind: "gmail", label: "Gmail", state: "done", found: 2 },
  ]);

  // Both Slack accounts done: the Slack row settles to done and sums their hits (1 + 3).
  const allSlack = {
    accounts: [
      { account: "slackA", state: "done", found: 1 },
      { account: "slackB", state: "done", found: 3 },
      { account: "me@example.com", state: "done", found: 0 },
    ],
    done: true,
  };
  assert.deepEqual(searchStripRows(submitted, allSlack, SOURCES, false), [
    { kind: "slack", label: "Slack", state: "done", found: 4 },
    { kind: "gmail", label: "Gmail", state: "done", found: 0 },
  ]);

  // No status yet (first paint): every row spins.
  assert.deepEqual(searchStripRows(submitted, null, SOURCES, false).map((r) => r.state),
    ["running", "running"]);

  // Past the deadline with a source still unreported: it settles to "unreachable", not forever-spinning.
  const stuck = { accounts: [{ account: "me@example.com", state: "done", found: 0 }], done: false };
  const atDeadline = searchStripRows(submitted, stuck, SOURCES, true);
  assert.equal(atDeadline.find((r) => r.kind === "slack").state, "unreachable");
  assert.equal(atDeadline.find((r) => r.kind === "gmail").state, "done");

  // Labels come from the descriptor, never the kind id, when one is declared.
  assert.equal(searchStripRows([{ address: "slackA", kind: "slack" }], null, SOURCES, false)[0].label, "Slack");
});

// A test harness for the DOM-free loop: fixed getStatus answers, an instant sleep, a controllable clock,
// and recording renderStrip. `seqRef.v` is the live load token; bumping it mid-run models a new search.
function harness(statuses, opts) {
  opts = opts || {};
  const seqRef = { v: 1 };
  const clock = { t: 0 };
  const calls = { status: 0, strip: [], refresh: 0 };
  return {
    seqRef: seqRef,
    clock: clock,
    calls: calls,
    run: () => runPlatformSearch({
      query: "phrase",
      submitted: [{ address: "slack", kind: "slack" }],
      sources: SOURCES,
      seq: 1,
      currentSeq: () => seqRef.v,
      getStatus: () => {
        const i = Math.min(calls.status, statuses.length - 1);
        calls.status += 1;
        if (opts.onStatus) opts.onStatus(seqRef, clock, calls);
        return Promise.resolve(statuses[i]);
      },
      refreshThreads: () => { calls.refresh += 1; return Promise.resolve(); },
      renderStrip: (rows, meta) => { calls.strip.push({ rows: rows, meta: meta }); },
      sleep: () => Promise.resolve(),
      now: () => clock.t,
      intervalMs: 1500,
      deadlineMs: 90000,
    }),
  };
}

test("searchStripRows: what a source lists but Bento couldn't check rides on its row, and only then (a2968)", () => {
  const ann = { name: "Ann Lee", url: "https://www.example.com/1", unread: true };
  const status = { accounts: [{ account: "me@example.com", state: "done", found: 0 }, { account: "slackA", state: "done", found: 1, unchecked: [ann] }], done: true };
  const rows = searchStripRows([{ address: "slackA", kind: "slack" }, { address: "me@example.com", kind: "gmail" }], status, SOURCES, false, true);
  assert.deepEqual(rows, [{ kind: "slack", label: "Slack", state: "done", found: 1, unchecked: [ann] }, { kind: "gmail", label: "Gmail", state: "done", found: 0 }]);
});

test("runPlatformSearch stops the moment the status reports done", async () => {
  const h = harness([
    { accounts: [{ account: "slack", state: "running", found: 0 }], done: false },
    { accounts: [{ account: "slack", state: "done", found: 1 }], done: true },
  ]);
  await h.run();
  // Two polls: the first (not done) loops, the second (done) returns. It does not keep polling.
  assert.equal(h.calls.status, 2);
  // Re-fetches the list only once -- on the tick the found count grew from 0 to 1 -- not every tick, so a
  // search that turns up nothing fires no extra list fetch (keeps other flows' request assertions honest).
  assert.equal(h.calls.refresh, 1);
  const last = h.calls.strip[h.calls.strip.length - 1];
  assert.equal(last.meta.done, true);
  assert.equal(last.rows[0].state, "done");
  assert.equal(last.rows[0].found, 1);
});

test("runPlatformSearch abandons the loop when the load seq changes (new search / clearSearch)", async () => {
  // Bump the seq during the first getStatus: the guard after the await catches it, so the loop stops and
  // never polls again -- a stale loop must not touch a fresh view.
  const h = harness(
    [{ accounts: [{ account: "slack", state: "running", found: 0 }], done: false }],
    { onStatus: (seqRef) => { seqRef.v = 2; } },
  );
  await h.run();
  assert.equal(h.calls.status, 1); // polled once, then the seq-change guard stopped it
  assert.equal(h.seqRef.v, 2);
});

// A promise whose resolution the test controls, for the submit-phase ordering tests.
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise: promise, resolve: resolve };
}

// Drive runPlatformSearch's submit phase with a controllable submit and submit-wait. ``submit`` resolves when
// ``submitGate`` does; the submit-wait timer (sleep for submitWaitMs) resolves when ``timeoutGate`` does; the
// inter-poll sleep is instant. getStatus (counted) reports done at once, so the loop ends after one poll.
function submitHarness() {
  const seqRef = { v: 1 };
  const submitGate = deferred();
  const timeoutGate = deferred();
  const calls = { status: 0, submits: 0 };
  const run = runPlatformSearch({
    query: "phrase",
    submitted: [{ address: "slack", kind: "slack" }],
    sources: SOURCES,
    seq: 1,
    currentSeq: () => seqRef.v,
    submit: () => { calls.submits += 1; return submitGate.promise; },
    submitWaitMs: 5000,
    getStatus: () => { calls.status += 1; return Promise.resolve({ accounts: [{ account: "slack", state: "done", found: 0 }], done: true }); },
    refreshThreads: () => Promise.resolve(),
    renderStrip: () => undefined,
    sleep: (ms) => (ms >= 5000 ? timeoutGate.promise : Promise.resolve()),
    now: () => 0,
    intervalMs: 1500,
    deadlineMs: 90000,
  });
  return { seqRef, submitGate, timeoutGate, calls, run };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("runPlatformSearch does not poll status until every submit has settled (a2871 gatehouse)", async () => {
  const h = submitHarness();
  await flush();
  assert.equal(h.calls.submits, 1); // the search was submitted
  assert.equal(h.calls.status, 0); // ...but status is not polled while the submit is still in flight
  h.submitGate.resolve(); // the submit lands
  await h.run;
  assert.equal(h.calls.status, 1); // now it polls
});

test("runPlatformSearch does not hang when a submit never settles -- the wait is bounded (a2871 gatehouse)", async () => {
  const h = submitHarness(); // submitGate is never resolved: the submit request hangs
  await flush();
  assert.equal(h.calls.status, 0); // waiting on the submit...
  h.timeoutGate.resolve(); // ...until the bounded submit-wait fires
  await h.run;
  assert.equal(h.calls.status, 1); // the loop still started and reached a poll
});

test("runPlatformSearch abandons a stale search if the seq changes before the submits settle (a2871 gatehouse)", async () => {
  const h = submitHarness();
  await flush();
  h.seqRef.v = 2; // a newer search / clearSearch won while submitting
  h.submitGate.resolve();
  await h.run;
  assert.equal(h.calls.status, 0); // the post-submit seq guard stopped it before any poll
});

test("runPlatformSearch settles at the deadline rather than spinning forever on a silent source", async () => {
  // The source never reports done; once the clock passes the deadline the loop returns with the row
  // settled to unreachable, so the UI shows a clear end instead of an eternal spinner. The clock is
  // advanced past the deadline during the first poll (after `start` is captured), so elapsed >= deadline.
  const h = harness(
    [{ accounts: [{ account: "slack", state: "running", found: 0 }], done: false }],
    { onStatus: (seqRef, clock) => { clock.t = 90000; } },
  );
  await h.run();
  assert.equal(h.calls.status, 1);
  const last = h.calls.strip[h.calls.strip.length - 1];
  assert.equal(last.meta.atDeadline, true);
  assert.equal(last.rows[0].state, "unreachable");
});

test("searchStripRows: an unreported source settles to unreachable once the phrase is done, not forever-running", () => {
  const submitted = [{ address: "slackA", kind: "slack" }, { address: "me@example.com", kind: "gmail" }];
  // The server called the whole phrase done with only Slack tracked -- gmail's submit was never recorded.
  const status = { accounts: [{ account: "slackA", state: "done", found: 2 }], done: true };
  assert.deepEqual(searchStripRows(submitted, status, SOURCES, false, true), [
    { kind: "slack", label: "Slack", state: "done", found: 2 },
    { kind: "gmail", label: "Gmail", state: "unreachable", found: 0 }, // settled, not left spinning
  ]);
  // Before the phrase is done the same unreported source is still legitimately running.
  assert.equal(searchStripRows(submitted, status, SOURCES, false, false).find((r) => r.kind === "gmail").state, "running");
});

test("searchStripRows: a source whose account came back unasked folds to unasked, even before the deadline (a2923)", () => {
  const submitted = [{ address: "me@example.com", kind: "gmail" }];
  // The worker gave up on a busy tab and reported the account unasked: a settled per-account state, so the
  // source folds to "unasked" at once -- no need to wait for the deadline, and it is NOT "unreachable".
  const status = { accounts: [{ account: "me@example.com", state: "unasked", found: 0 }], done: true };
  assert.deepEqual(searchStripRows(submitted, status, SOURCES, false, false), [
    { kind: "gmail", label: "Gmail", state: "unasked", found: 0 },
  ]);
});

test("searchStripRows: two accounts of one kind -- unasked + done folds to unasked and still sums the hits (a2923)", () => {
  const submitted = [{ address: "slackA", kind: "slack" }, { address: "slackB", kind: "slack" }];
  // slackA never ran (busy), slackB ran and found 3: the row settles to "unasked" (some account didn't run,
  // none is still running) yet the 3 hits slackB folded in are still summed onto it.
  const status = { accounts: [
    { account: "slackA", state: "unasked", found: 0 },
    { account: "slackB", state: "done", found: 3 },
  ], done: true };
  assert.deepEqual(searchStripRows(submitted, status, SOURCES, false, false), [
    { kind: "slack", label: "Slack", state: "unasked", found: 3 },
  ]);
});

test("searchStripRows: an unsearched source's row carries why, by its first account that says (a2927)", () => {
  const submitted = [{ address: "slackA", kind: "slack" }, { address: "slackB", kind: "slack" }, { address: "slackC", kind: "slack" }];
  const status = { accounts: [
    { account: "slackA", state: "done", found: 3 },
    { account: "slackB", state: "unasked", found: 0, reason: "no_tab" },
    { account: "slackC", state: "unasked", found: 0, reason: "no_answer" },
  ], done: true };
  assert.deepEqual(searchStripRows(submitted, status, SOURCES, false, false), [
    { kind: "slack", label: "Slack", state: "unasked", found: 3, reason: "no_tab" },
  ]);
});

test("searchStripRows: running still wins over unasked while another account of the kind is running, unsettled (a2923)", () => {
  const submitted = [{ address: "slackA", kind: "slack" }, { address: "slackB", kind: "slack" }];
  // slackA came back unasked but slackB is still running and the run isn't settled -> the source is still
  // running; only once the run is over (or nothing is left running) does the unasked state surface.
  const status = { accounts: [
    { account: "slackA", state: "unasked", found: 0 },
    { account: "slackB", state: "running", found: 0 },
  ], done: false };
  assert.equal(searchStripRows(submitted, status, SOURCES, false, false)[0].state, "running");
  // Past the deadline with slackB still not done: unasked wins over unreachable (the more specific reason).
  assert.equal(searchStripRows(submitted, status, SOURCES, true, false)[0].state, "unasked");
});

test("runPlatformSearch waits past the deadline for a search the extension is running, to say how it ended (a2923)", async () => {
  const at = { t: 0 };
  const strip = [];
  const run = (states, opts = {}) => runPlatformSearch({
    query: "phrase", submitted: [{ address: "slack", kind: "slack" }], sources: SOURCES, seq: 1, currentSeq: () => 1,
    getStatus: async () => {
      const state = states(at.t);
      return { accounts: [{ account: "slack", state, found: 0 }], done: state === "unasked" };
    },
    refreshThreads: async () => undefined, renderStrip: (rows) => { strip.push(rows[0].state); },
    sleep: async (ms) => { at.t += ms; }, now: () => at.t, intervalMs: 1500, deadlineMs: 90000, runningMs: 240000, ...opts,
  });
  // Busy for over two minutes, then reported: the last word is that it couldn't be asked.
  await run((t) => (t < 135000 ? "running" : "unasked"));
  assert.deepEqual([strip.at(-1), at.t], ["unasked", 135000]);
  // One the extension never took, or never reports on, still ends.
  for (const [state, end] of [["queued", 90000], ["running", 240000]]) {
    at.t = 0;
    await run(() => state);
    assert.deepEqual([strip.at(-1), at.t], ["unreachable", end], state);
  }
});

// Minimal single-poll driver: one getStatus, instant sleeps, no seq change. `getStatus` is whatever the test
// hands in, so it can reject or report a half-tracked done; records every renderStrip for the assertions.
function pollOnce(getStatus, opts) {
  opts = opts || {};
  const clock = { t: 0 };
  const calls = { status: 0, strip: [] };
  return {
    clock: clock,
    calls: calls,
    run: () => runPlatformSearch({
      query: "phrase",
      submitted: opts.submitted || [{ address: "slack", kind: "slack" }],
      sources: SOURCES,
      seq: 1,
      currentSeq: () => 1,
      getStatus: () => { calls.status += 1; return getStatus(calls.status, clock); },
      refreshThreads: () => Promise.resolve(),
      renderStrip: (rows, meta) => { calls.strip.push({ rows: rows, meta: meta }); },
      sleep: () => Promise.resolve(),
      now: () => clock.t,
      intervalMs: 1500,
      deadlineMs: 90000,
    }),
  };
}

test("runPlatformSearch settles an unreported source to unreachable when the phrase reports done (a2871 gatehouse r5111687205)", async () => {
  // done:true with only slack tracked -- gmail's submit was never recorded. The loop must not exit leaving
  // gmail's row spinning: it settles to unreachable before returning.
  const h = pollOnce(
    () => Promise.resolve({ accounts: [{ account: "slack", state: "done", found: 1 }], done: true }),
    { submitted: [{ address: "slack", kind: "slack" }, { address: "me@example.com", kind: "gmail" }] },
  );
  await h.run();
  const last = h.calls.strip[h.calls.strip.length - 1];
  assert.equal(last.meta.done, true);
  assert.equal(last.rows.find((r) => r.kind === "slack").state, "done");
  assert.equal(last.rows.find((r) => r.kind === "gmail").state, "unreachable");
});

test("runPlatformSearch keeps polling through a failed status request and still settles (a2871 gatehouse r5111687215)", async () => {
  // The first poll's status request rejects; the loop must recover (no unhandled rejection) and poll again.
  const h = pollOnce((n) => (n === 1
    ? Promise.reject(new Error("boom"))
    : Promise.resolve({ accounts: [{ account: "slack", state: "done", found: 0 }], done: true })));
  await h.run();
  assert.equal(h.calls.status, 2);
  assert.equal(h.calls.strip[h.calls.strip.length - 1].meta.done, true);
});

test("runPlatformSearch settles at the deadline when the status request keeps failing", async () => {
  // The status endpoint is down every tick; past the deadline the loop still returns with the row settled.
  const h = pollOnce((n, clock) => { clock.t = 90000; return Promise.reject(new Error("down")); });
  await h.run();
  const last = h.calls.strip[h.calls.strip.length - 1];
  assert.equal(last.meta.atDeadline, true);
  assert.equal(last.rows[0].state, "unreachable");
});

test("runPlatformSearch waits for EVERY submit, not just the first, before polling (a2871 gatehouse r5111633436)", async () => {
  // Two accounts with independently controlled submits: the poll must not start until BOTH settle, so an
  // implementation that begins after the first submit lands would fail this.
  const gateA = deferred();
  const gateB = deferred();
  const calls = { status: 0 };
  const run = runPlatformSearch({
    query: "phrase",
    submitted: [{ address: "slackA", kind: "slack" }, { address: "me@example.com", kind: "gmail" }],
    sources: SOURCES,
    seq: 1,
    currentSeq: () => 1,
    submit: (a) => (a.address === "slackA" ? gateA.promise : gateB.promise),
    submitWaitMs: 5000,
    getStatus: () => { calls.status += 1; return Promise.resolve({ accounts: [{ account: "slackA", state: "done", found: 0 }, { account: "me@example.com", state: "done", found: 0 }], done: true }); },
    refreshThreads: () => Promise.resolve(),
    renderStrip: () => undefined,
    sleep: (ms) => (ms >= 5000 ? new Promise(() => undefined) : Promise.resolve()), // the bounded wait never fires here
    now: () => 0,
    intervalMs: 1500,
    deadlineMs: 90000,
  });
  await flush();
  assert.equal(calls.status, 0); // both submits outstanding -> no poll
  gateA.resolve();
  await flush();
  assert.equal(calls.status, 0); // the FIRST submit settled, the second is still in flight -> still no poll
  gateB.resolve();
  await run;
  assert.equal(calls.status, 1); // both settled -> now it polls
});
