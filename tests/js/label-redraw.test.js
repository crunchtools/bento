// Adding or removing a label shows at once on the open conversation and on its row, in the list and in search
// results, and goes back when it is refused (a2900). Before, the change reached Gmail but the open thread kept
// its old chips until it was reopened: it draws them from its messages, which only changed once the server
// answered, with no redraw after. A search row never changed at all, and a removal was toasted "Labeled".
// These tests read the chips that were DRAWN, through the page's own code, never the state behind them.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = (name) => fs.readFileSync(path.join(__dirname, "../../web/static", name), "utf8");
const THREAD = read("app-thread.js");
const SOURCE = [
  read("app-actions.js"),
  // The open conversation's own chip drawing.
  THREAD.slice(THREAD.indexOf("  // The union of label objects across"), THREAD.indexOf("  // --- Gmail-like thread detail")),
  read("app-picker.js"),
].join("\n");
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise(setImmediate); };

const TID = "gmail:T1";
const TRAVEL = { id: 7, name: "Travel", path: "Travel" };
const ACTION = { id: 1, name: "@Action", path: "@Action" };
const STARRED = { id: 90, name: "Starred", path: "Starred" }; // a system label: on messages, never in the catalog
const names = (list) => Array.from(list || [], (l) => l.name);

// The page with one two-message conversation open and its row showing. ``has`` is what every message carries.
// Each label POST waits in ``posts`` for its ``land(answer)`` or ``refuse()``.
function page({ has = [], search = false, open = true } = {}) {
  const user = has.filter((l) => l !== STARRED);
  const drawn = { bar: null, row: null, bodies: 0 };
  const seen = { drawn, posts: [], toasts: [], reloads: 0, server: null };
  const row = () => ({ thread_id: TID, account: "a@x", labels: user.slice() });
  const sandbox = {
    pickerTargets: [], pickerLabels: [TRAVEL, ACTION], pickerInitialState: new Map(), pickerDesiredState: new Map(),
    pickerDirty: false, pickerMoveHandler: null, labelPickerView: {},
    pickerStatus: { textContent: "", appendChild() {} },
    labelUndoSnapshot: null, labelUndoAdded: new Set(), labelUndoName: "",
    labels: [TRAVEL, ACTION], labelsById: new Map(),
    allThreads: [row()], searchResults: search ? [row()] : [], searchMode: search,
    currentThread: open ? {
      thread_id: TID, account: "a@x", labels: has.slice(),
      messages: [{ message_id: "m1", labels: has.slice() }, { message_id: "m2", labels: has.slice() }],
    } : null,
    viewMode: "original",
    detailLabels: { set textContent(_) { drawn.bar = null; }, appendChild(chips) { drawn.bar = chips; } },
    labelChipRow: names,
    setViewMode() { drawn.bodies += 1; },
    applyCurrentView() {
      drawn.row = names((sandbox.searchMode ? sandbox.searchResults : sandbox.allThreads)[0].labels);
    },
    document: { addEventListener() {} },
    closeOverlay() {}, loadLabels() {}, loadFolders() {},
    loadThreads() { seen.reloads += 1; },
    showToast(text, kind, action) { seen.toasts.push({ text, kind, action }); },
    getJSON: async (url) => seen.server(url),
    postJSON: (url, body) => new Promise((resolve, reject) => {
      seen.posts.push({ url, body, land: resolve, refuse: () => reject(new Error("HTTP 500")) });
    }),
    renderHeld: () => undefined, inboxRoot: { querySelectorAll: () => [] },
    console: { warn() {} }, encodeURIComponent, Date, setTimeout, clearTimeout,
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(SOURCE, ctx);
  // Tick ``label`` on or off in the picker, as opened on this conversation, and press Apply.
  seen.pick = (label, on) => {
    const now = open ? vm.runInContext("threadLabelObjects(currentThread.messages)", ctx) : sandbox.allThreads[0].labels;
    sandbox.pickerTargets = [{ thread_id: TID, account: "a@x", labels: Array.from(now) }];
    sandbox.labelUndoSnapshot = [{ thread_id: TID, account: "a@x", labels: Array.from(now, (l) => l.id) }];
    sandbox.labelUndoAdded = new Set();
    sandbox.pickerInitialState = new Map([[label.id, on ? "off" : "on"]]);
    sandbox.pickerDesiredState = new Map([[label.id, on ? "on" : "off"]]);
    vm.runInContext("applyPickerChanges()", ctx);
  };
  seen.sandbox = sandbox;
  seen.run = (code) => vm.runInContext(code, ctx);
  return seen;
}
const answer = (...ids) => ({ label_ids: ids, message_labels: { m1: ids, m2: ids } });

for (const search of [false, true]) {
  const where = search ? "its search-results row" : "its list row";

  test(`adding a label shows on the open conversation and ${where} before the server answers`, () => {
    const p = page({ search });
    p.pick(TRAVEL, true);
    assert.deepEqual(p.drawn.bar, ["Travel"]);
    assert.equal(p.drawn.bodies, 1); // the chips on each message too
    assert.deepEqual(names(p.sandbox.currentThread.messages[1].labels), ["Travel"]);
    assert.deepEqual(p.drawn.row, ["Travel"]);
    assert.deepEqual(p.toasts.map((t) => t.text), ["Labeled “Travel”"]);
  });

  test(`removing a label clears it from the open conversation and ${where} at once, and the toast says so`, () => {
    const p = page({ has: [ACTION, TRAVEL], search });
    p.pick(TRAVEL, false);
    assert.deepEqual(p.drawn.bar, ["@Action"]);
    assert.deepEqual(p.drawn.row, ["@Action"]);
    assert.deepEqual(p.toasts.map((t) => t.text), ["Removed label “Travel”"]);
    assert.equal(p.toasts[0].action.label, "Undo");
  });

  test(`a label change that can't be saved goes back on the open conversation and ${where}`, async () => {
    const p = page({ has: [TRAVEL], search });
    p.pick(TRAVEL, false);
    assert.deepEqual(p.drawn.bar, []);
    p.posts[0].refuse();
    await settle();
    assert.deepEqual(p.drawn.bar, ["Travel"]);
    assert.deepEqual(p.drawn.row, ["Travel"]);
    assert.match(p.toasts.at(-1).text, /^Couldn't update those labels/);
    assert.equal(p.reloads, search ? 0 : 1); // reloading the list would leave the search
  });

  test(`a change Gmail refuses later goes back on the open conversation and ${where}`, async () => {
    const p = page({ search });
    p.pick(TRAVEL, true);
    p.posts[0].land(answer(7));
    await settle();
    assert.deepEqual(p.drawn.bar, ["Travel"]);
    const reloads = p.reloads;
    // The server took the label off again when Gmail refused, and says so on the next failures poll.
    p.server = (url) => (url.startsWith("/api/actions/failures")
      ? { cursor: "c", failures: [{ id: 4, action: "relabel", thread_id: TID, result: "no" }] }
      : { thread_id: TID, labels: [], messages: [{ message_id: "m1", labels: [] }, { message_id: "m2", labels: [] }] });
    await p.run("pollActionFailures()");
    assert.deepEqual(p.drawn.bar, []);
    assert.deepEqual(p.drawn.row, []);
    assert.equal(p.toasts.at(-1).kind, "danger");
    assert.equal(p.reloads - reloads, search ? 0 : 1);
  });
}

test("labels the server strips along with the change go from the open conversation without reopening it", async () => {
  const p = page({ has: [ACTION] });
  p.pick(TRAVEL, true);
  assert.deepEqual(p.drawn.bar, ["@Action", "Travel"]);
  p.posts[0].land(answer(7)); // filing under a customer label clears the @-labels
  await settle();
  assert.deepEqual(p.drawn.bar, ["Travel"]);
  assert.deepEqual(p.drawn.row, ["Travel"]);
});

test("an answer that matches what is shown doesn't redraw the open conversation", async () => {
  const p = page();
  p.pick(TRAVEL, true);
  p.posts[0].land(answer(7));
  await settle();
  assert.equal(p.drawn.bodies, 1); // each redraw reloads the message bodies
});

test("a system label on a message stays on it and never lands on the row", async () => {
  const p = page({ has: [STARRED] });
  p.pick(TRAVEL, true);
  assert.deepEqual(p.drawn.row, ["Travel"]);
  p.posts[0].land(answer(7, 90));
  await settle();
  assert.deepEqual(p.drawn.bar, ["Starred", "Travel"]);
  assert.deepEqual(names(p.sandbox.allThreads[0].labels), ["Travel"]);
});

test("a late answer to the first of two quick changes doesn't undo the second on screen", async () => {
  const p = page();
  p.pick(TRAVEL, true);
  p.pick(TRAVEL, false);
  p.posts[0].land(answer(7));
  await settle();
  assert.deepEqual(p.drawn.bar, []);
  assert.deepEqual(p.drawn.row, []);
  p.posts[1].land(answer());
  await settle();
  assert.deepEqual(p.drawn.bar, []);
});

test("a cached or older copy of the list doesn't bring the old chips back", async () => {
  const p = page();
  p.pick(TRAVEL, true);
  p.sandbox.old = [{ thread_id: TID, labels: [] }];
  assert.deepEqual(names(p.run("withUnsettledActions(old, Date.now())")[0].labels), ["Travel"]);
  p.posts[0].land(answer(7));
  await settle();
  assert.deepEqual(names(p.run("withUnsettledActions(old, 0)")[0].labels), ["Travel"]); // the reload's cached paint
  assert.deepEqual(names(p.run("withUnsettledActions(old, Date.now() + 1000)")[0].labels), []); // a newer list wins
});

test("Undo takes the label off the open conversation and its row, and stays in the search", async () => {
  const p = page({ search: true });
  p.pick(TRAVEL, true);
  p.posts[0].land(answer(7));
  await settle();
  p.toasts[0].action.onClick();
  p.posts[1].land(answer());
  await settle();
  assert.deepEqual(p.drawn.bar, []);
  assert.deepEqual(p.drawn.row, []);
  assert.equal(p.reloads, 0);
});

test("labelling a row with no conversation open changes the row and touches no thread", () => {
  const p = page({ open: false });
  p.pick(TRAVEL, true);
  assert.deepEqual(p.drawn.row, ["Travel"]);
  assert.equal(p.drawn.bar, null);
  assert.equal(p.drawn.bodies, 0);
});

for (const search of [false, true]) {
  test(`a reaction the site refuses goes back on the open conversation (${search ? "search" : "list"}, a2902)`, async () => {
    const p = page({ search });
    const [one, two] = p.sandbox.currentThread.messages;
    one.reactions = [{ emoji: "\u{1F389}", count: 1, mine: true }];
    two.reactions = [{ emoji: "\u2764", count: 2 }];
    p.server = (url) => (url.startsWith("/api/actions/failures")
      ? { cursor: "c", failures: [{ id: 9, action: "react", thread_id: TID, result: "HTTP 400" }] }
      : { thread_id: TID, labels: [], messages: [{ message_id: "m1", reactions: [] }] });
    await p.run("pollActionFailures()");
    assert.deepEqual(one.reactions, []);
    assert.equal(two.reactions.length, 1); // not in the answer (an older page), so left alone
    assert.equal(p.drawn.bodies, 1);
    assert.match(p.toasts.at(-1).text, /restored/);
    assert.equal(p.reloads, search ? 0 : 1);
  });
}

test("a refused reaction on another conversation leaves the open one alone (a2902)", async () => {
  const p = page();
  const asked = [];
  p.server = (url) => {
    asked.push(url);
    return { cursor: "c", failures: [{ id: 9, action: "react", thread_id: "gmail:T2", result: "no" }] };
  };
  await p.run("pollActionFailures()");
  assert.equal(asked.length, 1);
  assert.equal(p.drawn.bodies, 0);
});

test("an open Gmail conversation is told once its reaction has gone out, and redrawn only for that (a2924)", async () => {
  const p = page();
  const mine = [{ emoji: "\u{1F389}", count: 1, mine: true }];
  const [one] = p.sandbox.currentThread.messages;
  one.reactions = mine;
  let refusal = "";
  p.server = () => ({ messages: [{ message_id: "m1", reactions: mine, react_refusal: refusal }] });
  await p.run('showServerReactions(["gmail:T1"])');
  assert.equal(p.drawn.bodies, 0);
  refusal = "Gmail can't remove a sent reaction";
  await p.run('showServerReactions(["gmail:T1"])');
  assert.deepEqual([p.drawn.bodies, one.react_refusal], [1, refusal]);
});

for (const [source, rereads] of [["gmail", 1], ["slack", 0]]) {
  test(`after a reaction the watch rereads the conversation only where a sent one is final: ${source} (a2924)`, async () => {
    const p = page();
    let tick;
    const asked = [];
    Object.assign(p.sandbox, { setInterval: (fn) => { tick = fn; return 1; }, clearInterval: () => undefined,
      bentoReactionSet: (s) => (s === "gmail" ? "any" : "") });
    p.sandbox.currentThread.source = source;
    p.server = (url) => { asked.push(url); return { messages: [] }; };
    p.run("watchReaction()");
    tick();
    await settle();
    assert.equal(asked.filter((u) => u.startsWith("/api/threads/")).length, rereads);
  });
}
