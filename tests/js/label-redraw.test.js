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
    // Label writes now go through postKept (keepalive, a2923), which calls fetch; stub fetch so ``land`` and
    // ``refuse`` resolve it with a Response-like object, exactly what postKept unwraps.
    fetch: (url, opts) => new Promise((resolve) => {
      seen.posts.push({
        url, opts,
        land: (answer) => resolve({ ok: true, json: () => Promise.resolve(answer) }),
        refuse: () => resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: "HTTP 500" }) }),
      });
    }),
    renderHeld: () => undefined, inboxRoot: { querySelectorAll: () => [] },
    console: { warn() {} }, encodeURIComponent, Date, setTimeout, clearTimeout,
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(SOURCE, ctx);
  // Tick ``label`` on or off in the picker, as opened on this conversation, and press Apply.
  seen.pick = (label, on) => {
    const now = open ? vm.runInContext("threadLabelObjects(currentThread)", ctx) : sandbox.allThreads[0].labels;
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
// The Undo now posts to the batched /api/threads/labels, whose answer wraps each thread's result in ``results``.
const batchAnswer = (...ids) => ({ results: [{ thread_id: TID, ...answer(...ids) }] });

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
  p.posts[1].land(batchAnswer());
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

// --- refreshPickerTicks (a2923) -------------------------------------------------------------------------
// An OPEN picker snapshots each target's labels once. When a label is added/removed elsewhere and fresh data
// lands under the picker, refreshPickerTicks re-syncs the ticks, the Apply diff and the undo snapshot without
// losing Scott's in-flight toggles, filter, scroll or focus. Driven in a stub page with a minimal DOM so the
// real renderPicker runs: el builds inert nodes, pickerListEl records appended rows and its scroll, and
// document.getElementById / activeElement drive the focus restore.
function pickerRefreshPage({ open = false, move = false } = {}) {
  const TID = "gmail:T1";
  const calls = { posts: [], toasts: [], renders: 0, applyCurrentView: 0 };
  function node(tag) {
    const n = { tagName: String(tag || "").toUpperCase(), className: "", _text: "", _scroll: 0, children: [], attrs: {} };
    n.appendChild = (c) => { n.children.push(c); return c; };
    n.setAttribute = (k, v) => { n.attrs[k] = v; };
    n.addEventListener = () => undefined;
    n.focus = () => { doc.activeElement = n; };
    Object.defineProperty(n, "textContent", {
      get() { return n._text; },
      set(v) { n._text = v; n.children = []; n._scroll = 0; }, // emptying a list drops its scroll, as the DOM does
    });
    Object.defineProperty(n, "scrollTop", { get() { return n._scroll; }, set(v) { n._scroll = v; } });
    return n;
  }
  const pickerListEl = node("div");
  const pickerFooter = node("div");
  function findById(roots, id) {
    for (const r of roots) {
      if (r && r.id === id) return r;
      const hit = r && r.children && findById(r.children, id);
      if (hit) return hit;
    }
    return null;
  }
  const doc = {
    addEventListener() {},
    activeElement: null,
    getElementById(id) { return findById([pickerListEl, pickerFooter], id); },
  };
  const sandbox = {
    document: doc,
    labelPickerView: { hidden: false },
    pickerTargets: [], pickerMoveHandler: move ? () => undefined : null,
    pickerLabels: [TRAVEL, ACTION], labels: [TRAVEL, ACTION],
    labelsById: new Map([[TRAVEL.id, TRAVEL], [ACTION.id, ACTION]]),
    pickerInitialState: new Map(), pickerDesiredState: new Map(),
    labelUndoSnapshot: null, labelUndoAdded: new Set(), labelUndoName: "",
    pickerDirty: false, pickerFilter: "",
    pickerListEl, pickerFooter, pickerFilterInput: null,
    pickerStatus: { textContent: "", appendChild() {} },
    el(tag, className, text) { const x = node(tag); if (className) x.className = className; if (text != null) x.textContent = text; return x; },
    allThreads: [], searchResults: [], currentThread: null, searchMode: false, viewMode: "original",
    closeOverlay(ov) { ov.hidden = true; },
    showToast(text, kind, action) { calls.toasts.push({ text, kind, action }); },
    loadLabels() {}, loadFolders() {}, loadThreads() {},
    applyCurrentView() { calls.applyCurrentView += 1; },
    renderDetailLabelsBar() {}, setViewMode() {},
    console: { warn() {} }, encodeURIComponent, Date, setTimeout, clearTimeout,
    fetch: (url, opts) => new Promise((resolve) => {
      calls.posts.push({ url, opts });
      resolve({ ok: true, json: () => Promise.resolve({ label_ids: [], message_labels: {} }) });
    }),
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(SOURCE, ctx);
  const run = (code) => vm.runInContext(code, ctx);
  // Open the picker on one target THREAD with the given labels on it now, exactly as openLabelPicker seeds it.
  function openOn(labelObjs) {
    sandbox.pickerTargets = [{ thread_id: TID, account: "a@x", labels: labelObjs.slice() }];
    sandbox.allThreads = [{ thread_id: TID, account: "a@x", labels: labelObjs.slice() }];
    if (open) {
      sandbox.currentThread = {
        thread_id: TID, account: "a@x",
        messages: [{ message_id: "m1", labels: labelObjs.slice() }],
      };
    }
    sandbox.labelUndoSnapshot = [{ thread_id: TID, account: "a@x", labels: labelObjs.map((l) => l.id) }];
    sandbox.labelUndoAdded = new Set();
    [TRAVEL, ACTION].forEach((l) => {
      const st = labelObjs.some((x) => x.id === l.id) ? "on" : "off";
      sandbox.pickerInitialState.set(l.id, st);
      sandbox.pickerDesiredState.set(l.id, st);
    });
    run("rememberPickerRows()"); // remember the open-time row/conversation keys, as openLabelPicker does
    run("renderPicker()"); // paint the initial rows so focus/scroll have something to act on
  }
  // Scott ticks a label (sets desired), as a click would, without touching initial.
  const toggle = (label, on) => sandbox.pickerDesiredState.set(label.id, on ? "on" : "off");
  // The server's new truth for the thread, as a list refresh would leave it in allThreads (and the open conv).
  function landFresh(labelObjs) {
    sandbox.allThreads = [{ thread_id: TID, account: "a@x", labels: labelObjs.slice() }];
    if (sandbox.currentThread) sandbox.currentThread.messages = [{ message_id: "m1", labels: labelObjs.slice() }];
  }
  sandbox.__ = calls;
  return { sandbox, calls, run, openOn, toggle, landFresh, TID, node };
}
const bodyOf = (post) => JSON.parse(post.opts.body);

test("a2923: an untouched tick follows a refresh under the open picker", () => {
  const p = pickerRefreshPage();
  p.openOn([]); // Travel off at open
  p.landFresh([TRAVEL]); // another device adds Travel; the list refreshes
  p.run("refreshPickerTicks()");
  assert.equal(p.sandbox.pickerInitialState.get(TRAVEL.id), "on");
  assert.equal(p.sandbox.pickerDesiredState.get(TRAVEL.id), "on"); // untouched -> follows both
  assert.deepEqual(names(p.sandbox.pickerTargets[0].labels), ["Travel"]);
  assert.deepEqual(p.sandbox.labelUndoSnapshot[0].labels, [TRAVEL.id]);
});

test("a2923: a touched label keeps his choice; Apply posts nothing when the server now agrees", () => {
  const p = pickerRefreshPage();
  p.openOn([TRAVEL]);      // Travel on, Action off at open
  p.toggle(TRAVEL, false); // he removes Travel
  p.toggle(ACTION, true);  // and adds Action
  p.landFresh([ACTION]);   // the server already matches him: Travel gone, Action on
  p.run("refreshPickerTicks()");
  assert.equal(p.sandbox.pickerDesiredState.get(TRAVEL.id), "off"); // his choices are kept
  assert.equal(p.sandbox.pickerDesiredState.get(ACTION.id), "on");
  p.run("applyPickerChanges()");
  assert.equal(p.calls.posts.length, 0, "nothing to write: the server already agrees with him");
});

test("a2923: a touched label's change still posts when the server disagrees", () => {
  const p = pickerRefreshPage();
  p.openOn([]);           // Travel off, Action off
  p.toggle(TRAVEL, true); // he adds Travel
  p.landFresh([ACTION]);  // an unrelated refresh: Action appears, Travel still off on the server
  p.run("refreshPickerTicks()");
  assert.equal(p.sandbox.pickerInitialState.get(ACTION.id), "on"); // untouched Action followed
  p.run("applyPickerChanges()");
  assert.equal(p.calls.posts.length, 1);
  const body = bodyOf(p.calls.posts[0]);
  assert.deepEqual(body.add, [TRAVEL.id]); // his Travel add still posts; Action isn't re-sent (server agrees)
  assert.deepEqual(body.remove, []);
});

test("a2923: undo after a refresh restores what was really there before his change", async () => {
  const p = pickerRefreshPage();
  p.openOn([]);           // Travel off at open
  p.toggle(TRAVEL, true); // he adds Travel
  p.landFresh([ACTION]);  // meanwhile Action was added elsewhere
  p.run("refreshPickerTicks()");
  assert.deepEqual(p.sandbox.labelUndoSnapshot[0].labels, [ACTION.id]); // undo now restores Action, not []
  p.run("applyPickerChanges()");
  await settle();
  const undoPosts = p.calls.posts.length;
  p.calls.toasts.at(-1).action.onClick(); // press Undo
  await settle();
  const undo = bodyOf(p.calls.posts[undoPosts]); // the undo's own (batched) write: one thread here
  const write = undo.threads[0];
  assert.ok(write.add.includes(ACTION.id), "undo re-adds the label that was really there: " + JSON.stringify(undo));
  assert.ok(write.remove.includes(TRAVEL.id), "undo removes the one he added");
});

test("a2923: a hidden picker does nothing", () => {
  const p = pickerRefreshPage();
  p.openOn([]);
  p.sandbox.labelPickerView.hidden = true;
  p.landFresh([TRAVEL]);
  p.run("refreshPickerTicks()");
  assert.equal(p.sandbox.pickerInitialState.get(TRAVEL.id), "off"); // untouched by a hidden picker
  assert.deepEqual(names(p.sandbox.pickerTargets[0].labels), []);
  assert.deepEqual(p.sandbox.labelUndoSnapshot[0].labels, []);
});

test("a2923: a redraw keeps the filter text, the list scroll and focus on his checkbox", () => {
  const p = pickerRefreshPage();
  p.openOn([]);
  p.sandbox.pickerFilter = "trav"; // he has typed a filter
  p.sandbox.pickerListEl.scrollTop = 50;
  p.run("renderPicker()"); // re-render under the filter so only the Travel row is present
  p.sandbox.pickerListEl.scrollTop = 50;
  p.sandbox.document.activeElement = p.sandbox.document.getElementById("pick-" + TRAVEL.id); // focus his checkbox
  assert.ok(p.sandbox.document.activeElement, "the Travel checkbox should be present under the filter");
  p.landFresh([TRAVEL]); // external add -> a tick moves -> a redraw
  p.run("refreshPickerTicks()");
  assert.equal(p.sandbox.pickerFilter, "trav"); // filter text survives
  assert.equal(p.sandbox.pickerListEl.scrollTop, 50); // scroll restored
  assert.equal(p.sandbox.document.activeElement && p.sandbox.document.activeElement.id, "pick-" + TRAVEL.id);
  assert.equal(p.sandbox.document.getElementById("pick-" + ACTION.id), null, "the filter is still applied");
});

test("a2923: a label the picker just created keeps working across a refresh", () => {
  const p = pickerRefreshPage();
  p.openOn([]);
  // createLabelAndApply's state for a brand-new label: initial off, desired on, and it's on no target yet.
  const NEW = { id: 99, name: "New", path: "New", local_only: true };
  p.sandbox.labels.push(NEW); p.sandbox.pickerLabels.push(NEW);
  p.sandbox.labelsById.set(99, NEW);
  p.sandbox.pickerInitialState.set(99, "off");
  p.sandbox.pickerDesiredState.set(99, "on");
  p.landFresh([ACTION]); // an unrelated refresh lands
  p.run("refreshPickerTicks()");
  assert.equal(p.sandbox.pickerInitialState.get(99), "off"); // the created label isn't on the thread, so it stays
  assert.equal(p.sandbox.pickerDesiredState.get(99), "on");  // still armed to apply
});

test("a2923: Move to has no ticks but still brings its targets and undo snapshot up to date", () => {
  const p = pickerRefreshPage({ move: true });
  p.openOn([]);
  p.landFresh([TRAVEL]);
  p.run("refreshPickerTicks()");
  assert.deepEqual(names(p.sandbox.pickerTargets[0].labels), ["Travel"]);
  assert.deepEqual(p.sandbox.labelUndoSnapshot[0].labels, [TRAVEL.id]);
});

test("a2923: the open conversation's own labels drive the refresh when it is the target", () => {
  const p = pickerRefreshPage({ open: true });
  p.openOn([]);
  p.landFresh([TRAVEL]); // the open conversation's messages gain Travel
  p.run("refreshPickerTicks()");
  assert.equal(p.sandbox.pickerInitialState.get(TRAVEL.id), "on");
  assert.deepEqual(names(p.sandbox.pickerTargets[0].labels), ["Travel"]);
});

test("a2923: an open conversation target follows whichever of its row or its own copy changed", () => {
  const p = pickerRefreshPage({ open: true });
  const STAR = STARRED; // a system label the messages show but the list row never carries
  p.sandbox.pickerTargets = [{ thread_id: p.TID, account: "a@x", labels: [STAR] }];
  p.sandbox.allThreads = [{ thread_id: p.TID, account: "a@x", labels: [] }];
  p.sandbox.currentThread = { thread_id: p.TID, account: "a@x", messages: [{ message_id: "m1", labels: [STAR] }] };
  p.sandbox.labelUndoSnapshot = [{ thread_id: p.TID, account: "a@x", labels: [STAR.id] }];
  p.sandbox.labelUndoAdded = new Set();
  [TRAVEL, ACTION].forEach((l) => { p.sandbox.pickerInitialState.set(l.id, "off"); p.sandbox.pickerDesiredState.set(l.id, "off"); });
  p.run("rememberPickerRows()");
  const snapSorted = () => p.sandbox.labelUndoSnapshot[0].labels.slice().sort();

  // A plain list reload adds Travel to the ROW; currentThread is NOT refreshed (the goal's case).
  p.sandbox.allThreads = [{ thread_id: p.TID, account: "a@x", labels: [TRAVEL] }];
  p.run("refreshPickerTicks()");
  assert.equal(p.sandbox.pickerInitialState.get(TRAVEL.id), "on", "the row's new label is picked up");
  assert.equal(p.sandbox.pickerDesiredState.get(TRAVEL.id), "on");
  assert.deepEqual(snapSorted(), [TRAVEL.id, STAR.id].sort()); // the system label stays in the undo snapshot
  assert.ok(names(p.sandbox.pickerTargets[0].labels).includes("Starred"));

  // An unrelated repaint -- nothing changed (row still [Travel], conv still [Starred]). The older
  // conversation copy must NOT flip Travel back off.
  p.run("refreshPickerTicks()");
  assert.equal(p.sandbox.pickerInitialState.get(TRAVEL.id), "on", "an unchanged repaint doesn't flip ticks back");
  assert.deepEqual(snapSorted(), [TRAVEL.id, STAR.id].sort());

  // The conversation itself now refreshes to carry Travel too -- its change is adopted.
  p.sandbox.currentThread.messages = [{ message_id: "m1", labels: [TRAVEL, STAR] }];
  p.run("refreshPickerTicks()");
  assert.equal(p.sandbox.pickerInitialState.get(TRAVEL.id), "on");
  assert.ok(names(p.sandbox.pickerTargets[0].labels).includes("Travel"));
  assert.ok(names(p.sandbox.pickerTargets[0].labels).includes("Starred"));
});

test("a2991: a label only the conversation carries is drawn, ticked in the picker and comes off", async () => {
  const p = page({ has: [TRAVEL] });
  // As after a reload: the server lists Travel for the conversation, and on none of the messages it sent.
  p.sandbox.currentThread.messages.forEach((m) => { m.labels = []; });
  p.run("renderDetailLabelsBar()");
  assert.deepEqual(p.drawn.bar, ["Travel"]);
  assert.deepEqual(names(p.run(`pickerTargetsFor(["${TID}"])`)[0].labels), ["Travel"]);
  p.pick(TRAVEL, false);
  assert.deepEqual(p.drawn.bar, []);
  assert.deepEqual(JSON.parse(p.posts[0].opts.body), { add: [], remove: [TRAVEL.id] });
  p.posts[0].land(answer());
  await settle();
  assert.deepEqual(p.drawn.bar, []);
});

test("a2991: a refused removal puts back a label only the conversation carries", async () => {
  const p = page({ has: [TRAVEL] });
  p.sandbox.currentThread.messages.forEach((m) => { m.labels = []; });
  p.pick(TRAVEL, false);
  p.posts[0].refuse();
  await settle();
  assert.deepEqual(p.drawn.bar, ["Travel"]);
});
