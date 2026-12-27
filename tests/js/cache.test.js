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

// patchDetail

test("patchDetail: null / undefined detail is returned as-or-null without throwing", () => {
  assert.equal(cache.patchDetail(null, {}), null);
  assert.equal(cache.patchDetail(undefined, {}), null);
});

test("patchDetail: detail without thread_id is returned unchanged", () => {
  const detail = { subject: "no id here" };
  assert.equal(cache.patchDetail(detail, {}), detail);
});

test("patchDetail: tombstoned thread returns null", () => {
  const detail = { thread_id: "t1", body: "hi" };
  assert.equal(
    cache.patchDetail(detail, { tombstones: { threads: ["t1"] } }),
    null
  );
});

test("patchDetail: a fresh detail from delta.details wins (returns that object)", () => {
  const detail = { thread_id: "t1", body: "old" };
  const fresh = { thread_id: "t1", body: "new" };
  const out = cache.patchDetail(detail, { details: [fresh] });
  assert.equal(out, fresh);
  assert.equal(out.body, "new");
});

test("patchDetail: fresh detail matched by String() across numeric/string ids", () => {
  const detail = { thread_id: 5, body: "old" };
  const fresh = { thread_id: "5", body: "new" };
  assert.equal(cache.patchDetail(detail, { details: [fresh] }), fresh);
});

test("patchDetail: with nothing relevant in the delta, the SAME object is returned", () => {
  const detail = { thread_id: "t1", body: "keep" };
  assert.equal(cache.patchDetail(detail, {}), detail);
  assert.equal(cache.patchDetail(detail, null), detail);
  assert.equal(
    cache.patchDetail(detail, { threads: [], details: [{ thread_id: "other" }] }),
    detail
  );
});

test("patchDetail: tombstone takes precedence over a fresh detail for the same id", () => {
  const detail = { thread_id: "t1", body: "old" };
  const out = cache.patchDetail(detail, {
    details: [{ thread_id: "t1", body: "new" }],
    tombstones: { threads: ["t1"] },
  });
  assert.equal(out, null);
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
