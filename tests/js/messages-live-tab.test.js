"use strict";

// Driving only the LIVE tab (extension/chrome/background.js, a2981). Google Messages for web keeps ONE web
// session: open it in a second tab and "Use here" switches the older one OFF, yet that tab still answers a ping
// and still shows a stale list, so Bento used to press its dead controls and report a mark-unread done that
// Google never saw. The content script now reports ``active`` on its ping; findMessagesTab skips a tab that
// answers "elsewhere" and, when every answering tab is switched off, fails clearly ("is open in another tab")
// instead of a false "asleep". Also here: the one-minute LOOK alarm no longer pokes a discarded (dead) tab, and
// a reloadable search tab (Messenger/LinkedIn) asleep is woken and retried rather than dead-ending on "asleep"
// -- never Google Messages, whose reload can evict the phone pairing (#46).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "../../extension/chrome");
const read = (name) => fs.readFileSync(path.join(EXT, name), "utf8");
const MESSAGES = "https://messages.google.com/web/conversations";
const MESSENGER = "https://www.messenger.com/t/123";

// A worker with a fake chrome wired for the tab-routing paths. ``tabsFor(filter)`` answers tabs.query; the test
// swaps it to stage a scenario. ``pings`` maps a tab id to its BENTO_PING reply; ``search`` records every search
// message and answers it. Records tabs.reload, and drives onUpdated when a reload finishes, as Chrome would.
function loadWorker() {
  const noop = () => undefined;
  const listener = { addListener: noop };
  const onMessage = []; // worker runtime.onMessage handlers, so a test can push a message (e.g. BENTO_MESSAGES_UNSENT)
  const reloads = [];
  const onUpdated = [];
  const alarmFns = [];
  const looks = [];   // [tabId] the LOOK alarm poked
  const searches = []; // [tabId] a search message reached
  const pings = {};    // tab id -> BENTO_PING reply (resp)
  const searchReplies = {}; // tab id -> reply to the search message (default {rows: []})
  const state = { tabsFor: () => [], wokeOnReload: null };
  const fireUpdated = (id, info, tab) => onUpdated.forEach((fn) => fn(id, info, tab));
  // A manifest with the real Messages content-script entry, so the re-inject path resolves its files.
  const manifest = { content_scripts: [{ matches: ["https://messages.google.com/*"], js: ["common.js", "messages-content.js"] }] };
  const chrome = {
    runtime: { onMessage: { addListener: (fn) => onMessage.push(fn) }, onInstalled: listener, lastError: undefined,
      reload: noop, getManifest: () => manifest },
    alarms: { get: noop, create: noop, onAlarm: { addListener: (fn) => alarmFns.push(fn) } },
    action: { onClicked: listener },
    storage: { local: { get: noop, set: () => Promise.resolve(), remove: noop },
      session: { get: () => Promise.resolve({}), set: () => Promise.resolve(), remove: () => Promise.resolve() } },
    scripting: { executeScript: (opts, cb) => cb && cb([]) },
    windows: { get: (id, cb) => cb && cb({ focused: false }) },
    tabs: {
      TAB_ID_NONE: -1,
      query: (filter, cb) => { const r = state.tabsFor(filter); if (cb) cb(r); return Promise.resolve(r); },
      get: (id, cb) => { const r = { id: id }; if (cb) cb(r); return Promise.resolve(r); },
      update: (id, props, cb) => { if (cb) cb(); return Promise.resolve(); },
      reload: (id, cb) => {
        reloads.push(id);
        if (cb) cb();
        if (state.wokeOnReload) state.tabsFor = state.wokeOnReload;
        fireUpdated(id, { status: "complete" }, { id: id, url: MESSENGER });
        return Promise.resolve();
      },
      sendMessage: (id, message, cb) => {
        if (message.type === "BENTO_PING") { if (cb) cb(pings[id]); return; }
        if (message.type === "BENTO_LOOK_MESSAGES") { looks.push(id); if (cb) cb(); return; }
        if (message.type === "BENTO_SEARCH") { searches.push(id); if (cb) cb(searchReplies[id] || { rows: [] }); return; }
        if (cb) cb(undefined);
      },
      onUpdated: { addListener: (fn) => onUpdated.push(fn), removeListener: (fn) => {
        const at = onUpdated.indexOf(fn); if (at >= 0) onUpdated.splice(at, 1);
      } },
    },
  };
  const fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ accounts: [], searches: [] }) });
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, fetch });
  context.importScripts = (name) => vm.runInContext(read(name), context, { filename: name });
  vm.runInContext(read("background.js"), context, { filename: "background.js" });
  context.__reloads = reloads;
  context.__looks = looks;
  context.__searches = searches;
  context.__pings = pings;
  context.__searchReplies = searchReplies;
  context.__state = state;
  context.__alarmFns = alarmFns;
  context.__onMessage = onMessage;
  // Deliver a runtime message to the worker as Chrome would, e.g. a content script's BENTO_MESSAGES_UNSENT push.
  context.__send = (message, sender) => onMessage.forEach((fn) => fn(message, sender || {}, noop));
  return context;
}

// --- findMessagesTab: drive only the live tab ---------------------------------------------------

test("findMessagesTab picks the live tab and skips the one Google switched off (a2981)", async () => {
  const w = loadWorker();
  w.__state.tabsFor = () => [{ id: 1, discarded: false }, { id: 2, discarded: false }];
  w.__pings[1] = { ok: true, active: false }; // switched off: answers, but its controls are dead
  w.__pings[2] = { ok: true, active: true };  // the tab Google is actually using
  const found = await w.findMessagesTab({ wake: true });
  assert.equal(found.id, 2);
  assert.equal(found.why, undefined);
  assert.deepEqual(w.__reloads, [], "nothing was reloaded: both tabs were awake");
});

test("findMessagesTab still drives a single live tab, unchanged (a2981)", async () => {
  const w = loadWorker();
  w.__state.tabsFor = () => [{ id: 5, discarded: false }];
  w.__pings[5] = { ok: true, active: true };
  const found = await w.findMessagesTab({ wake: true });
  assert.deepEqual([found.id, found.why], [5, undefined]);
});

test("findMessagesTab: when every answering tab is switched off, it fails clearly, not as 'asleep' (a2981)", async () => {
  const w = loadWorker();
  w.__state.tabsFor = () => [{ id: 1, discarded: false }, { id: 2, discarded: false }];
  w.__pings[1] = { ok: true, active: false };
  w.__pings[2] = { ok: true, active: false };
  const found = await w.findMessagesTab({ wake: true });
  assert.equal(found.id, undefined);
  assert.equal(found.why, "elsewhere");
  // "elsewhere" reads back to Scott as exactly the brief's wording ("Google Messages " + the trouble text).
  assert.match(read("background.js"), /elsewhere:\s*"is open in another tab"/);
});

// --- the LOOK alarm never pokes a discarded tab ------------------------------------------------

test("the one-minute Messages LOOK alarm pokes only the awake tab, never a discarded one (a2981)", () => {
  const w = loadWorker();
  w.__state.tabsFor = () => [{ id: 3, discarded: false }, { id: 4, discarded: true }];
  w.__alarmFns.forEach((fn) => fn({ name: "bento-messages-look" }));
  assert.deepEqual(w.__looks, [3], "the discarded tab was left for the safe five-minute sweep");
  assert.deepEqual(w.__reloads, [], "and it was not reloaded (#46)");
});

// --- a reloadable search tab asleep is woken and retried, but Google Messages never is ----------

test("runSearch wakes a Messenger search tab that is asleep and retries on it (a2981)", async () => {
  const w = loadWorker();
  w.__state.tabsFor = () => [{ id: 9, url: MESSENGER, discarded: true }]; // the only tab is asleep
  w.__state.wokeOnReload = () => [{ id: 9, url: MESSENGER, discarded: false }];
  await w.runSearch("messenger", "a phrase");
  assert.deepEqual(w.__reloads, [9], "the asleep tab was reloaded in place");
  assert.deepEqual(w.__searches, [9], "and the search then ran on the woken tab");
});

test("runSearch never reloads an asleep Google Messages tab: it can evict the phone pairing (#46, a2981)", async () => {
  const w = loadWorker();
  w.__state.tabsFor = () => [{ id: 7, url: MESSAGES, discarded: true }];
  w.__state.wokeOnReload = () => [{ id: 7, url: MESSAGES, discarded: false }];
  await w.runSearch("messages", "a phrase");
  assert.deepEqual(w.__reloads, [], "Google Messages was not reloaded");
  assert.deepEqual(w.__searches, [], "and no search was driven on a dead tab");
});

// --- the unsent-text guard: a sleeping tab's draft is never reloaded away ------------------------
//
// Reviving a discarded Messages tab reloads it, which throws away any unsent text Scott left typed there. A
// discarded tab's page is gone and can no longer be asked, so the content script reports whether it holds a draft
// while it still can -- at check-in (its ping) and, since a discard gives no warning, on becoming hidden and on
// pagehide -- and the worker keeps that last-known flag per tab. findMessagesTab reloads a sleeping tab only when
// its flag is not "held a draft"; when every sleeping tab did, it reports "asleep" (click it) rather than reload
// his words away (a2981).

test("findMessagesTab reloads a sleeping Messages tab only when it held no unsent text (a2981)", async () => {
  const drafted = loadWorker();
  drafted.__state.tabsFor = () => [{ id: 1, discarded: true }];
  drafted.__send({ type: "BENTO_MESSAGES_UNSENT", unsent: true }, { tab: { id: 1 } });
  const kept = await drafted.findMessagesTab({ wake: true });
  assert.equal(kept.id, undefined);
  assert.equal(kept.why, "asleep", "a sleeping tab with a draft reads back as 'asleep' -- click it");
  assert.deepEqual(drafted.__reloads, [], "and it is never reloaded out from under him");

  const empty = loadWorker();
  empty.__state.tabsFor = () => [{ id: 1, discarded: true }];
  empty.__send({ type: "BENTO_MESSAGES_UNSENT", unsent: false }, { tab: { id: 1 } });
  empty.__state.wokeOnReload = () => [{ id: 1, discarded: false }];
  empty.__pings[1] = { ok: true, active: true };
  const revived = await empty.findMessagesTab({ wake: true });
  assert.equal(revived.id, 1, "a sleeping tab with no draft is revived and driven");
  assert.deepEqual(empty.__reloads, [1], "reloading it once is safe: there is nothing of his to lose");
});

test("an asleep-but-not-discarded Messages tab is woken by the ping, never reloaded (a2981)", async () => {
  const w = loadWorker();
  w.__state.tabsFor = () => [{ id: 1, discarded: false, status: "unloaded" }];
  w.__pings[1] = { ok: true, active: true }; // the ping message wakes it and it answers
  const found = await w.findMessagesTab({ wake: true });
  assert.equal(found.id, 1);
  assert.deepEqual(w.__reloads, [], "an unloaded tab that is not discarded still has its page, so it is asked, not reloaded");
});

test("a Messages tab's unsent flag from its check-in ping spares it from a reload once it sleeps (a2981)", async () => {
  const w = loadWorker();
  // While awake, it checks in via its ping carrying a draft; the worker remembers that.
  w.__state.tabsFor = () => [{ id: 1, discarded: false }];
  w.__pings[1] = { ok: true, active: true, unsent: true };
  const live = await w.findMessagesTab({ wake: true });
  assert.equal(live.id, 1, "while awake it is the live tab");
  // Chrome then discards it: its page is gone, but the flag it checked in with stands.
  w.__state.tabsFor = () => [{ id: 1, discarded: true }];
  const asleep = await w.findMessagesTab({ wake: true });
  assert.equal(asleep.why, "asleep");
  assert.deepEqual(w.__reloads, [], "the draft it last checked in with keeps it from being reloaded after it sleeps");
});
