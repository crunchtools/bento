// Snooze is local-first (#121 step 9): the row leaves the list the moment Scott picks a time, before the
// POST, and comes back exactly where it was if the server refuses. The row is hidden through
// snoozePendingIds (the view filters these out) rather than spliced out of allThreads, so overlapping
// snoozes compose without index math. Driven in a stub page, like compose.test.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../../web/static/app-picker.js"), "utf8");
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** app-picker.js loaded in a stub page. `postImpl` decides how each snooze POST resolves. */
function pickerPage(postImpl) {
  const posts = [];
  const exits = [];
  const sandbox = {
    allThreads: [{ thread_id: "gmail:a" }, { thread_id: "gmail:b" }, { thread_id: "gmail:c" }, { thread_id: "gmail:d" }],
    snoozePendingIds: new Set(),
    currentThread: null,
    uiState: {},
    persistUiState() {},
    closeSnoozePicker() {},
    applyCurrentView() {},
    exitThread() { exits.push(1); },
    loadFolders() {},
    loadThreads() {},
    pageIndex: 0,
    snoozeWhenText() { return "tomorrow"; },
    showToast() {},
    console: { warn() {} },
    setTimeout,
    clearTimeout,
    window: {},
    document: {
      getElementById: () => null,
      querySelector: () => null,
      createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, setAttribute() {}, addEventListener() {} }),
      body: { appendChild() {} },
      addEventListener() {},
    },
    postJSON(url, body) {
      posts.push({ url, body, hidden: new Set(sandbox.snoozePendingIds) });
      return postImpl ? postImpl() : Promise.resolve();
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(SOURCE, ctx);
  const when = new Date("2027-01-01T09:00:00Z");
  // What the inbox would actually show: allThreads with the pending-snoozed rows filtered out.
  const visible = () => sandbox.allThreads.filter((t) => !sandbox.snoozePendingIds.has(t.thread_id)).map((t) => t.thread_id);
  return {
    sandbox,
    posts,
    exits,
    visible,
    snooze: (list) => vm.runInContext("doSnooze", ctx)(list, when),
  };
}

test("snooze is local-first: the row leaves the list before the POST", async () => {
  const p = pickerPage();
  p.snooze(["gmail:b"]);
  // The POST fired once, and the snoozed row was already hidden when it did.
  assert.equal(p.posts.length, 1);
  assert.equal(p.posts[0].url, "/api/snooze");
  assert.ok(p.posts[0].hidden.has("gmail:b"));
  assert.deepEqual(p.visible(), ["gmail:a", "gmail:c", "gmail:d"]);
  await settle();
});

test("a refused snooze puts the row back where it was", async () => {
  const p = pickerPage(() => Promise.reject(new Error("server said no")));
  p.snooze(["gmail:b"]);
  assert.deepEqual(p.visible(), ["gmail:a", "gmail:c", "gmail:d"]); // gone optimistically
  await settle();
  assert.deepEqual(p.visible(), ["gmail:a", "gmail:b", "gmail:c", "gmail:d"]); // restored, in order
});

test("a confirmed snooze drops the row for good", async () => {
  const p = pickerPage();
  p.snooze(["gmail:b"]);
  await settle();
  assert.deepEqual(p.visible(), ["gmail:a", "gmail:c", "gmail:d"]);
  assert.deepEqual(p.sandbox.allThreads.map((t) => t.thread_id), ["gmail:a", "gmail:c", "gmail:d"]);
});

test("snoozing the open conversation leaves it only once the server confirms", async () => {
  const p = pickerPage();
  p.sandbox.currentThread = { thread_id: "gmail:b" };
  p.snooze(["gmail:b"]);
  assert.equal(p.exits.length, 0); // not exited optimistically -- a refusal would lose the open view
  await settle();
  assert.equal(p.exits.length, 1); // left once the snooze took
});

test("a refused snooze of the open conversation keeps it open", async () => {
  const p = pickerPage(() => Promise.reject(new Error("server said no")));
  p.sandbox.currentThread = { thread_id: "gmail:b" };
  p.snooze(["gmail:b"]);
  await settle();
  assert.equal(p.exits.length, 0); // still open, row restored
  assert.deepEqual(p.visible(), ["gmail:a", "gmail:b", "gmail:c", "gmail:d"]);
});

test("overlapping snoozes: the first failing restores only its row, in order, not the second's", async () => {
  // Each POST is controlled independently: the first (b) rejects, the second (c) succeeds.
  let rejectFirst;
  let call = 0;
  const impls = [
    () => new Promise(function (_resolve, reject) { rejectFirst = reject; }),
    () => Promise.resolve(),
  ];
  const p = pickerPage(() => impls[call++]());
  p.snooze(["gmail:b"]);
  p.snooze(["gmail:c"]);
  assert.deepEqual(p.visible(), ["gmail:a", "gmail:d"]); // both gone optimistically
  rejectFirst(new Error("server said no"));
  await settle();
  await settle();
  // b comes back in its original place (before c/d); c stays snoozed because its own request is fine.
  assert.deepEqual(p.visible(), ["gmail:a", "gmail:b", "gmail:d"]);
});

test("two failing snoozes restore both rows in their original order", async () => {
  // The gatehouse case: [a,b,c,d], snooze b then c, both rejected in order -> back to [a,b,c,d], not [a,c,b,d].
  const p = pickerPage(() => Promise.reject(new Error("server said no")));
  p.snooze(["gmail:b"]);
  p.snooze(["gmail:c"]);
  await settle();
  await settle();
  assert.deepEqual(p.visible(), ["gmail:a", "gmail:b", "gmail:c", "gmail:d"]);
});

test("two overlapping bulk snoozes that fail in reverse order restore every row in place", async () => {
  // Bulk: snooze {b,c} then {a,d}; reject the SECOND request first, then the first. Order is kept regardless.
  const rejecters = [];
  const p = pickerPage(() => new Promise(function (_resolve, reject) { rejecters.push(reject); }));
  p.snooze(["gmail:b", "gmail:c"]);
  p.snooze(["gmail:a", "gmail:d"]);
  assert.deepEqual(p.visible(), []); // everything hidden optimistically
  rejecters[1](new Error("no")); // the {a,d} request fails first
  await settle();
  assert.deepEqual(p.visible(), ["gmail:a", "gmail:d"]);
  rejecters[0](new Error("no")); // then the {b,c} request fails
  await settle();
  assert.deepEqual(p.visible(), ["gmail:a", "gmail:b", "gmail:c", "gmail:d"]);
});
