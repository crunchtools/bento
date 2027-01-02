"use strict";

// Integration tests for the browser cache API of web/static/cache.js: the read
// path, Clear, and delta sync. cache.js takes its IndexedDB adapter and its fetch
// as injectable dependencies (init({ idb, fetch })), so the whole sync loop runs
// under node:test with an in-memory store and a STUBBED /api/sync endpoint — no
// browser, no network. The delta contract under test is the one documented at the
// top of cache.js: GET /api/sync?since=<cursor> -> { cursor, reset, threads,
// details, tombstones:{threads} }.

const test = require("node:test");
const assert = require("node:assert/strict");

const cache = require("../../web/static/cache.js");

// --- An in-memory stand-in for idb.js -----------------------------------------
// Mirrors the handle cache.js uses (get/getAll/put/putMany/delMany/clearAll) and
// the module-level open/estimate. Each store is a Map keyed by that store's
// keyPath, matching idb.js's STORES. open() starts empty, as a cold database (or
// a schema-version bump) would.
function makeFakeIDB(opts) {
  opts = opts || {};
  const keyPaths = { lists: "key", details: "thread_id", meta: "k" };
  let stores;
  const getAllCounts = { lists: 0, details: 0, meta: 0 };
  function fresh() { return { lists: new Map(), details: new Map(), meta: new Map() }; }
  function keyOf(name, value) { return String(value[keyPaths[name]]); }
  const handle = {
    get: function (name, key) { return Promise.resolve(stores[name].get(String(key))); },
    getAll: function (name) { getAllCounts[name] += 1; return Promise.resolve(Array.from(stores[name].values())); },
    put: function (name, value) { stores[name].set(keyOf(name, value), value); return Promise.resolve(); },
    putMany: function (name, values) {
      (values || []).forEach(function (v) { stores[name].set(keyOf(name, v), v); });
      return Promise.resolve();
    },
    del: function (name, key) { stores[name].delete(String(key)); return Promise.resolve(); },
    delMany: function (name, keys) {
      (keys || []).forEach(function (k) { stores[name].delete(String(k)); });
      return Promise.resolve();
    },
    clear: function (name) { stores[name] = new Map(); return Promise.resolve(); },
    clearAll: function () { stores = fresh(); return Promise.resolve(); },
    _stores: function () { return stores; },
    _getAllCounts: function () { return getAllCounts; },
  };
  return {
    open: function () {
      if (opts.failOpen) return Promise.reject(new Error("IndexedDB unavailable"));
      // Real IndexedDB keeps its data across re-opens at the same version; only a
      // version bump (onupgradeneeded) wipes. So create the stores once.
      if (!stores) stores = fresh();
      return Promise.resolve(handle);
    },
    estimate: function () { return Promise.resolve(opts.estimate == null ? 4096 : opts.estimate); },
    _handle: handle,
  };
}

// A stubbed /api/sync endpoint. Records every URL it was called with (so a test
// can assert the cursor was sent) and replies with the queued delta objects in
// order; a `null` entry simulates a failed (non-ok) response.
function makeStubFetch(responses) {
  const calls = [];
  let i = 0;
  function f(url) {
    calls.push(url);
    const body = responses[Math.min(i, responses.length - 1)];
    i += 1;
    if (body === null) return Promise.resolve({ ok: false, status: 503, json: function () { return Promise.resolve({}); } });
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(body); } });
  }
  f.calls = calls;
  return f;
}

async function freshCache(idb, fetchFn) {
  const ok = await cache.init({ idb: idb, fetch: fetchFn });
  assert.equal(ok, true);
  return ok;
}

// --- init / availability ------------------------------------------------------

test("init: a failing open disables the cache (network-only), does not throw", async () => {
  const ok = await cache.init({ idb: makeFakeIDB({ failOpen: true }), fetch: makeStubFetch([{}]) });
  assert.equal(ok, false);
  assert.equal(cache.available(), false);
  // Read/sync calls on a disabled cache are safe no-ops.
  assert.equal(await cache.getList({ kind: "allinboxes" }), null);
  assert.equal(await cache.syncNow(), null);
});

test("init: seeds the cursor from the meta store so ?since resumes where it left off", async () => {
  const idb = makeFakeIDB();
  // Pre-seed a stored cursor as a prior session would have persisted it.
  await idb.open();
  await idb._handle.put("meta", { k: "sync_cursor", v: "cur-99" });
  const fetchFn = makeStubFetch([{ cursor: "cur-100" }]);
  await cache.init({ idb: idb, fetch: fetchFn });
  await cache.syncNow();
  assert.equal(fetchFn.calls[0], "/api/sync?since=cur-99");
});

// --- read path round-trips ----------------------------------------------------

test("getList/putList: round-trips a list under its view key", async () => {
  const idb = makeFakeIDB();
  await freshCache(idb, makeStubFetch([{}]));
  const sel = { kind: "folder", account: "a@x", folder: "INBOX" };
  assert.equal(await cache.getList(sel), null);
  await cache.putList(sel, [{ thread_id: "1" }, { thread_id: "2" }]);
  const got = await cache.getList(sel);
  assert.deepEqual(got.map(function (t) { return t.thread_id; }), ["1", "2"]);
});

test("getDetail/putDetail: round-trips a thread detail by id", async () => {
  const idb = makeFakeIDB();
  await freshCache(idb, makeStubFetch([{}]));
  assert.equal(await cache.getDetail("7"), null);
  await cache.putDetail("7", { thread_id: "7", messages: [{ message_id: "m1" }] });
  const d = await cache.getDetail("7");
  assert.equal(d.thread_id, "7");
  assert.equal(d.messages.length, 1);
});

// --- delta sync against the stubbed endpoint ----------------------------------

test("syncNow: GETs /api/sync?since=<cursor>, applies the delta, advances + persists the cursor", async () => {
  const idb = makeFakeIDB();
  const fetchFn = makeStubFetch([{
    cursor: "cur-1",
    reset: false,
    threads: [{ thread_id: "2", subject: "updated" }],
    details: [{ thread_id: "2", messages: [{ message_id: "m" }] }],
    tombstones: { threads: ["3"] },
  }]);
  await freshCache(idb, fetchFn);
  // Seed a cached list + two details; the delta updates 2 and tombstones 3.
  await cache.putList({ kind: "allinboxes" }, [{ thread_id: "1" }, { thread_id: "2", subject: "old" }, { thread_id: "3" }]);
  await cache.putDetail("3", { thread_id: "3" });

  let handed = null;
  let askedAt = 0;
  const before = Date.now();
  const delta = await cache.syncNow(function (d, at) { handed = d; askedAt = at; });

  assert.equal(fetchFn.calls[0], "/api/sync?since=");
  assert.equal(delta.cursor, "cur-1");
  assert.equal(handed.cursor, "cur-1", "onDelta receives the raw delta");
  assert.ok(askedAt >= before && askedAt <= Date.now(), "and when it was asked for");

  // List: 3 dropped, 2 replaced with the server row (order kept), 1 untouched.
  const list = await cache.getList({ kind: "allinboxes" });
  assert.deepEqual(list.map(function (t) { return t.thread_id; }), ["1", "2"]);
  assert.equal(list[1].subject, "updated");
  // Detail: 3's detail removed, 2's upserted.
  assert.equal(await cache.getDetail("3"), null);
  assert.equal((await cache.getDetail("2")).messages.length, 1);
  // Cursor persisted for next poll.
  assert.equal((idb._handle._stores().meta.get("sync_cursor")).v, "cur-1");
});

test("syncNow: the next poll sends the advanced cursor back as ?since", async () => {
  const idb = makeFakeIDB();
  const fetchFn = makeStubFetch([{ cursor: "cur-1" }, { cursor: "cur-2" }]);
  await freshCache(idb, fetchFn);
  await cache.syncNow();
  await cache.syncNow();
  assert.equal(fetchFn.calls[0], "/api/sync?since=");
  assert.equal(fetchFn.calls[1], "/api/sync?since=cur-1");
});

test("syncNow: a reset WITH a fresh cursor wipes the cache, then re-seeds the inbox from the payload", async () => {
  const idb = makeFakeIDB();
  const fetchFn = makeStubFetch([{
    cursor: "cur-new",
    reset: true,
    threads: [{ thread_id: "9", subject: "post-reset" }],
  }]);
  await freshCache(idb, fetchFn);
  await cache.putList({ kind: "allinboxes" }, [{ thread_id: "1" }]);
  await cache.putDetail("1", { thread_id: "1" });

  await cache.syncNow();

  // The old thread 1 is gone (wiped). The reset carries the whole inbox, so the
  // All-inboxes list is re-seeded from it -- that is what lets a cold cache show
  // the inbox offline right after the first online load, not only on a return visit.
  assert.equal(await cache.getDetail("1"), null);
  const list = await cache.getList({ kind: "allinboxes" });
  assert.deepEqual(list.map(function (t) { return t.thread_id; }), ["9"]);
  assert.equal((idb._handle._stores().meta.get("sync_cursor")).v, "cur-new");
});

test("syncNow: a reset with no threads clears the inbox list rather than keeping a stale one", async () => {
  const idb = makeFakeIDB();
  const fetchFn = makeStubFetch([{ cursor: "cur-new", reset: true, threads: [] }]);
  await freshCache(idb, fetchFn);
  await cache.putList({ kind: "allinboxes" }, [{ thread_id: "1" }]);

  await cache.syncNow();

  // Nothing to seed: the cleared list stays cleared, so no stale thread survives a reset.
  assert.equal(await cache.getList({ kind: "allinboxes" }), null);
});

test("syncNow: a reset WITHOUT a cursor is ignored (never loop on reset forever)", async () => {
  const idb = makeFakeIDB();
  const fetchFn = makeStubFetch([{ reset: true }]);
  await freshCache(idb, fetchFn);
  await cache.putDetail("1", { thread_id: "1" });
  await cache.syncNow();
  // Cache untouched: the cursorless reset was not honoured.
  assert.equal((await cache.getDetail("1")).thread_id, "1");
});

test("syncNow: a failed (non-ok) poll keeps cached data and does not advance the cursor", async () => {
  const idb = makeFakeIDB();
  // First seed a cursor, then a failing poll.
  const fetchFn = makeStubFetch([{ cursor: "cur-1" }, null]);
  await freshCache(idb, fetchFn);
  await cache.syncNow();
  await cache.putDetail("1", { thread_id: "1" });
  const res = await cache.syncNow();
  assert.equal(res, null);
  // Data kept; cursor still cur-1 so the next poll retries from the same point.
  assert.equal((await cache.getDetail("1")).thread_id, "1");
  assert.equal((idb._handle._stores().meta.get("sync_cursor")).v, "cur-1");
});

test("syncNow: a delta with no cursor keeps the current cursor (a plain poll)", async () => {
  const idb = makeFakeIDB();
  const fetchFn = makeStubFetch([{ cursor: "cur-1" }, { threads: [] }]);
  await freshCache(idb, fetchFn);
  await cache.syncNow();
  await cache.syncNow();
  assert.equal((idb._handle._stores().meta.get("sync_cursor")).v, "cur-1");
});

test("syncNow: an empty poll (no upserts/tombstones/details) never reads the lists store", async () => {
  const idb = makeFakeIDB();
  // Advance past the reset seed, then an empty delta poll (just a cursor move).
  const fetchFn = makeStubFetch([{ cursor: "cur-1" }, { cursor: "cur-2" }]);
  await freshCache(idb, fetchFn);
  await cache.syncNow(); // seed
  const before = idb._handle._getAllCounts().lists;
  await cache.syncNow(); // empty poll
  // The empty poll short-circuits: no getAll("lists"), so a 20s tick costs nothing.
  assert.equal(idb._handle._getAllCounts().lists, before);
  // ...but the cursor still advances so polling makes progress.
  assert.equal((idb._handle._stores().meta.get("sync_cursor")).v, "cur-2");
});

test("syncNow: a details-only delta updates the detail and still skips the lists store", async () => {
  const idb = makeFakeIDB();
  // Seed the cursor, then a delta carrying only details (no upserts, no tombstones).
  const fetchFn = makeStubFetch([
    { cursor: "cur-1" },
    { cursor: "cur-2", details: [{ thread_id: "7", messages: [{ message_id: "m" }] }] },
  ]);
  await freshCache(idb, fetchFn);
  await cache.syncNow(); // seed
  const before = idb._handle._getAllCounts().lists;
  await cache.syncNow(); // details-only delta
  // The detail is upserted into the cache...
  assert.equal((await cache.getDetail("7")).messages.length, 1);
  // ...but no tombstone or upsert can move a list, so the lists store is never read.
  assert.equal(idb._handle._getAllCounts().lists, before);
  assert.equal((idb._handle._stores().meta.get("sync_cursor")).v, "cur-2");
});

test("patchThreadList: a non-empty delta that touches no row in this list returns the same array", () => {
  const list = [{ thread_id: "1" }, { thread_id: "2" }];
  const res = cache.patchThreadList(list, { threads: [{ thread_id: "99" }], tombstones: { threads: ["98"] } });
  assert.equal(res.changed, false);
  assert.equal(res.list, list); // same reference: no allocation for an unaffected view
});

// --- Clear local cache --------------------------------------------------------

test("clear: empties the stores and resets the cursor to cold", async () => {
  const idb = makeFakeIDB();
  const fetchFn = makeStubFetch([{ cursor: "cur-1" }, { cursor: "cur-2" }]);
  await freshCache(idb, fetchFn);
  await cache.putList({ kind: "allinboxes" }, [{ thread_id: "1" }]);
  await cache.putDetail("1", { thread_id: "1" });
  await cache.syncNow(); // cursor -> cur-1

  await cache.clear();

  assert.equal(await cache.getList({ kind: "allinboxes" }), null);
  assert.equal(await cache.getDetail("1"), null);
  // Next poll starts cold from ?since= empty again.
  await cache.syncNow();
  assert.equal(fetchFn.calls[fetchFn.calls.length - 1], "/api/sync?since=");
});

test("size: delegates to the idb estimate", async () => {
  const idb = makeFakeIDB({ estimate: 2048 });
  await freshCache(idb, makeStubFetch([{}]));
  assert.equal(await cache.size(), 2048);
});
