/*
 * Bento local cache + delta sync (issue #30, slice 1).
 *
 * Why: today every inbox list and every conversation is fetched from the server
 * when it is opened, so open times vary with the network. This keeps the recent
 * list views and opened conversations in IndexedDB (via idb.js) and serves them
 * instantly, then quietly refreshes from the server. The result: a cached thread
 * opens in well under 100 ms even on a throttled network, and server-side changes
 * (read/unread, star, label, archive, new replies) patch into the view in place.
 *
 * Scope of this slice: the read path (stale-while-revalidate) and delta sync,
 * plus Settings → Clear local cache. Prefetch, an offline write outbox and LRU
 * retention are later slices of #30 and deliberately NOT here.
 *
 * Shape of the file: the pure logic (keys, merge, tombstones) is at the top with
 * no reference to window / fetch / IndexedDB, so it can be unit-tested under
 * node:test with no browser. The browser-facing cache API below it builds on
 * idb.js and fetch. The two are joined only through the pure functions.
 *
 * ---------------------------------------------------------------------------
 * Delta contract consumed from the server (new with the local-first server work):
 *
 *   GET /api/sync?since=<cursor>   ->   200 application/json
 *   {
 *     "cursor": "<opaque string>",        // store it; send it as ?since next time
 *     "reset": false,                     // true => wipe the cache, then apply
 *     "threads":    [ <list-item>, ... ], // changed/added rows, same shape as /api/threads
 *     "details":    [ <detail>, ... ],    // optional: full thread details that changed
 *     "tombstones": { "threads": ["<thread_id>", ...] }  // removed OR archived from every view
 *   }
 *
 * The cursor is opaque to the client: a monotonic change-log position or a
 * per-row version, the server's choice. An empty / absent ?since asks for the
 * current cursor to seed from (the client then renders cached data and waits for
 * the first real delta). A cursor the server no longer recognises comes back as
 * `reset: true`, which rebuilds the cache from scratch. Unknown keys are ignored,
 * so the server may grow the payload without breaking an older client.
 * ---------------------------------------------------------------------------
 */
(function () {
  "use strict";

  // Bump this when the cached shape changes in a way that makes old rows wrong.
  // It is the IndexedDB version too (see idb.js), so a bump drops and rebuilds
  // every store — the "schema change wipes the cache" rule. The server is always
  // the source of truth, so a cold rebuild is always safe.
  const SCHEMA_VERSION = 1;
  const DB_NAME = "bento-cache";
  const CURSOR_KEY = "sync_cursor";

  // Pure logic (no browser APIs) — unit-tested in cache.test.js.

  // A stable key for a nav selection, matching loadThreads' view dimensions so
  // each distinct list view caches independently. Mirrors app.js's selection:
  //   { kind:"allinboxes" }                         -> "all"
  //   { kind:"folder", account, folder }            -> "f:<account>:<folder>"
  //   { kind:"label", account, id }                 -> "l:<account>:<id>"  (scoped)
  //   { kind:"label", account:"", path }            -> "lp:<path>"         (unified, cross-account)
  function listKey(selection) {
    const s = selection || {};
    if (s.kind === "folder") return "f:" + (s.account || "") + ":" + (s.folder || "");
    if (s.kind === "label") {
      if (!s.account && s.path) return "lp:" + s.path;
      return "l:" + (s.account || "") + ":" + (s.id == null ? "" : s.id);
    }
    return "all";
  }

  // The set of thread ids the delta says are gone (deleted) or archived out of
  // every view. Both are removals as far as a cached list is concerned.
  function tombstonedThreadIds(delta) {
    const t = (delta && delta.tombstones && delta.tombstones.threads) || [];
    const set = new Set();
    t.forEach(function (id) { if (id != null) set.add(String(id)); });
    return set;
  }

  // Index an array of objects by a key field, last-wins on duplicates.
  function indexBy(arr, keyName) {
    const map = new Map();
    (arr || []).forEach(function (o) {
      if (o && o[keyName] != null) map.set(String(o[keyName]), o);
    });
    return map;
  }

  // Whether a thread row belongs in the list for a nav selection -- the client-side mirror of the
  // server's list filters, keyed like listKey:
  //   "all"   -> in the inbox (in_inbox).
  //   folder  -> account matches AND the folder fits: inbox folders ("" / "inbox" / "allinboxes") by
  //              in_inbox, a reserved folder by its token.
  //   label   -> scoped: the row carries that label id; unified: it carries that label path.
  // The fields (in_inbox, folders, label_ids, label_paths) ride on the delta upserts
  // (_thread_row_json); a row missing them doesn't match.
  function threadBelongsToView(row, selection) {
    if (!row) return false;
    const s = selection || {};
    if (s.kind === "folder") {
      if (s.account && row.account !== s.account) return false;
      const folder = s.folder || "";
      if (folder === "" || folder === "inbox" || folder === "allinboxes") return !!row.in_inbox;
      return (row.folders || []).indexOf(folder) >= 0;
    }
    if (s.kind === "label") {
      if (!s.account && s.path) return (row.label_paths || []).indexOf(s.path) >= 0;
      const ids = row.label_ids || [];
      for (let i = 0; i < ids.length; i++) { if (String(ids[i]) === String(s.id)) return true; }
      return false;
    }
    return !!row.in_inbox; // "all" (allinboxes / unknown kind)
  }

  // Insert one row into a newest-first-by-timestamp list, in place, keeping it ordered: before the
  // first row whose timestamp is older, else at the end. A row with no timestamp sorts oldest (end).
  function insertByTimestamp(list, row) {
    const ts = (row && row.timestamp) || "";
    for (let i = 0; i < list.length; i++) {
      const at = (list[i] && list[i].timestamp) || "";
      if (ts >= at) { list.splice(i, 0, row); return; }
    }
    list.push(row);
  }

  // The nav selection a stored list's key stands for -- the inverse of listKey, so _applyToStores can
  // patch every cached view coherently (each list knows its own view from its key).
  function selectionFromKey(key) {
    const k = key || "";
    if (k.indexOf("f:") === 0) {
      const rest = k.slice(2);
      const i = rest.indexOf(":");
      return { kind: "folder", account: rest.slice(0, i), folder: rest.slice(i + 1) };
    }
    if (k.indexOf("lp:") === 0) return { kind: "label", account: "", path: k.slice(3) };
    if (k.indexOf("l:") === 0) {
      const rest = k.slice(2);
      const i = rest.indexOf(":");
      const idStr = rest.slice(i + 1);
      return { kind: "label", account: rest.slice(0, i), id: idStr === "" ? null : Number(idStr) };
    }
    return { kind: "allinboxes" };
  }

  // Patch one cached list (array of thread list-items) with a delta: drop tombstoned/archived
  // threads, replace any updated row in place (so the list doesn't jump under the reader), and --
  // when a ``selection`` is given -- INSERT brand-new upserts that belong to that view, ordered by
  // timestamp (newest-first, so a newer thread lands at/near the top). Without a selection the view
  // is unknown, so new threads are not placed (they surface on the next full load). Returns
  // { list, changed, inserted }, where ``inserted`` is the rows newly added to this view.
  function patchThreadList(threads, delta, selection) {
    const dead = tombstonedThreadIds(delta);
    const updates = indexBy(delta && delta.threads, "thread_id");
    const src = threads || [];
    const present = new Set();
    for (let i = 0; i < src.length; i++) {
      const t = src[i];
      if (t && t.thread_id != null) present.add(String(t.thread_id));
    }
    // New rows for this view: delta upserts not already here, not tombstoned, that belong to the view.
    const inserts = [];
    if (selection) {
      ((delta && delta.threads) || []).forEach(function (row) {
        const id = row && row.thread_id != null ? String(row.thread_id) : null;
        if (id == null || present.has(id) || dead.has(id)) return;
        if (threadBelongsToView(row, selection)) inserts.push(row);
      });
    }
    // The common empty poll (no tombstones, no upserts, nothing to insert) can move no list at all:
    // skip the walk and the per-view allocation entirely.
    if (dead.size === 0 && updates.size === 0 && inserts.length === 0) {
      return { list: src, changed: false, inserted: [] };
    }
    // A non-empty delta still leaves most views untouched; a view holding none of the affected ids
    // and gaining no new rows is handed back unchanged rather than rebuilt and rewritten.
    let affected = false;
    for (let i = 0; i < src.length; i++) {
      const t = src[i];
      const id = t && t.thread_id != null ? String(t.thread_id) : null;
      if (id != null && (dead.has(id) || updates.has(id))) { affected = true; break; }
    }
    if (!affected && inserts.length === 0) return { list: src, changed: false, inserted: [] };
    const out = [];
    src.forEach(function (t) {
      const id = t && t.thread_id != null ? String(t.thread_id) : null;
      if (id != null && dead.has(id)) return;
      if (id != null && updates.has(id)) { out.push(updates.get(id)); return; }
      out.push(t);
    });
    inserts.forEach(function (row) { insertByTimestamp(out, row); });
    return { list: out, changed: true, inserted: inserts };
  }

  // The cursor to persist after applying a delta: the delta's own, else keep what
  // we had (a delta with no cursor is a no-op poll).
  function nextCursor(delta, current) {
    return (delta && delta.cursor != null) ? delta.cursor : (current || "");
  }

  // Browser cache API — built on idb.js + fetch. Not exercised by the node tests;
  // verified live in the browser (the <100 ms open and the delta refresh).

  let _db = null;          // the open idb handle, or null when unavailable
  let _cursor = "";        // last sync cursor
  let _idb = null;         // the idb module (injectable for tests)
  let _fetch = null;       // fetch fn (injectable for tests)
  let _timer = null;       // delta-sync interval handle
  let _syncing = false;    // guards against overlapping delta polls

  function available() { return !!_db; }

  // Open the database and read the stored cursor. Resolves even on failure (with
  // the cache simply disabled), so a browser without IndexedDB, in private mode,
  // or with a blocked upgrade still runs the app network-only.
  async function init(opts) {
    opts = opts || {};
    _idb = opts.idb || (typeof window !== "undefined" ? window.BentoIDB : null);
    _fetch = opts.fetch || (typeof fetch !== "undefined" ? fetch.bind(null) : null);
    if (!_idb) return false;
    try {
      _db = await _idb.open(DB_NAME, SCHEMA_VERSION);
      const row = await _db.get("meta", CURSOR_KEY);
      _cursor = (row && row.v) || "";
      return true;
    } catch (e) {
      if (typeof console !== "undefined") console.warn("Bento: local cache unavailable, running network-only", e);
      _db = null;
      return false;
    }
  }

  // --- Read path ----------------------------------------------------------

  async function getList(selection) {
    if (!_db) return null;
    try {
      const row = await _db.get("lists", listKey(selection));
      return row ? row.threads : null;
    } catch (e) { if (typeof console !== "undefined") console.warn("Bento: cache getList failed", e); return null; }
  }

  async function putList(selection, threads) {
    if (!_db || !Array.isArray(threads)) return;
    try {
      await _db.put("lists", { key: listKey(selection), threads: threads, ts: Date.now() });
    } catch (e) { if (typeof console !== "undefined") console.warn("Bento: cache putList failed", e); }
  }

  async function getDetail(threadId) {
    if (!_db || !threadId) return null;
    try {
      const row = await _db.get("details", String(threadId));
      if (!row || !row.detail) return null;
      // Identity guard: never hand back a detail stored under the wrong key (its own thread_id disagrees with
      // the key it's filed under). A mismatched entry is treated as a miss so the network copy governs (a2795).
      if (row.detail.thread_id != null && String(row.detail.thread_id) !== String(threadId)) return null;
      return row.detail;
    } catch (e) { if (typeof console !== "undefined") console.warn("Bento: cache getDetail failed", e); return null; }
  }

  async function putDetail(threadId, detail) {
    if (!_db || !threadId || !detail) return;
    // Never file a detail under a key that isn't its own thread_id -- that is exactly how one thread's detail
    // ends up served for another (a2795). A mismatch is dropped rather than cached wrong.
    if (detail.thread_id != null && String(detail.thread_id) !== String(threadId)) {
      if (typeof console !== "undefined") console.warn("Bento: refusing to cache a detail under a mismatched key");
      return;
    }
    try {
      await _db.put("details", { thread_id: String(threadId), detail: detail, ts: Date.now() });
    } catch (e) { if (typeof console !== "undefined") console.warn("Bento: cache putDetail failed", e); }
  }

  // --- Clear + size (Settings → Clear local cache) ------------------------

  async function clear() {
    if (!_db) return;
    try {
      await _db.clearAll();
      _cursor = "";
    } catch (e) { if (typeof console !== "undefined") console.warn("Bento: clearing cache failed", e); }
  }

  function size() {
    if (!_idb || !_idb.estimate) return Promise.resolve(null);
    return _idb.estimate();
  }

  // --- Delta sync ---------------------------------------------------------

  async function _persistCursor() {
    if (!_db) return;
    try { await _db.put("meta", { k: CURSOR_KEY, v: _cursor }); }
    catch (e) { if (typeof console !== "undefined") console.warn("Bento: persisting cursor failed", e); }
  }

  // Apply a delta across the WHOLE cache (every stored list + the details), so
  // the cache stays coherent, not just the view in front of the reader.
  async function _applyToStores(delta) {
    if (!_db) return;
    const deadSet = tombstonedThreadIds(delta);
    const hasUpserts = !!(delta && delta.threads && delta.threads.length);
    const hasDetails = !!(delta && delta.details && delta.details.length);
    // An empty poll (no tombstones, no upserts, no details) is the common case on
    // a 20s tick: it touches nothing, so skip the stores entirely rather than
    // reading every cached list and rebuilding arrays only to discard them.
    if (deadSet.size === 0 && !hasUpserts && !hasDetails) return;
    // Lists: only tombstones and thread upserts can move a list, so read+patch the
    // cached lists only when the delta carries one of those.
    if (deadSet.size || hasUpserts) {
      try {
        const rows = await _db.getAll("lists");
        const rewritten = [];
        rows.forEach(function (row) {
          // Each stored list knows its own view from its key, so a new thread is inserted into exactly
          // the cached views it belongs to (and nowhere else) -- the whole cache stays coherent, not
          // just the view in front of the reader.
          const res = patchThreadList(row.threads, delta, selectionFromKey(row.key));
          if (res.changed) rewritten.push({ key: row.key, threads: res.list, ts: row.ts });
        });
        if (rewritten.length) await _db.putMany("lists", rewritten);
      } catch (e) { if (typeof console !== "undefined") console.warn("Bento: delta list patch failed", e); }
    }
    // Details: drop tombstoned, then upsert fresh — excluding any id the same delta
    // also tombstoned, so a self-contradictory delta lets the delete win.
    try {
      const dead = Array.from(deadSet);
      if (dead.length) await _db.delMany("details", dead);
      const fresh = (((delta && delta.details) || []).filter(function (d) {
        return d && d.thread_id != null && !deadSet.has(String(d.thread_id));
      }));
      if (fresh.length) {
        await _db.putMany("details", fresh.map(function (d) {
          return { thread_id: String(d.thread_id), detail: d, ts: Date.now() };
        }));
      }
    } catch (e) { if (typeof console !== "undefined") console.warn("Bento: delta detail patch failed", e); }
  }

  // One delta poll. Fetches since the stored cursor, applies the result to the
  // cache, advances the cursor, and hands the raw delta to onDelta so the UI can
  // patch what's on screen. Returns the delta, or null when nothing was done.
  async function syncNow(onDelta) {
    // Skip if the cache is off, there's no fetch, or a poll is already in flight —
    // overlapping polls would re-apply the same cursor's delta twice.
    if (!_db || !_fetch || _syncing) return null;
    _syncing = true;
    try {
      let delta;
      try {
        const resp = await _fetch("/api/sync?since=" + encodeURIComponent(_cursor), {
          headers: { Accept: "application/json" },
        });
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        delta = await resp.json();
      } catch (e) {
        // Offline, or the delta endpoint isn't up yet: stay on cached data and let the
        // next tick retry. Logged like the app's other 20-second polls, not swallowed.
        if (typeof console !== "undefined") console.warn("Bento: delta sync poll failed", e);
        return null;
      }
      if (!delta || typeof delta !== "object") return null;
      // A reset wipes the cache: it carries the whole inbox (upserts only), so the stale
      // lists/details it replaces must go first. It must carry a fresh cursor — without one
      // we'd poll ?since= empty next tick and reset forever, so a reset with no cursor is
      // ignored rather than looped on.
      if (delta.reset && delta.cursor != null) {
        await clear();
        // Seed the default All-inboxes list straight from the reset payload, so a cold cache is
        // usable OFFLINE after the very first online load. Without this the clear above wipes the
        // list loadThreads just cached and nothing rebuilds it until a later (warm-cursor) visit,
        // which is why an offline reload showed an empty inbox. A per-view (folder/label) load
        // still caches its own list on demand; the inbox is the one that must survive a cold start.
        if (Array.isArray(delta.threads) && delta.threads.length) {
          await putList({ kind: "allinboxes" }, delta.threads);
        }
      }
      await _applyToStores(delta);
      _cursor = nextCursor(delta, _cursor);
      await _persistCursor();
      if (typeof onDelta === "function") {
        try { onDelta(delta); } catch (e) { if (typeof console !== "undefined") console.warn("Bento: onDelta handler failed", e); }
      }
      return delta;
    } finally {
      _syncing = false;
    }
  }

  // Poll for deltas on an interval. Safe to call once; a second call replaces the
  // timer. Does a first poll immediately so a stale cached view freshens at once.
  function startDeltaSync(onDelta, intervalMs) {
    if (!_db || !_fetch) return;
    if (_timer) clearInterval(_timer);
    syncNow(onDelta);
    _timer = setInterval(function () { syncNow(onDelta); }, intervalMs || 20000);
  }

  function stopDeltaSync() {
    if (_timer) { clearInterval(_timer); _timer = null; }
  }

  const api = {
    // constants
    SCHEMA_VERSION: SCHEMA_VERSION,
    DB_NAME: DB_NAME,
    // pure logic (exported for tests)
    listKey: listKey,
    selectionFromKey: selectionFromKey,
    tombstonedThreadIds: tombstonedThreadIds,
    indexBy: indexBy,
    threadBelongsToView: threadBelongsToView,
    insertByTimestamp: insertByTimestamp,
    patchThreadList: patchThreadList,
    nextCursor: nextCursor,
    // browser cache API
    init: init,
    available: available,
    getList: getList,
    putList: putList,
    getDetail: getDetail,
    putDetail: putDetail,
    clear: clear,
    size: size,
    syncNow: syncNow,
    startDeltaSync: startDeltaSync,
    stopDeltaSync: stopDeltaSync,
  };
  if (typeof window !== "undefined") window.BentoCache = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
