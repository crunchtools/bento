"use strict";

// Unit tests for the pure logic exported by web/static/cache.js.
// These functions touch no browser APIs, so they run under node:test with no
// dependencies and no package.json. The implementation is the source of truth.

const test = require("node:test");
const assert = require("node:assert/strict");

const cache = require("../../web/static/cache.js");

// listKey

test("listKey: allinboxes maps to 'all'", () => {
  assert.equal(cache.listKey({ kind: "allinboxes" }), "all");
});

test("listKey: undefined / empty / unknown kind all fall back to 'all'", () => {
  assert.equal(cache.listKey(undefined), "all");
  assert.equal(cache.listKey({}), "all");
  assert.equal(cache.listKey({ kind: "somethingElse" }), "all");
  assert.equal(cache.listKey(null), "all");
});

test("listKey: folder selection is f:<account>:<folder>", () => {
  assert.equal(
    cache.listKey({ kind: "folder", account: "a@x.com", folder: "inbox" }),
    "f:a@x.com:inbox"
  );
});

test("listKey: folder with missing account/folder uses empty segments", () => {
  assert.equal(cache.listKey({ kind: "folder" }), "f::");
  assert.equal(cache.listKey({ kind: "folder", account: "a@x.com" }), "f:a@x.com:");
  assert.equal(cache.listKey({ kind: "folder", folder: "inbox" }), "f::inbox");
});

test("listKey: scoped label is l:<account>:<id>", () => {
  assert.equal(
    cache.listKey({ kind: "label", account: "a@x.com", id: 42 }),
    "l:a@x.com:42"
  );
});

test("listKey: unified cross-account label (account falsy AND path present) is lp:<path>", () => {
  assert.equal(
    cache.listKey({ kind: "label", account: "", path: "Customers/Acme" }),
    "lp:Customers/Acme"
  );
});

test("listKey: label with falsy account but no path falls to l::<id>", () => {
  assert.equal(cache.listKey({ kind: "label", account: "", id: 7 }), "l::7");
});

test("listKey: label with no account and no id yields empty id segment", () => {
  assert.equal(cache.listKey({ kind: "label" }), "l::");
});

test("listKey: path only wins when account is falsy (scoped label keeps account+id)", () => {
  // account truthy => path is ignored, scoped form is used
  assert.equal(
    cache.listKey({ kind: "label", account: "a@x.com", id: 9, path: "Customers/Acme" }),
    "l:a@x.com:9"
  );
});

// tombstonedThreadIds

test("tombstonedThreadIds: missing / empty delta gives an empty Set", () => {
  assert.ok(cache.tombstonedThreadIds(undefined) instanceof Set);
  assert.equal(cache.tombstonedThreadIds(undefined).size, 0);
  assert.equal(cache.tombstonedThreadIds(null).size, 0);
  assert.equal(cache.tombstonedThreadIds({}).size, 0);
  assert.equal(cache.tombstonedThreadIds({ tombstones: {} }).size, 0);
  assert.equal(cache.tombstonedThreadIds({ tombstones: { threads: [] } }).size, 0);
});

test("tombstonedThreadIds: ids are coerced to String and deduped into a Set", () => {
  const set = cache.tombstonedThreadIds({ tombstones: { threads: [1, "2", 3] } });
  assert.equal(set.size, 3);
  assert.ok(set.has("1"));
  assert.ok(set.has("2"));
  assert.ok(set.has("3"));
  // the originals (numbers) are NOT present as numbers
  assert.ok(!set.has(1));
  assert.ok(!set.has(3));
});

test("tombstonedThreadIds: null entries are skipped", () => {
  const set = cache.tombstonedThreadIds({ tombstones: { threads: [1, null, 2, undefined] } });
  assert.equal(set.size, 2);
  assert.ok(set.has("1"));
  assert.ok(set.has("2"));
});

// indexBy

test("indexBy: keys by String(obj[keyName]), last-wins on duplicates", () => {
  const map = cache.indexBy(
    [{ id: 1, v: "a" }, { id: 2, v: "b" }, { id: 1, v: "c" }],
    "id"
  );
  assert.ok(map instanceof Map);
  assert.equal(map.size, 2);
  assert.equal(map.get("1").v, "c");
  assert.equal(map.get("2").v, "b");
});

test("indexBy: null entries and entries missing the key are skipped", () => {
  const map = cache.indexBy(
    [{ id: 1, v: "a" }, null, { v: "no-key" }, { id: null, v: "null-key" }],
    "id"
  );
  assert.equal(map.size, 1);
  assert.equal(map.get("1").v, "a");
});

test("indexBy: null / missing array yields an empty Map", () => {
  assert.equal(cache.indexBy(null, "id").size, 0);
  assert.equal(cache.indexBy(undefined, "id").size, 0);
});

// patchThreadList

test("patchThreadList: removes tombstoned threads, preserving order of the rest", () => {
  const threads = [
    { thread_id: "a", v: 1 },
    { thread_id: "b", v: 2 },
    { thread_id: "c", v: 3 },
  ];
  const delta = { tombstones: { threads: ["b"] } };
  const res = cache.patchThreadList(threads, delta);
  assert.equal(res.changed, true);
  assert.deepEqual(res.list.map((t) => t.thread_id), ["a", "c"]);
});

test("patchThreadList: replaces an updated thread in its original position", () => {
  const threads = [
    { thread_id: "a", v: 1 },
    { thread_id: "b", v: 2 },
    { thread_id: "c", v: 3 },
  ];
  const fresh = { thread_id: "b", v: 99 };
  const res = cache.patchThreadList(threads, { threads: [fresh] });
  assert.equal(res.changed, true);
  assert.equal(res.list.length, 3);
  assert.equal(res.list[1], fresh); // identity: the delta object is what landed
  assert.equal(res.list[1].v, 99);
  assert.deepEqual(res.list.map((t) => t.thread_id), ["a", "b", "c"]);
});

test("patchThreadList: matches ids by String() (numeric list vs string delta id)", () => {
  const threads = [{ thread_id: 1, v: "old" }];
  const fresh = { thread_id: "1", v: "new" };
  const res = cache.patchThreadList(threads, { threads: [fresh] });
  assert.equal(res.changed, true);
  assert.equal(res.list[0], fresh);
});

test("patchThreadList: does NOT insert brand-new threads from delta.threads", () => {
  const threads = [{ thread_id: "a", v: 1 }];
  const delta = { threads: [{ thread_id: "z", v: 100 }] };
  const res = cache.patchThreadList(threads, delta);
  assert.equal(res.changed, false);
  assert.equal(res.list.length, 1);
  assert.equal(res.list[0].thread_id, "a");
});

test("patchThreadList: untouched threads pass through unchanged (changed=false)", () => {
  const threads = [{ thread_id: "a", v: 1 }, { thread_id: "b", v: 2 }];
  const res = cache.patchThreadList(threads, {});
  assert.equal(res.changed, false);
  assert.deepEqual(res.list, threads);
});

test("patchThreadList: delta mentioning only absent ids leaves list and changed=false", () => {
  const threads = [{ thread_id: "a", v: 1 }];
  const delta = {
    threads: [{ thread_id: "nope", v: 5 }],
    tombstones: { threads: ["gone"] },
  };
  const res = cache.patchThreadList(threads, delta);
  assert.equal(res.changed, false);
  assert.equal(res.list.length, 1);
});

test("patchThreadList: handles empty / null threads and empty delta gracefully", () => {
  const empty = cache.patchThreadList([], {});
  assert.deepEqual(empty.list, []);
  assert.equal(empty.changed, false);

  const nul = cache.patchThreadList(null, {});
  assert.deepEqual(nul.list, []);
  assert.equal(nul.changed, false);

  const nulDelta = cache.patchThreadList([{ thread_id: "a" }], null);
  assert.equal(nulDelta.changed, false);
  assert.equal(nulDelta.list.length, 1);
});

test("patchThreadList: order preservation with one replace and one tombstone", () => {
  // [A, B, C]; delta replaces B (with B') and tombstones C -> [A, B']
  const A = { thread_id: "A", v: 1 };
  const B = { thread_id: "B", v: 2 };
  const C = { thread_id: "C", v: 3 };
  const Bprime = { thread_id: "B", v: 22 };
  const res = cache.patchThreadList([A, B, C], {
    threads: [Bprime],
    tombstones: { threads: ["C"] },
  });
  assert.equal(res.changed, true);
  assert.equal(res.list.length, 2);
  assert.equal(res.list[0], A);
  assert.equal(res.list[1], Bprime);
});

test("patchThreadList: a thread both tombstoned and updated is removed (tombstone wins)", () => {
  const threads = [{ thread_id: "x", v: 1 }];
  const res = cache.patchThreadList(threads, {
    threads: [{ thread_id: "x", v: 2 }],
    tombstones: { threads: ["x"] },
  });
  assert.equal(res.changed, true);
  assert.equal(res.list.length, 0);
});

test("patchThreadList: threads with no thread_id are left in place untouched", () => {
  const noId = { v: "orphan" };
  const res = cache.patchThreadList([noId], {
    threads: [{ thread_id: "x" }],
    tombstones: { threads: ["y"] },
  });
  assert.equal(res.changed, false);
  assert.equal(res.list[0], noId);
});

// threadBelongsToView + selectionFromKey

test("threadBelongsToView: 'all' view takes any in_inbox thread, rejects one that isn't", () => {
  assert.equal(cache.threadBelongsToView({ in_inbox: true }, { kind: "allinboxes" }), true);
  assert.equal(cache.threadBelongsToView({ in_inbox: false }, { kind: "allinboxes" }), false);
  assert.equal(cache.threadBelongsToView({ in_inbox: true }, undefined), true); // unknown kind == all
});

test("threadBelongsToView: a folder view needs the account to match and the folder to fit", () => {
  const row = { in_inbox: true, account: "you@example.com", folders: [] };
  assert.equal(cache.threadBelongsToView(row, { kind: "folder", account: "you@example.com", folder: "inbox" }), true);
  assert.equal(cache.threadBelongsToView(row, { kind: "folder", account: "other@example.com", folder: "inbox" }), false);
  const starred = { in_inbox: true, account: "you@example.com", folders: ["starred"] };
  assert.equal(cache.threadBelongsToView(starred, { kind: "folder", account: "you@example.com", folder: "starred" }), true);
  assert.equal(cache.threadBelongsToView(row, { kind: "folder", account: "you@example.com", folder: "starred" }), false);
});

test("threadBelongsToView: a scoped label matches by id, a unified label by path", () => {
  const row = { account: "you@example.com", label_ids: [7, 42], label_paths: ["Work", "Customers/Acme"] };
  assert.equal(cache.threadBelongsToView(row, { kind: "label", account: "you@example.com", id: 42 }), true);
  assert.equal(cache.threadBelongsToView(row, { kind: "label", account: "you@example.com", id: 99 }), false);
  assert.equal(cache.threadBelongsToView(row, { kind: "label", account: "", path: "Customers/Acme" }), true);
  assert.equal(cache.threadBelongsToView(row, { kind: "label", account: "", path: "Nope" }), false);
});

test("selectionFromKey: inverts listKey for every view shape", () => {
  const cases = [
    { kind: "allinboxes" },
    { kind: "folder", account: "you@example.com", folder: "inbox" },
    { kind: "folder", account: "", folder: "" },
    { kind: "label", account: "you@example.com", id: 42 },
    { kind: "label", account: "", path: "Customers/Acme" },
  ];
  cases.forEach(function (sel) {
    assert.equal(cache.listKey(cache.selectionFromKey(cache.listKey(sel))), cache.listKey(sel));
  });
});

// patchThreadList — live insertion of new conversations (issue #121 step 5)

test("patchThreadList: inserts a new in_inbox thread into the 'all' view, newest-first", () => {
  const list = [{ thread_id: "a", timestamp: "2026-01-01T00:00:00+00:00", in_inbox: true }];
  const fresh = { thread_id: "z", timestamp: "2026-02-01T00:00:00+00:00", in_inbox: true, account: "you@example.com" };
  const res = cache.patchThreadList(list, { threads: [fresh] }, { kind: "allinboxes" });
  assert.equal(res.changed, true);
  assert.deepEqual(res.inserted.map((r) => r.thread_id), ["z"]);
  assert.deepEqual(res.list.map((r) => r.thread_id), ["z", "a"]); // the newer thread lands on top
});

test("patchThreadList: inserts a new thread into its folder view (account + inbox folder match)", () => {
  const sel = { kind: "folder", account: "you@example.com", folder: "inbox" };
  const fresh = { thread_id: "z", timestamp: "2026-02-01T00:00:00+00:00", in_inbox: true, account: "you@example.com" };
  const res = cache.patchThreadList([], { threads: [fresh] }, sel);
  assert.equal(res.changed, true);
  assert.deepEqual(res.list.map((r) => r.thread_id), ["z"]);
  // The same thread does NOT enter another account's folder view.
  const other = cache.patchThreadList([], { threads: [fresh] }, { kind: "folder", account: "other@example.com", folder: "inbox" });
  assert.equal(other.changed, false);
  assert.deepEqual(other.inserted, []);
});

test("patchThreadList: does NOT insert a new thread into a label view whose label it lacks", () => {
  const sel = { kind: "label", account: "you@example.com", id: 42 };
  const fresh = {
    thread_id: "z", timestamp: "2026-02-01T00:00:00+00:00", in_inbox: true,
    account: "you@example.com", label_ids: [7], label_paths: ["Work"],
  };
  const res = cache.patchThreadList([{ thread_id: "a", timestamp: "2026-01-01T00:00:00+00:00" }], { threads: [fresh] }, sel);
  assert.equal(res.changed, false);
  assert.deepEqual(res.inserted, []);
  assert.deepEqual(res.list.map((r) => r.thread_id), ["a"]); // the label view it lacks is untouched
  // Carrying the label id, the very same thread IS inserted.
  const carries = Object.assign({}, fresh, { label_ids: [42] });
  const yes = cache.patchThreadList([], { threads: [carries] }, sel);
  assert.equal(yes.changed, true);
  assert.deepEqual(yes.list.map((r) => r.thread_id), ["z"]);
});

test("patchThreadList: with no selection, a new thread is still NOT inserted (view unknown)", () => {
  const fresh = { thread_id: "z", timestamp: "2026-02-01T00:00:00+00:00", in_inbox: true };
  const res = cache.patchThreadList([{ thread_id: "a", timestamp: "2026-01-01T00:00:00+00:00" }], { threads: [fresh] });
  assert.equal(res.changed, false);
  assert.deepEqual(res.inserted, []);
  assert.deepEqual(res.list.map((r) => r.thread_id), ["a"]);
});

test("patchThreadList: an update to an existing row stays in place even with a selection (no double-insert)", () => {
  const list = [{ thread_id: "a", timestamp: "2026-01-01T00:00:00+00:00", in_inbox: true }];
  const fresh = { thread_id: "a", timestamp: "2026-03-01T00:00:00+00:00", in_inbox: true, snippet: "new" };
  const res = cache.patchThreadList(list, { threads: [fresh] }, { kind: "allinboxes" });
  assert.equal(res.changed, true);
  assert.deepEqual(res.inserted, []); // already present -> replaced in place, not inserted
  assert.equal(res.list.length, 1);
  assert.equal(res.list[0].snippet, "new");
});

test("patchThreadList: an update that moves a row OUT of the view drops it (a2848)", () => {
  // The thread carried label 42; the delta refreshes it without that label -> it no longer belongs to
  // the label-42 view and is removed, not left behind as a stale row (Gatehouse HIGH).
  const sel = { kind: "label", account: "you@example.com", id: 42 };
  const list = [
    { thread_id: "a", timestamp: "2026-02-01T00:00:00+00:00", account: "you@example.com", in_inbox: true, label_ids: [42] },
    { thread_id: "b", timestamp: "2026-01-01T00:00:00+00:00", account: "you@example.com", in_inbox: true, label_ids: [42] },
  ];
  const fresh = { thread_id: "a", timestamp: "2026-02-02T00:00:00+00:00", account: "you@example.com", in_inbox: true, label_ids: [7] };
  const res = cache.patchThreadList(list, { threads: [fresh] }, sel);
  assert.equal(res.changed, true);
  assert.deepEqual(res.list.map((r) => r.thread_id), ["b"]); // 'a' fell out of the label view
  assert.deepEqual(res.inserted, []);
});

test("patchThreadList: an update that stays in the view is replaced in place, not dropped (a2848)", () => {
  const sel = { kind: "folder", account: "you@example.com", folder: "inbox" };
  const list = [{ thread_id: "a", timestamp: "2026-01-01T00:00:00+00:00", account: "you@example.com", in_inbox: true }];
  const fresh = { thread_id: "a", timestamp: "2026-03-01T00:00:00+00:00", account: "you@example.com", in_inbox: true, snippet: "x" };
  const res = cache.patchThreadList(list, { threads: [fresh] }, sel);
  assert.deepEqual(res.list.map((r) => r.thread_id), ["a"]);
  assert.equal(res.list[0].snippet, "x");
});

test("patchThreadList: with no selection, an updated row is kept in place even if it would not match (a2848)", () => {
  // Without a known view the membership test can't run, so the in-place replace is preserved.
  const list = [{ thread_id: "a", timestamp: "2026-01-01T00:00:00+00:00", in_inbox: true }];
  const fresh = { thread_id: "a", timestamp: "2026-03-01T00:00:00+00:00", in_inbox: false, snippet: "y" };
  const res = cache.patchThreadList(list, { threads: [fresh] });
  assert.deepEqual(res.list.map((r) => r.thread_id), ["a"]);
  assert.equal(res.list[0].snippet, "y");
});

test("patchThreadList: a partial updated row (no membership fields) is kept in place, not dropped (a2848)", () => {
  // A bare upsert that doesn't carry in_inbox/labels can't be judged out of the view, so it keeps its
  // place exactly as before -- only a membership-bearing row that fails the view test is dropped.
  const sel = { kind: "allinboxes" };
  const list = [{ thread_id: "a", timestamp: "2026-01-01T00:00:00+00:00", in_inbox: true }];
  const fresh = { thread_id: "a", timestamp: "2026-03-01T00:00:00+00:00", subject: "bare" };
  const res = cache.patchThreadList(list, { threads: [fresh] }, sel);
  assert.deepEqual(res.list.map((r) => r.thread_id), ["a"]);
  assert.equal(res.list[0].subject, "bare");
});

test("patchThreadList: an empty poll returns the very same list reference, no walk (a2848)", () => {
  const list = [{ thread_id: "a", timestamp: "2026-01-01T00:00:00+00:00", in_inbox: true }];
  const res = cache.patchThreadList(list, { threads: [] }, { kind: "allinboxes" });
  assert.equal(res.changed, false);
  assert.equal(res.list, list);  // same reference back -> no per-view allocation on an empty poll
  assert.deepEqual(res.inserted, []);
});

test("patchThreadList: several new rows are merged newest-first in one pass (a2848)", () => {
  const list = [
    { thread_id: "m", timestamp: "2026-02-15T00:00:00+00:00", in_inbox: true },
    { thread_id: "o", timestamp: "2026-01-10T00:00:00+00:00", in_inbox: true },
  ];
  const fresh = [
    { thread_id: "n", timestamp: "2026-02-01T00:00:00+00:00", in_inbox: true, account: "you@example.com" },
    { thread_id: "z", timestamp: "2026-03-01T00:00:00+00:00", in_inbox: true, account: "you@example.com" },
    { thread_id: "p", timestamp: "2026-01-05T00:00:00+00:00", in_inbox: true, account: "you@example.com" },
  ];
  const res = cache.patchThreadList(list, { threads: fresh }, { kind: "allinboxes" });
  assert.deepEqual(res.list.map((r) => r.thread_id), ["z", "m", "n", "o", "p"]); // fully ordered by timestamp
  assert.deepEqual(res.inserted.map((r) => r.thread_id).sort(), ["n", "p", "z"]);
});

// reconcileHeld — rows parked behind the "N new" pill (issue #121 step 5, a2848)

test("reconcileHeld: drops a held row the delta tombstones (a2848)", () => {
  const held = [
    { thread_id: "x", in_inbox: true, timestamp: "2026-02-01T00:00:00+00:00" },
    { thread_id: "y", in_inbox: true, timestamp: "2026-01-01T00:00:00+00:00" },
  ];
  const out = cache.reconcileHeld(held, { tombstones: { threads: ["x"] } }, { kind: "allinboxes" });
  assert.deepEqual(out.map((r) => r.thread_id), ["y"]); // the tombstoned held row is gone, not re-inserted
});

test("reconcileHeld: swaps a held row for its fresher upsert (a2848)", () => {
  const held = [{ thread_id: "x", in_inbox: true, subject: "old", timestamp: "2026-02-01T00:00:00+00:00" }];
  const fresh = { thread_id: "x", in_inbox: true, subject: "new", timestamp: "2026-02-02T00:00:00+00:00" };
  const out = cache.reconcileHeld(held, { threads: [fresh] }, { kind: "allinboxes" });
  assert.equal(out.length, 1);
  assert.equal(out[0].subject, "new");
});

test("reconcileHeld: drops a held row an upsert moves out of the view (a2848)", () => {
  const sel = { kind: "label", account: "you@example.com", id: 42 };
  const held = [{ thread_id: "x", in_inbox: true, account: "you@example.com", label_ids: [42], timestamp: "2026-02-01T00:00:00+00:00" }];
  const fresh = { thread_id: "x", in_inbox: true, account: "you@example.com", label_ids: [7], timestamp: "2026-02-02T00:00:00+00:00" };
  const out = cache.reconcileHeld(held, { threads: [fresh] }, sel);
  assert.deepEqual(out, []); // lost its label -> no longer belongs to this label view
});

test("reconcileHeld: dedupes by thread_id, keeping held order (a2848)", () => {
  const held = [
    { thread_id: "x", in_inbox: true, timestamp: "2026-02-01T00:00:00+00:00" },
    { thread_id: "y", in_inbox: true, timestamp: "2026-01-20T00:00:00+00:00" },
    { thread_id: "x", in_inbox: true, timestamp: "2026-02-01T00:00:00+00:00" },
  ];
  const out = cache.reconcileHeld(held, {}, { kind: "allinboxes" });
  assert.deepEqual(out.map((r) => r.thread_id), ["x", "y"]);
});

test("reconcileHeld: an empty held set is returned untouched (a2848)", () => {
  assert.deepEqual(cache.reconcileHeld([], { threads: [{ thread_id: "z" }] }, { kind: "allinboxes" }), []);
});

test("mergeByTimestamp: ties place the new row ahead of an equal existing one (a2848)", () => {
  const list = [{ thread_id: "a", timestamp: "2026-02-01T00:00:00+00:00" }];
  const merged = cache.mergeByTimestamp(list, [{ thread_id: "b", timestamp: "2026-02-01T00:00:00+00:00" }]);
  assert.deepEqual(merged.map((r) => r.thread_id), ["b", "a"]);
  assert.equal(cache.mergeByTimestamp(list, []), list); // no new rows -> same reference, no copy
});

// nextCursor

test("nextCursor: delta.cursor present is returned", () => {
  assert.equal(cache.nextCursor({ cursor: "c2" }, "c1"), "c2");
});

test("nextCursor: delta.cursor === '' IS returned (uses != null, not falsy check)", () => {
  assert.equal(cache.nextCursor({ cursor: "" }, "c1"), "");
});

test("nextCursor: delta without a cursor keeps current", () => {
  assert.equal(cache.nextCursor({}, "c1"), "c1");
  assert.equal(cache.nextCursor({ threads: [] }, "c1"), "c1");
});

test("nextCursor: null delta keeps current", () => {
  assert.equal(cache.nextCursor(null, "c1"), "c1");
  assert.equal(cache.nextCursor(undefined, "c1"), "c1");
});

test("nextCursor: null delta with falsy current yields ''", () => {
  assert.equal(cache.nextCursor(null, ""), "");
  assert.equal(cache.nextCursor(null, undefined), "");
  assert.equal(cache.nextCursor({}, null), "");
});

// Browser cache API (getDetail/putDetail identity guards, a2795): a detail must never be served for, or filed
// under, a thread that isn't its own -- that is one way one thread's detail surfaced under another's header.
// A tiny in-memory fake stands in for idb.js so these run under node:test like the pure logic above.
function fakeIdb() {
  const stores = { meta: new Map(), lists: new Map(), details: new Map() };
  const db = {
    get: async function (store, key) { return stores[store].get(String(key)) || null; },
    put: async function (store, val) {
      const key = store === "details" ? val.thread_id : store === "lists" ? val.key : val.k;
      stores[store].set(String(key), val);
    },
    getAll: async function (store) { return Array.from(stores[store].values()); },
    putMany: async function (store, vals) { for (const v of vals) await db.put(store, v); },
    delMany: async function (store, keys) { for (const k of keys) stores[store].delete(String(k)); },
    clearAll: async function () { Object.values(stores).forEach(function (s) { s.clear(); }); },
  };
  return { stores: stores, open: async function () { return db; }, estimate: async function () { return null; } };
}

test("putDetail: refuses to file a detail under a key that isn't its own thread_id", async () => {
  const idb = fakeIdb();
  await cache.init({ idb: idb, fetch: null });
  await cache.putDetail("messenger:B", { thread_id: "messenger:A", messages: [] }); // mismatched -> dropped
  assert.equal(idb.stores.details.has("messenger:B"), false);
  await cache.putDetail("messenger:A", { thread_id: "messenger:A", messages: [] }); // matched -> stored
  assert.equal(idb.stores.details.has("messenger:A"), true);
});

test("getDetail: treats a detail stored under the wrong key as a miss", async () => {
  const idb = fakeIdb();
  await cache.init({ idb: idb, fetch: null });
  // Seed a corrupt row directly (its detail belongs to A but it's filed under B).
  idb.stores.details.set("messenger:B", { thread_id: "messenger:B", detail: { thread_id: "messenger:A" } });
  assert.equal(await cache.getDetail("messenger:B"), null); // identity guard -> miss, network will govern
  idb.stores.details.set("messenger:A", { thread_id: "messenger:A", detail: { thread_id: "messenger:A" } });
  assert.ok(await cache.getDetail("messenger:A")); // correct key -> served
});
