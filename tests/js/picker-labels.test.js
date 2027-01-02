// Labeling is one request per THREAD, not one per message (a2887). The picker opens from the labels
// the UI already holds (a list row's own chips, or the open conversation's), so a 1,000-message chat
// opens and saves as fast as a short one: applyPickerChanges fires a single POST /api/threads/<id>/labels
// per target thread, and reflects the result onto the list row and the open conversation at once, so
// "Back to the list" never shows the row briefly missing the label. Driven in a stub page, like snooze.test.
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

/** app-picker.js loaded in a stub page. `postImpl(url, body)` decides how each label POST resolves. */
function pickerPage(postImpl) {
  const posts = [];
  const sandbox = {
    // State the picker reads/writes (declared in app-helpers.js in the browser).
    pickerTargets: [],
    pickerInitialState: new Map(),
    pickerDesiredState: new Map(),
    pickerLabels: [],
    pickerDirty: false,
    labelUndoAdded: new Set(),
    labelUndoName: "",
    labelUndoSnapshot: null,
    // Catalogs the picker resolves ids against.
    labels: [],
    labelsById: new Map(),
    // The views reflectThreadLabels updates optimistically.
    allThreads: [],
    searchResults: [],
    searchMode: false,
    currentThread: null,
    viewMode: "original",
    document: { addEventListener() {} },
    applyCurrentView() {},
    renderDetailLabelsBar() {},
    setViewMode() {},
    // DOM / app seams the apply path touches, stubbed to no-ops.
    labelPickerView: {},
    pickerStatus: { textContent: "", appendChild() {} },
    closeOverlay() {},
    showToast() {},
    loadLabels() {},
    loadFolders() {},
    loadThreads() {},
    console: { warn() {}, error() {} },
    // The label writes go through postKept now (keepalive, a2923), which calls fetch; stub fetch so the real
    // postKept runs. It JSON-stringifies the body, so parse it back and record the same { url, body } object
    // the assertions already read -- nothing weakened, just the honest new transport.
    fetch(url, opts) {
      const body = JSON.parse(opts.body);
      posts.push({ url, body });
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(postImpl ? postImpl(url, body) : { label_ids: [], message_labels: {} }),
      });
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(SOURCE, ctx);
  return {
    ctx,
    sandbox,
    posts,
    // applyPickerChanges is optimistic + non-blocking (a2853): it reflects and closes synchronously, then
    // writes in the background. Flush the background writes so assertions see the reconciled state too.
    apply: async () => { vm.runInContext("applyPickerChanges", ctx)(); await settle(); await settle(); },
    undo: (snap, added, undoing) => vm.runInContext("undoLabelChange", ctx)(snap, added, undoing),
  };
}

/** A batch-endpoint (/api/threads/labels) stub: echo each requested thread back as a landed result. */
function batchOk(url, body) {
  return { results: (body.threads || []).map((t) => ({ thread_id: t.thread_id, message_labels: {}, label_ids: t.add })) };
}

/** Register a label in both catalogs so labelLookup resolves its id to an object. */
function addLabel(p, id, path) {
  const label = { id, name: path, path };
  p.sandbox.labels.push(label);
  p.sandbox.labelsById.set(id, label);
  return label;
}

/** Normalize a value created inside the VM realm so deepEqual compares by structure, not prototype. */
function plain(v) {
  return JSON.parse(JSON.stringify(v));
}

test("applying a label fires ONE request per thread, to the thread endpoint", async () => {
  const p = pickerPage((url, body) => ({ label_ids: body.add, message_labels: {} }));
  addLabel(p, 7, "Projects/RHEL");
  // One target thread that doesn't carry label 7 yet; the user toggled it on.
  p.sandbox.pickerTargets = [{ thread_id: "gmail:T1", account: "a@x", labels: [] }];
  p.sandbox.allThreads = [{ thread_id: "gmail:T1", labels: [] }];
  p.sandbox.pickerInitialState = new Map([[7, "off"]]);
  p.sandbox.pickerDesiredState = new Map([[7, "on"]]);

  await p.apply();

  // Exactly one POST, to the WHOLE-thread endpoint (never /api/messages/.../labels).
  assert.equal(p.posts.length, 1);
  assert.equal(p.posts[0].url, "/api/threads/gmail%3AT1/labels");
  assert.deepEqual(plain(p.posts[0].body), { add: [7], remove: [] });
  assert.ok(!p.posts.some((q) => q.url.indexOf("/api/messages/") === 0));
  // The list row was updated optimistically from the response, the moment the write landed.
  assert.deepEqual(plain(p.sandbox.allThreads[0].labels.map((l) => l.id)), [7]);
});

test("a 1,000-message thread is still one request (the picker never sees message count)", async () => {
  // The target carries only the thread id and the row's label union -- no per-message data at all --
  // so the request count is independent of how long the conversation is.
  const p = pickerPage((url, body) => ({ label_ids: body.add, message_labels: {} }));
  addLabel(p, 3, "Keep");
  p.sandbox.pickerTargets = [{ thread_id: "gmail:huge", account: "a@x", labels: [] }];
  p.sandbox.allThreads = [{ thread_id: "gmail:huge", labels: [] }];
  p.sandbox.pickerInitialState = new Map([[3, "off"]]);
  p.sandbox.pickerDesiredState = new Map([[3, "on"]]);

  await p.apply();

  assert.equal(p.posts.length, 1);
  assert.equal(p.posts[0].url, "/api/threads/gmail%3Ahuge/labels");
});

test("a bulk apply is one request per thread, each the whole thread", async () => {
  const p = pickerPage((url, body) => ({ label_ids: body.add, message_labels: {} }));
  addLabel(p, 9, "Done");
  p.sandbox.pickerTargets = [
    { thread_id: "gmail:A", account: "a@x", labels: [] },
    { thread_id: "gmail:B", account: "a@x", labels: [] },
  ];
  p.sandbox.allThreads = [{ thread_id: "gmail:A", labels: [] }, { thread_id: "gmail:B", labels: [] }];
  p.sandbox.pickerInitialState = new Map([[9, "off"]]);
  p.sandbox.pickerDesiredState = new Map([[9, "on"]]);

  await p.apply();

  assert.deepEqual(p.posts.map((q) => q.url), ["/api/threads/gmail%3AA/labels", "/api/threads/gmail%3AB/labels"]);
  assert.ok(p.posts.every((q) => q.body.add[0] === 9));
});

test("labeling the OPEN conversation updates its chips and its list row at once", async () => {
  const p = pickerPage((url, body) => ({ label_ids: body.add, message_labels: { "gmail:m1": body.add } }));
  addLabel(p, 4, "Now");
  p.sandbox.currentThread = { thread_id: "gmail:T1", messages: [{ message_id: "gmail:m1", labels: [] }], labels: [] };
  p.sandbox.allThreads = [{ thread_id: "gmail:T1", labels: [] }];
  p.sandbox.pickerTargets = [{ thread_id: "gmail:T1", account: "a@x", labels: [] }];
  p.sandbox.pickerInitialState = new Map([[4, "off"]]);
  p.sandbox.pickerDesiredState = new Map([[4, "on"]]);

  await p.apply();

  // Detail chips (thread + per-message) and the list row all carry the label immediately.
  assert.deepEqual(plain(p.sandbox.currentThread.labels.map((l) => l.id)), [4]);
  assert.deepEqual(plain(p.sandbox.currentThread.messages[0].labels.map((l) => l.id)), [4]);
  assert.deepEqual(plain(p.sandbox.allThreads[0].labels.map((l) => l.id)), [4]);
});

test("re-applying a label the thread already has writes nothing", async () => {
  const p = pickerPage();
  const keep = addLabel(p, 2, "Keep");
  p.sandbox.pickerTargets = [{ thread_id: "gmail:T1", account: "a@x", labels: [keep] }];
  // Desired matches initial (already on): applyPickerChanges should post nothing.
  p.sandbox.pickerInitialState = new Map([[2, "on"]]);
  p.sandbox.pickerDesiredState = new Map([[2, "on"]]);

  await p.apply();

  assert.equal(p.posts.length, 0);
});

test("undo restores every thread in ONE batched request (a3051)", async () => {
  const p = pickerPage(batchOk);
  addLabel(p, 1, "Orig");
  addLabel(p, 5, "Added");
  // Two threads were labeled this session (added id 5); their snapshot held only id 1.
  const snap = [
    { thread_id: "gmail:A", account: "a@x", labels: [1] },
    { thread_id: "gmail:B", account: "a@x", labels: [1] },
  ];
  p.sandbox.allThreads = [{ thread_id: "gmail:A", labels: [] }, { thread_id: "gmail:B", labels: [] }];

  await p.undo(snap, [5]);

  // ONE POST, to the batch endpoint, carrying every thread -- not one request per thread (the old path,
  // whose separate keepalive POSTs a reload right after Undo could sever partway, a2927/a3051).
  assert.equal(p.posts.length, 1);
  assert.equal(p.posts[0].url, "/api/threads/labels");
  const threads = p.posts[0].body.threads;
  assert.deepEqual(threads.map((t) => t.thread_id), ["gmail:A", "gmail:B"]);
  // Each thread re-adds its original and removes the session's addition.
  assert.ok(threads.every((t) => t.add.indexOf(1) >= 0 && t.remove.indexOf(5) >= 0));
  assert.equal(p.posts[0].body.restore, true);
});

test("a Move-to undo of eight conversations is one request, not eight (a3051)", async () => {
  // The bug: undoing a Move-to fired one keepalive POST per conversation, and a reload on the heels of the
  // Undo severed all but the first few before they reached the server (carrying=7 of 8 in the gate). One
  // request can't be torn partway, so every conversation's labels come back.
  const p = pickerPage(batchOk);
  addLabel(p, 1, "Orig");
  addLabel(p, 5, "Added");
  const snap = [];
  for (let i = 0; i < 8; i++) snap.push({ thread_id: "gmail:T" + i, account: "a@example.com", labels: [1] });
  p.sandbox.allThreads = snap.map((s) => ({ thread_id: s.thread_id, labels: [] }));
  // Move-to passes an `undoing` promise of the threads whose archive was undone -- here, all eight.
  const undoing = Promise.resolve(snap.map((s) => s.thread_id));

  await p.undo(snap, [5], undoing);

  assert.equal(p.posts.length, 1);
  assert.equal(p.posts[0].url, "/api/threads/labels");
  assert.equal(p.posts[0].body.threads.length, 8);
});

test("the list's bulk Labels opens the picker on each conversation, from the rows on screen (a2905)", async () => {
  const p = pickerPage();
  const inbox = fs.readFileSync(path.join(__dirname, "../../web/static/app-inbox.js"), "utf8");
  vm.runInContext(inbox, p.ctx);
  const acme = addLabel(p, 7, "organizations/Customers/Acme");
  // What a server read would say, for a picker that asks: message rows, which carry no conversation id.
  p.sandbox.getJSON = () => Promise.resolve({ account: "a@x", messages: [{ message_id: "gmail:m1", labels: [] }] });
  let opened = null;
  p.sandbox.openLabelPicker = (targets, opts) => { opened = { targets, opts }; };
  p.sandbox.allThreads = [{ thread_id: "gmail:A", account: "a@x", labels: [acme] }];
  p.sandbox.searchResults = [{ thread_id: "gmail:B", account: "a@x", labels: [] }]; // found by a search, not in the list

  await vm.runInContext("openBulkLabelPicker", p.ctx)(["gmail:A", "gmail:B"]);

  assert.deepEqual(plain(opened), {
    targets: [{ thread_id: "gmail:A", account: "a@x", labels: [acme] }, { thread_id: "gmail:B", account: "a@x", labels: [] }],
    opts: { account: "a@x" },
  });
});

test("undo puts a removed customer label back, along with the labels beside it (a2905)", async () => {
  const p = pickerPage(batchOk);
  addLabel(p, 1, "@Action");
  addLabel(p, 7, "organizations/Customers/Acme");
  p.sandbox.allThreads = [{ thread_id: "gmail:A", labels: [] }];
  await p.undo([{ thread_id: "gmail:A", account: "a@x", labels: [1, 7] }], []);
  // ``restore``: the server must not clear @Action because a customer label goes on. One batched request.
  assert.equal(p.posts.length, 1);
  assert.equal(p.posts[0].url, "/api/threads/labels");
  assert.deepEqual(plain(p.posts[0].body), { threads: [{ thread_id: "gmail:A", add: [1, 7], remove: [] }], restore: true });
  assert.deepEqual(plain(p.sandbox.allThreads[0].labels.map((l) => l.id)), [1, 7]);
});

test("Move-to undo: a conversation that stayed moved but whose label re-add fails is flagged (a3051)", async () => {
  // Undoing a Move-to first restores every conversation's pre-move labels (one batch, restore=true). A
  // conversation whose archive undo did NOT bring it back stayed moved, so its Move-to label must go back ON
  // -- a second batch (restore=false). When THAT batch fails for such a conversation, the user is told its
  // label could not be put back (app-picker.js undoLabelChange).
  const toasts = [];
  // The restore batch succeeds; the follow-up re-add batch (restore=false) fails every thread it carries.
  const p = pickerPage((url, body) => body.restore
    ? { results: body.threads.map((t) => ({ thread_id: t.thread_id, message_labels: {}, label_ids: t.add })) }
    : { results: body.threads.map((t) => ({ thread_id: t.thread_id, error: "server refused" })) });
  p.sandbox.showToast = (msg, kind) => toasts.push([msg, kind]);
  addLabel(p, 1, "Orig");
  addLabel(p, 5, "Added");
  p.sandbox.allThreads = [{ thread_id: "gmail:A", labels: [] }];
  const snap = [{ thread_id: "gmail:A", account: "a@example.com", labels: [1] }];
  // The archive undo brought nothing back: gmail:A stayed moved, so its Move-to label (id 5) must be re-added.
  const undoing = Promise.resolve([]);

  await p.undo(snap, [5], undoing);

  // Two batches: the restore, then the re-add for what stayed moved.
  assert.equal(p.posts.length, 2);
  assert.equal(p.posts[0].body.restore, true);
  assert.equal(p.posts[1].body.restore, false);
  assert.deepEqual(plain(p.posts[1].body.threads), [{ thread_id: "gmail:A", add: [5], remove: [] }]);
  // The re-add failed, so exactly the danger toast for what stayed moved fires (no generic undo-failed toast,
  // since the restore itself landed).
  assert.deepEqual(toasts, [["Couldn't put the label back on what stayed moved.", "danger"]]);
});
