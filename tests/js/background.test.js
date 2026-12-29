"use strict";

// Worker-level test of openGmailTabs (extension/chrome/background.js): the worker is loaded into a
// node vm with a fake chrome, so the real WHOAMI round trip feeds the real tab picker. Guards the
// case that stranded every action on one account: two tabs open, the stale one answering first.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "../../extension/chrome");

// A chrome whose tabs.query returns `tabs` and whose tabs.sendMessage answers WHOAMI from `replies`
// (by tab id), in the order the tabs are listed. Every other chrome.* call is a no-op.
function loadWorker(tabs, replies) {
  // The chrome.* calls this test does not observe: listeners, alarms, storage, reloads.
  const noop = () => undefined;
  const listener = { addListener: noop };
  const chrome = {
    runtime: { onMessage: listener, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { create: noop, onAlarm: listener },
    action: { onClicked: listener },
    storage: { local: { get: noop, set: () => Promise.resolve() } },
    tabs: {
      query: (filter, callback) => {
        // The worker's startup query (Gmail and Slack together) gets nothing.
        callback(Array.isArray(filter.url) ? [] : tabs);
      },
      sendMessage: (tabId, message, callback) => {
        if (message.type === "BENTO_WHOAMI") callback(replies[tabId]);
      },
      reload: noop,
    },
  };
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, fetch: noop });
  context.importScripts = (name) => {
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  };
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, {
    filename: "background.js",
  });
  return context;
}

test("openGmailTabs: a live tab wins over a stale one on the same account that answered first", async () => {
  const worker = loadWorker([{ id: 1 }, { id: 2 }], {
    1: { account: "a@example.com", session: false },
    2: { account: "a@example.com", session: true },
  });
  const byAccount = await worker.openGmailTabs();
  assert.equal(byAccount.get("a@example.com"), 2);
});

test("openGmailTabs: a stale tab is still used when it is the account's only tab", async () => {
  const worker = loadWorker([{ id: 1 }, { id: 2 }], {
    1: { account: "a@example.com", session: false },
    2: { account: "b@example.com", session: true },
  });
  const byAccount = await worker.openGmailTabs();
  assert.equal(byAccount.get("a@example.com"), 1);
  assert.equal(byAccount.get("b@example.com"), 2);
});

test("openGmailTabs: a discarded tab or one that never answers is left out", async () => {
  const worker = loadWorker([{ id: 1, discarded: true }, { id: 2 }], {
    1: { account: "a@example.com", session: true },
    2: undefined,
  });
  const byAccount = await worker.openGmailTabs();
  assert.equal(byAccount.size, 0);
});

// A worker whose fetch records every request (method, path without the version tag, parsed JSON
// body) and answers 200, so a post sequence can be asserted. Only the fields postInbox needs are
// mocked; everything else is a no-op, as in loadWorker.
function loadWorkerRecording(calls) {
  const noop = () => undefined;
  const listener = { addListener: noop };
  const chrome = {
    runtime: { onMessage: listener, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { create: noop, onAlarm: listener },
    action: { onClicked: listener, setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    storage: { local: { get: noop, set: () => Promise.resolve() },
      session: { get: noop, set: () => Promise.resolve() } },
    tabs: { query: (filter, cb) => cb([]), sendMessage: noop, reload: noop },
  };
  const fetch = (url, opts) => {
    const path = String(url).replace(/[?&]v=[^&]*/, "");
    calls.push({ method: (opts && opts.method) || "GET", path: path,
      body: opts && opts.body ? JSON.parse(opts.body) : null });
    return Promise.resolve({ status: 200, json: () => Promise.resolve({}) });
  };
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, fetch });
  context.importScripts = (name) => {
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  };
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  return context;
}

function categoryTruthCalls(calls) {
  return calls.filter((c) => c.path.endsWith("/api/category-truth")).map((c) => c.body);
}

test("postInbox: a full, complete, non-empty read posts each category's truth", async () => {
  const calls = [];
  const worker = loadWorkerRecording(calls);
  const read = {
    ok: true, complete: true,
    ids: ["a1", "a2", "a3"],
    rows: [{ source_message_id: "a1" }, { source_message_id: "a2" }, { source_message_id: "a3" }],
    categories: { primary: ["a3"], promotions: ["a1"], social: ["a2"], updates: [], forums: [], purchases: [] },
  };
  await worker.postInbox("you@example.com", read, true);
  const cats = categoryTruthCalls(calls);
  // One post per category Bento owns -- Primary and Purchases now included (swept like the rest).
  assert.deepEqual(cats.map((b) => b.category),
    ["primary", "promotions", "social", "updates", "forums", "purchases"]);
  for (const b of cats) {
    assert.equal(b.account, "you@example.com");
    assert.equal(b.source, "gmail");
    assert.equal(b.complete, true); // a complete read is authoritative, so removals apply server-side
  }
  assert.deepEqual(cats.find((b) => b.category === "promotions").ids, ["a1"]);
  assert.deepEqual(cats.find((b) => b.category === "social").ids, ["a2"]);
  // An empty category is still posted, so a category Gmail emptied is cleared.
  assert.deepEqual(cats.find((b) => b.category === "updates").ids, []);
});

test("postInbox: a quick (add-only) read never posts category truth", async () => {
  const calls = [];
  const worker = loadWorkerRecording(calls);
  const read = { ok: true, complete: true, ids: ["a1"], rows: [{ source_message_id: "a1" }],
    categories: { promotions: ["a1"], social: [], updates: [], forums: [] } };
  await worker.postInbox("you@example.com", read, false);
  assert.deepEqual(categoryTruthCalls(calls), []);
});

test("postInbox: an incomplete full read never posts category truth (would be half the inbox)", async () => {
  const calls = [];
  const worker = loadWorkerRecording(calls);
  const read = { ok: true, complete: false, ids: ["a1"], rows: [{ source_message_id: "a1" }],
    categories: { promotions: ["a1"], social: [], updates: [], forums: [] } };
  await worker.postInbox("you@example.com", read, true);
  assert.deepEqual(categoryTruthCalls(calls), []);
});

test("postInbox: an empty full read never posts category truth (a failed scrape must not clear tabs)", async () => {
  const calls = [];
  const worker = loadWorkerRecording(calls);
  const read = { ok: true, complete: true, ids: [], rows: [],
    categories: { promotions: [], social: [], updates: [], forums: [] } };
  await worker.postInbox("you@example.com", read, true);
  assert.deepEqual(categoryTruthCalls(calls), []);
});
