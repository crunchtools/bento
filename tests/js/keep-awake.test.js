"use strict";

// Keeping Bento's driver tabs awake (extension/chrome/background.js, a2976). The worker is loaded into a node
// vm with a fake chrome that records tabs.update / tabs.reload and can drive tabs.onUpdated, so the real code
// paths run: keepDriverTabAwake sets autoDiscardable:false on a driver tab the moment it is seen, and
// findMessagesTab reloads a discarded Google Messages tab and retries ONCE before reporting it asleep (the
// failure that locked up Scott's Messages). These fail on a6c7d68, which had neither.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "../../extension/chrome");

const GMAIL = "https://mail.google.com/mail/u/0/#inbox";
const MESSAGES = "https://messages.google.com/web/conversations";

// A worker with a fake chrome wired for the tab-keeping paths. ``tabsFor(filter)`` answers tabs.query; the test
// swaps it after load to stage a scenario (startup queries get nothing). Records every tabs.update and tabs.reload,
// and drives onUpdated when a reload finishes, the same contract Chrome gives.
function loadWorker() {
  return loadWorkerWith(() => []);
}

// Like loadWorker, but ``initialTabsFor`` answers tabs.query from the very first call -- so the startup sweep,
// which runs while background.js loads, sees tabs already open.
function loadWorkerWith(initialTabsFor) {
  const noop = () => undefined;
  const listener = { addListener: noop };
  const updates = [];
  const reloads = [];
  const onUpdated = [];
  const pings = {}; // tab id -> BENTO_PING reply (resp), default none
  const state = { tabsFor: initialTabsFor, wokeOnReload: null };
  const fireUpdated = (id, info, tab) => onUpdated.forEach((fn) => fn(id, info, tab));
  const chrome = {
    runtime: { onMessage: listener, onInstalled: listener, lastError: undefined,
      reload: noop, getManifest: () => ({ content_scripts: [] }) },
    alarms: { get: noop, create: noop, onAlarm: listener },
    action: { onClicked: listener },
    storage: { local: { get: noop, set: () => Promise.resolve(), remove: noop },
      session: { get: () => Promise.resolve({}), set: () => Promise.resolve(), remove: () => Promise.resolve() } },
    scripting: { executeScript: (opts, cb) => cb && cb([]) },
    windows: { get: (id, cb) => cb && cb({ focused: false }) },
    // Chrome's tabs.* answers a callback when one is given and returns a promise otherwise; background.js uses
    // both forms, so the fake supports both.
    tabs: {
      TAB_ID_NONE: -1,
      query: (filter, cb) => { const r = state.tabsFor(filter); if (cb) cb(r); return Promise.resolve(r); },
      get: (id, cb) => { const r = { id: id }; if (cb) cb(r); return Promise.resolve(r); },
      update: (id, props, cb) => { updates.push({ id: id, props: props }); if (cb) cb(); return Promise.resolve(); },
      reload: (id, cb) => {
        reloads.push(id);
        if (cb) cb();
        // A real reload brings the discarded page back; the test says what the tab looks like afterwards and we
        // let the tab-keeper know the page is ready, exactly as Chrome would.
        if (state.wokeOnReload) state.tabsFor = state.wokeOnReload;
        fireUpdated(id, { status: "complete" }, { id: id, url: MESSAGES });
        return Promise.resolve();
      },
      sendMessage: (id, message, cb) => { if (cb) cb(message.type === "BENTO_PING" ? pings[id] : undefined); },
      onUpdated: { addListener: (fn) => onUpdated.push(fn), removeListener: (fn) => {
        const at = onUpdated.indexOf(fn); if (at >= 0) onUpdated.splice(at, 1);
      } },
    },
  };
  const fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, fetch });
  context.importScripts = (name) => {
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  };
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  context.__updates = updates;
  context.__reloads = reloads;
  context.__state = state;
  context.__pings = pings;
  return context;
}

test("keepDriverTabAwake tells Chrome not to discard a driver tab the moment it is seen", () => {
  const w = loadWorker();
  w.__updates.length = 0;
  w.keepDriverTabAwake({ id: 5, url: GMAIL });
  assert.equal(w.__updates.length, 1);
  assert.equal(w.__updates[0].id, 5);
  assert.equal(w.__updates[0].props.autoDiscardable, false);
});

test("keepDriverTabAwake leaves a non-driver tab, an already-kept one, and a nameless tab alone", () => {
  const w = loadWorker();
  w.__updates.length = 0;
  w.keepDriverTabAwake({ id: 1, url: "https://example.com/" }); // not a driver
  w.keepDriverTabAwake({ id: 2, url: GMAIL, autoDiscardable: false }); // already kept
  w.keepDriverTabAwake({ id: -1, url: GMAIL }); // TAB_ID_NONE
  w.keepDriverTabAwake({ url: GMAIL }); // no id
  assert.equal(w.__updates.length, 0);
});

test("every worker start keeps every driver tab already open awake (Chrome forgets autoDiscardable on restart)", () => {
  // The startup sweep queries all five matches at once (an array url); the single-url query that runs at start --
  // the Messages liveness check -- gets nothing, so only the sweep is observed here. One tab per platform.
  const open = [
    { id: 1, url: "https://mail.google.com/mail/u/0/#inbox" },
    { id: 2, url: "https://app.slack.com/client/T1/C1" },
    { id: 3, url: "https://www.messenger.com/t/123" },
    { id: 4, url: "https://www.linkedin.com/messaging/thread/abc" },
    { id: 5, url: "https://messages.google.com/web/conversations/7" },
  ];
  const w = loadWorkerWith((filter) => (Array.isArray(filter.url) ? open : []));
  assert.deepEqual(w.__updates.map((u) => u.id).sort(), [1, 2, 3, 4, 5]);
  assert.ok(w.__updates.every((u) => u.props.autoDiscardable === false));
});

test("findMessagesTab reloads a discarded Messages tab and retries once, answering on the woken tab", async () => {
  const w = loadWorker();
  // The only tab is discarded; after a reload it comes back awake and answers the ping.
  w.__state.tabsFor = () => [{ id: 7, discarded: true }];
  w.__state.wokeOnReload = () => [{ id: 7, discarded: false }];
  w.__pings[7] = { ok: true };
  const found = await w.findMessagesTab({ wake: true });
  assert.equal(found.id, 7);
  assert.equal(found.why, undefined);
  assert.deepEqual(w.__reloads, [7], "the discarded tab was reloaded exactly once");
  assert.ok(w.__updates.some((u) => u.id === 7 && u.props.autoDiscardable === false), "and kept awake");
});

test("findMessagesTab reloads only once: a tab that stays discarded is reported asleep, not reloaded forever", async () => {
  const w = loadWorker();
  w.__state.tabsFor = () => [{ id: 8, discarded: true }]; // never wakes
  const found = await w.findMessagesTab({ wake: true });
  assert.equal(found.why, "asleep");
  assert.deepEqual(w.__reloads, [8], "reloaded once, then gave up rather than looping");
});

test("findMessagesTab with no Messages tab at all reports closed and reloads nothing", async () => {
  const w = loadWorker();
  w.__state.tabsFor = () => [];
  const found = await w.findMessagesTab({ wake: true });
  assert.equal(found.why, "closed");
  assert.equal(w.__reloads.length, 0);
});
