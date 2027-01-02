// Applying a label (and "Move to", which applies a label then archives) must be optimistic and
// non-blocking: the label dialog is a MODAL overlay, so if the apply awaits the server -- which holds the
// POST open until the extension mirrors the change into Gmail / Google Messages -- the whole page is inert
// until it lands, and if the mirror never confirms the page stays frozen until a reload. That was the a2853
// freeze ("applying a label to a Google Messages thread locks the whole interface for a few seconds"; a
// Move-to left nothing clickable until reload). The fix: reflect the change locally, close the picker at
// once, and write in the background -- now one request per THREAD (a2887), not one per message. These tests
// click right after the action with a server that never answers -- the picker must already be closed.
// The label writes go through postKept (keepalive) so a reload a millisecond after the click can't cancel
// them (a2923); these tests also check that and that the request is already issued when the click returns.
// Driven in a stub page, like snooze.test.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// The picker reflects a label change through the list actions' own bookkeeping, so both files load.
const SOURCE = ["app-actions.js", "app-picker.js"]
  .map((name) => fs.readFileSync(path.join(__dirname, "../../web/static", name), "utf8")).join("\n");
const settle = () => new Promise((resolve) => setImmediate(resolve));

// app-picker.js loaded in a stub page. The label writes now go through postKept, which calls `fetch` with
// keepalive, so the page stubs `fetch` (the honest new path). `postImpl()` decides how each label POST
// resolves (default: a promise that NEVER settles -- the worst case, a mirror that never confirms); it
// returns a Response-like { ok, json }, exactly what postKept unwraps. The label picker view is a plain
// { hidden } stand-in; closeOverlay just hides it, as the real one does, so `view.hidden === true` means the
// modal is gone and the page is clickable again.
function pickerPage(postImpl) {
  const LABEL = { id: 7, name: "JPMC", path: "organizations/Customers/JPMC" };
  // One target thread (seeded from its own labels, as the picker opens from a row) and its list row.
  const target = { thread_id: "gmail:T1", account: "a@x", labels: [] };
  const row = { thread_id: "gmail:T1", labels: [] }; // the page swaps in a changed copy, never edits it
  const view = { hidden: false };
  const calls = { posts: [], toasts: [], pending: [], loadFolders: 0, loadThreads: 0, loadLabels: 0, applyCurrentView: 0 };
  const sandbox = {
    labelPickerView: view,
    pickerTargets: [target],
    allThreads: [row],
    searchResults: [],
    currentThread: null,
    document: { addEventListener() {} },
    labels: [LABEL],
    labelsById: new Map([[7, LABEL]]),
    pickerInitialState: new Map([[7, "off"]]),
    pickerDesiredState: new Map([[7, "on"]]), // one label toggled on -> one "add" change
    labelUndoAdded: new Set(),
    labelUndoName: "",
    labelUndoSnapshot: [{ thread_id: "gmail:T1", account: "a@x", labels: [] }],
    pickerDirty: false,
    searchMode: false,
    pickerStatus: { textContent: "", appendChild() {} },
    buildAlert: () => ({}),
    pickerMoveHandler: null,
    closeOverlay(ov) { ov.hidden = true; },
    showToast(text) { calls.toasts.push(text); },
    loadFolders() { calls.loadFolders += 1; },
    loadThreads() { calls.loadThreads += 1; },
    loadLabels() { calls.loadLabels += 1; },
    applyCurrentView() { calls.applyCurrentView += 1; },
    console: { warn() {} },
    encodeURIComponent,
    fetch(url, opts) {
      calls.posts.push({ url, opts });
      // Default: a promise that never settles -- the worst case, a mirror that never confirms. We keep the
      // resolver (and never call it) so the hung write can't accidentally be garbage-collected mid-test.
      return postImpl ? postImpl(url, opts) : new Promise(function (resolve) { calls.pending.push(resolve); });
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(SOURCE, ctx);
  return { sandbox, view, target, calls, LABEL, ctx };
}

// The body postKept sent, parsed back in this realm (it JSON.stringifies in the vm realm, so read the string).
const sentBody = (post) => JSON.parse(post.opts.body);

test("applying a label closes the modal at once, even if the server never answers", async () => {
  const p = pickerPage(); // POST never settles -- the mirror that hangs
  vm.runInContext("applyPickerChanges()", p.ctx);
  // Right after the click: the modal is already gone, so the page is clickable -- no awaiting the mirror.
  assert.equal(p.view.hidden, true, "the label picker must close immediately, before the POST resolves");
  // The label shows on the thread and its list row at once (optimistic), and the list is redrawn.
  assert.deepEqual([...p.target.labels], [p.LABEL]);
  assert.deepEqual([...p.sandbox.allThreads[0].labels], [p.LABEL]);
  assert.equal(p.calls.applyCurrentView, 1);
  // The undo toast is offered, and the write was ALREADY fired synchronously inside the click -- one request,
  // to the THREAD, with keepalive so a reload a millisecond later can't cancel it (a2923).
  assert.equal(p.calls.toasts.length, 1);
  assert.equal(p.calls.posts.length, 1);
  assert.equal(p.calls.posts[0].url, "/api/threads/gmail%3AT1/labels");
  assert.equal(p.calls.posts[0].opts.keepalive, true, "the label write must be keepalive");
  // The body is built inside the vm realm, so compare its values, not the object (cross-realm prototypes).
  const body = sentBody(p.calls.posts[0]);
  assert.equal(body.add.length, 1);
  assert.equal(body.add[0], 7);
  await settle();
  assert.equal(p.view.hidden, true); // still closed; a pending write never reopens it
});

test("once the background write lands, the spine and list reconcile from the server", async () => {
  // The server strips the @-labels when a customer label goes on, returning the resulting label_ids.
  const p = pickerPage(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ label_ids: [7], message_labels: {} }) }));
  vm.runInContext("applyPickerChanges()", p.ctx);
  assert.equal(p.view.hidden, true);
  await settle();
  await settle();
  assert.deepEqual([...p.target.labels], [p.LABEL]); // reconciled from the server's answer
  assert.equal(p.calls.loadFolders, 1); // sidebar counts refreshed once the write lands
  assert.equal(p.calls.loadThreads, 1);
});

test("a background write that fails restores honestly and tells Scott", async () => {
  const p = pickerPage(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: "server said no" }) }));
  vm.runInContext("applyPickerChanges()", p.ctx);
  assert.equal(p.view.hidden, true); // closed regardless -- the failure never freezes the page
  await settle();
  await settle();
  assert.equal(p.calls.loadThreads, 1); // reconciled back to the server's truth
  // Two toasts: the optimistic undo, then the failure.
  assert.ok(p.calls.toasts.some((t) => /couldn.t update/i.test(t)), "a failure toast: " + p.calls.toasts.join(" | "));
});

test("Move to picks a label without waiting on the mirror, then hands off to archive", async () => {
  const p = pickerPage(); // POST never settles
  const handed = [];
  p.sandbox.pickerMoveHandler = function (move) { handed.push(move); };
  vm.runInContext("pickMoveLabel", p.ctx)(p.LABEL);
  // The picker is closed and the archive handler ran at once -- not after the label mirror confirms.
  assert.equal(p.view.hidden, true, "Move to must close the picker immediately");
  assert.equal(handed.length, 1);
  assert.equal(handed[0].name, "JPMC");
  assert.deepEqual([...handed[0].added], [7]); // copy into the test realm (move.added is built in the vm realm)
  assert.deepEqual([...p.target.labels], [p.LABEL]); // label reflected optimistically
  // The write was already fired synchronously, to the thread endpoint, with keepalive (a2923).
  assert.equal(p.calls.posts.length, 1);
  assert.equal(p.calls.posts[0].url, "/api/threads/gmail%3AT1/labels");
  assert.equal(p.calls.posts[0].opts.keepalive, true, "Move to's label write must be keepalive");
  await settle();
  assert.equal(p.view.hidden, true);
});

// A batch-endpoint stub: echo each requested thread back as a landed result, for tests that read the
// reconciled state. (`mark` lets a test fail a chosen conversation.)
const batchReply = (mark) => (url, opts) => {
  const threads = JSON.parse(opts.body).threads;
  return Promise.resolve({
    ok: true,
    json: () => Promise.resolve({
      results: threads.map((t, i) => (mark && mark(t, i)) || { thread_id: t.thread_id, message_labels: {}, label_ids: t.add }),
    }),
  });
};

test("Undo fires its label write synchronously and with keepalive", async () => {
  const p = pickerPage(); // POST never settles
  // Undo of a session that only ADDED label 7: the restore removes it again. One batched keepalive request.
  vm.runInContext("undoLabelChange", p.ctx)([{ thread_id: "gmail:T1", account: "a@x", labels: [] }], [7]);
  // Already issued inside the Undo click -- a reload a millisecond later can't lose it.
  assert.equal(p.calls.posts.length, 1);
  assert.equal(p.calls.posts[0].url, "/api/threads/labels");
  assert.equal(p.calls.posts[0].opts.keepalive, true, "Undo's label write must be keepalive");
  const body = sentBody(p.calls.posts[0]);
  assert.deepEqual(body.threads, [{ thread_id: "gmail:T1", add: [], remove: [7] }]); // the added label comes back off
  assert.equal(body.restore, true);
});

test("Undo on several conversations sends every restore in ONE request inside the click (a2927/a3051)", () => {
  const p = pickerPage(); // no POST ever settles, so one that waited for another would never be sent
  const ids = ["gmail:T1", "gmail:T2", "gmail:T3"];
  vm.runInContext("undoLabelChange", p.ctx)(ids.map((id) => ({ thread_id: id, account: "a@x", labels: [] })), [7]);
  // ONE keepalive request carries every conversation -- not one per thread, whose later POSTs a reload
  // right after Undo could sever before they reached the server (a3051).
  assert.equal(p.calls.posts.length, 1);
  assert.equal(p.calls.posts[0].url, "/api/threads/labels");
  assert.equal(p.calls.posts[0].opts.keepalive, true);
  assert.deepEqual(sentBody(p.calls.posts[0]).threads.map((t) => t.thread_id), ids);
});

test("Undo restores the conversations it can and says how many it couldn't (a2927)", async () => {
  // The server reports each conversation in the one response: here the first comes back an error.
  const p = pickerPage(batchReply((t, i) => (i === 0 ? { thread_id: t.thread_id, error: "server said no" } : null)));
  p.sandbox.allThreads = ["gmail:T1", "gmail:T2", "gmail:T3"].map((id) => ({ thread_id: id, labels: [p.LABEL] }));
  const undo = (ids) => vm.runInContext("undoLabelChange", p.ctx)(ids.map((id) => ({ thread_id: id, account: "a@x", labels: [] })), [7]);
  await undo(["gmail:T1", "gmail:T2", "gmail:T3"]);
  assert.deepEqual([...p.sandbox.allThreads].map((t) => t.labels.length), [1, 0, 0]);
  assert.deepEqual(p.calls.toasts, ["Couldn't undo the label change on 1 of 3 conversations."]);
  await undo(["gmail:T1"]);
  assert.equal(p.calls.toasts[1], "Couldn't undo the label change.");
});

test("Undo of a Move to sends the label restores with the archive's undo; what stayed moved gets its label back (a2927)", async () => {
  const p = pickerPage(batchReply());
  let undone;
  const undoing = new Promise((resolve) => { undone = resolve; });
  const snap = ["gmail:T1", "gmail:T2"].map((id) => ({ thread_id: id, account: "a@x", labels: [] }));
  const over = vm.runInContext("undoLabelChange", p.ctx)(snap, [7], undoing);
  // One batched restore for both, fired inside the click -- no answer about the archive yet.
  assert.equal(p.calls.posts[0].url, "/api/threads/labels");
  assert.deepEqual(sentBody(p.calls.posts[0]).threads, [
    { thread_id: "gmail:T1", add: [], remove: [7] },
    { thread_id: "gmail:T2", add: [], remove: [7] },
  ]);
  assert.equal(sentBody(p.calls.posts[0]).restore, true);
  await settle();
  assert.equal(p.calls.loadThreads, 0); // the list would still be without them: not read until the archive is undone
  undone(["gmail:T1"]); // T2's archive had already gone out
  await over;
  // T2 stayed moved, so one more batched request puts its label back (restore:false, a fresh filing).
  assert.equal(p.calls.posts.length, 2);
  assert.deepEqual(sentBody(p.calls.posts[1]).threads, [{ thread_id: "gmail:T2", add: [7], remove: [] }]);
  assert.equal(sentBody(p.calls.posts[1]).restore, false);
  assert.deepEqual([p.calls.loadThreads, p.calls.toasts.length], [1, 0]);
});
