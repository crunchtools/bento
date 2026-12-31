// Snooze is local-first (#121 step 9): the row leaves the list the moment Scott picks a time, before the
// POST, and comes back exactly where it was if the server refuses. Driven in a stub page, like compose.test.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../../web/static/app-picker.js"), "utf8");
const settle = () => new Promise((resolve) => setImmediate(resolve));
const ids = (list) => list.map((t) => t.thread_id);

/** app-picker.js loaded in a stub page. `postImpl` decides how the snooze POST resolves. */
function pickerPage(postImpl) {
  const posts = [];
  const exits = [];
  const sandbox = {
    allThreads: [{ thread_id: "gmail:a" }, { thread_id: "gmail:b" }, { thread_id: "gmail:c" }],
    currentThread: null,
    uiState: {},
    persistUiState() {},
    closeSnoozePicker() {},
    applyCurrentView() {},
    exitThread() { exits.push(1); },
    loadFolders() {},
    snoozeWhenText() { return "tomorrow"; },
    doUnsnooze() {},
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
      // Capture the list as it stands AT THE MOMENT the POST fires, to prove the row already left.
      posts.push({ url, body, threadsAtPost: ids(sandbox.allThreads) });
      return postImpl ? postImpl() : Promise.resolve();
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(SOURCE, ctx);
  const when = new Date("2027-01-01T09:00:00Z");
  return { sandbox, posts, exits, snooze: (list) => vm.runInContext("doSnooze", ctx)(list, when) };
}

test("snooze is local-first: the row leaves the list before the POST", async () => {
  const p = pickerPage();
  p.snooze(["gmail:b"]);
  // The POST fired exactly once, and the snoozed row was already gone when it did.
  assert.equal(p.posts.length, 1);
  assert.equal(p.posts[0].url, "/api/snooze");
  assert.deepEqual(p.posts[0].threadsAtPost, ["gmail:a", "gmail:c"]);
  assert.deepEqual(ids(p.sandbox.allThreads), ["gmail:a", "gmail:c"]);
  await settle();
});

test("a refused snooze puts the row back where it was", async () => {
  const p = pickerPage(() => Promise.reject(new Error("server said no")));
  p.snooze(["gmail:b"]);
  assert.deepEqual(ids(p.sandbox.allThreads), ["gmail:a", "gmail:c"]); // gone optimistically
  await settle();
  assert.deepEqual(ids(p.sandbox.allThreads), ["gmail:a", "gmail:b", "gmail:c"]); // restored, in order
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
  assert.deepEqual(ids(p.sandbox.allThreads), ["gmail:a", "gmail:b", "gmail:c"]);
});

test("two overlapping snoozes: the first failing restores only its row, not the second's", async () => {
  // Each snooze POST is controlled independently: the first (b) will reject, the second (c) succeeds.
  let rejectFirst;
  let call = 0;
  const impls = [
    () => new Promise(function (_resolve, reject) { rejectFirst = reject; }),
    () => Promise.resolve(),
  ];
  const p = pickerPage(() => impls[call++]());
  p.snooze(["gmail:b"]);
  p.snooze(["gmail:c"]);
  assert.deepEqual(ids(p.sandbox.allThreads), ["gmail:a"]); // both gone optimistically
  rejectFirst(new Error("server said no"));
  await settle();
  await settle();
  // b comes back in its place; c stays snoozed because its own request is still fine.
  assert.deepEqual(ids(p.sandbox.allThreads), ["gmail:a", "gmail:b"]);
});
