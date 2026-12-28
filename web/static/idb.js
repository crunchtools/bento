/*
 * Bento IndexedDB adapter — a thin, promise-wrapped layer over IndexedDB.
 *
 * This is the only file that speaks the raw IndexedDB API. Everything above it
 * (cache.js) works through these promises, so the cache logic can be read and
 * unit-tested without a browser. No business logic lives here: open/get/put/
 * delete/clear and a size estimate, nothing more.
 *
 * Schema versioning (issue #30): the database version IS the cache schema
 * version. Bumping SCHEMA_VERSION in cache.js and passing it here triggers
 * onupgradeneeded, which drops every existing object store and recreates them
 * empty — a clean wipe-and-rebuild, exactly what "a schema change wipes the
 * cache and rebuilds it from the server" asks for. The server is always the
 * source of truth, so throwing the cache away is always safe.
 *
 * Security note: this cache is plaintext in the browser profile and holds real
 * mail. It is created only in the browser Scott runs; see cache.js and the
 * README for the "only open Bento in browsers you own" guidance.
 */
(function () {
  "use strict";

  // Names of the object stores. Each is keyed by the field named here. cache.js
  // owns what goes in them; this adapter only creates and addresses them.
  //   lists   — one entry per nav view (All inboxes, a folder, a label): the
  //             last-rendered list payload, keyed by a stable view key.
  //   details — one entry per opened thread: its full detail (messages, labels),
  //             keyed by thread_id. This is what makes a cached thread open fast.
  //   meta    — small key/value rows: the sync cursor and the schema version.
  const STORES = {
    lists: "key",
    details: "thread_id",
    meta: "k",
  };

  // Resolve when a request fires onsuccess, reject on onerror. The one place we
  // translate IDBRequest's event model into a promise.
  function reqPromise(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error("IndexedDB request failed")); };
    });
  }

  // Resolve when a transaction completes (so a write is durable before we move
  // on), reject on error/abort.
  function txPromise(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error || new Error("IndexedDB transaction failed")); };
      tx.onabort = function () { reject(tx.error || new Error("IndexedDB transaction aborted")); };
    });
  }

  // Open (and, on a version bump, rebuild) the database. Returns a handle object
  // with the store operations, or rejects if IndexedDB is unavailable.
  function open(dbName, version) {
    return new Promise(function (resolve, reject) {
      if (typeof indexedDB === "undefined" || !indexedDB) {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      let req;
      try {
        req = indexedDB.open(dbName, version);
      } catch (e) {
        reject(e);
        return;
      }
      // A version bump (or first open) lands here: drop every store we know about
      // and recreate it empty. Dropping unknown older stores too keeps upgrades
      // from a renamed schema clean.
      req.onupgradeneeded = function () {
        const db = req.result;
        Array.prototype.slice.call(db.objectStoreNames).forEach(function (name) {
          db.deleteObjectStore(name);
        });
        Object.keys(STORES).forEach(function (name) {
          db.createObjectStore(name, { keyPath: STORES[name] });
        });
      };
      req.onsuccess = function () { resolve(wrap(req.result)); };
      req.onerror = function () { reject(req.error || new Error("IndexedDB open failed")); };
      // If a newer tab holds an older version open, our upgrade is blocked. Fail
      // rather than hang; the caller falls back to network-only.
      req.onblocked = function () { reject(new Error("IndexedDB open blocked by another tab")); };
    });
  }

  // Wrap a live IDBDatabase in the small promise API the cache uses.
  function wrap(db) {
    function store(name, mode) {
      return db.transaction(name, mode).objectStore(name);
    }
    return {
      raw: db,

      get: function (name, key) {
        return reqPromise(store(name, "readonly").get(key));
      },

      getAll: function (name) {
        return reqPromise(store(name, "readonly").getAll());
      },

      put: function (name, value) {
        const tx = db.transaction(name, "readwrite");
        tx.objectStore(name).put(value);
        return txPromise(tx);
      },

      // Put many values in one transaction so a delta lands atomically.
      putMany: function (name, values) {
        if (!values || !values.length) return Promise.resolve();
        const tx = db.transaction(name, "readwrite");
        const os = tx.objectStore(name);
        values.forEach(function (v) { os.put(v); });
        return txPromise(tx);
      },

      del: function (name, key) {
        const tx = db.transaction(name, "readwrite");
        tx.objectStore(name).delete(key);
        return txPromise(tx);
      },

      delMany: function (name, keys) {
        if (!keys || !keys.length) return Promise.resolve();
        const tx = db.transaction(name, "readwrite");
        const os = tx.objectStore(name);
        keys.forEach(function (k) { os.delete(k); });
        return txPromise(tx);
      },

      clear: function (name) {
        const tx = db.transaction(name, "readwrite");
        tx.objectStore(name).clear();
        return txPromise(tx);
      },

      // Empty every data store (Clear local cache). meta is cleared too so the
      // next sync starts cold from the server.
      clearAll: function () {
        const names = Object.keys(STORES);
        const tx = db.transaction(names, "readwrite");
        names.forEach(function (n) { tx.objectStore(n).clear(); });
        return txPromise(tx);
      },

      close: function () { db.close(); },
    };
  }

  // Best-effort size of the cache, for the Settings readout. Uses the Storage
  // Manager estimate (origin-wide, so it also counts the service-worker shell
  // cache); returns null when the browser doesn't expose it.
  function estimate() {
    if (typeof navigator !== "undefined" && navigator.storage && navigator.storage.estimate) {
      return navigator.storage.estimate().then(function (e) {
        return (e && typeof e.usage === "number") ? e.usage : null;
      }).catch(function (err) {
        if (typeof console !== "undefined") console.warn("Bento: storage estimate failed", err);
        return null;
      });
    }
    return Promise.resolve(null);
  }

  const api = { open: open, estimate: estimate, STORES: STORES };
  if (typeof window !== "undefined") window.BentoIDB = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
