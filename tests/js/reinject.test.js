"use strict";

// After an extension reload the open Google Messages tab must come back WITHOUT a tab reload, which can
// evict the phone pairing (#46, a2819). Runs the real worker and content scripts against a fake chrome.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "../../extension/chrome");
const read = (name) => fs.readFileSync(path.join(EXT, name), "utf8");
const manifest = JSON.parse(read("manifest.json"));
const MESSAGES = "https://messages.google.com/*";

function startWorker({ flagged, tabs }) {
  const seen = { injected: [], reloaded: [], installed: null };
  const noop = () => undefined;
  const listener = { addListener: noop };
  const chrome = {
    runtime: {
      onMessage: listener,
      onInstalled: { addListener: (fn) => { seen.installed = fn; } },
      getManifest: () => manifest,
      reload: noop,
    },
    alarms: { create: noop, onAlarm: listener },
    action: { onClicked: listener },
    storage: { local: { get: (_key, cb) => cb && cb({ bentoPendingTabReload: flagged }), set: () => Promise.resolve(), remove: noop } },
    scripting: { executeScript: (what, cb) => { seen.injected.push([what.target.tabId, Array.from(what.files)]); cb(); } },
    tabs: {
      query: (filter, cb) => cb([].concat(filter.url).includes(MESSAGES) ? tabs : [{ id: 99, url: "https://mail.google.com/" }]),
      reload: (id) => seen.reloaded.push(id),
      sendMessage: noop,
    },
  };
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, fetch: () => new Promise(noop) });
  context.importScripts = (name) => vm.runInContext(read(name), context, { filename: name });
  vm.runInContext(read("background.js"), context, { filename: "background.js" });
  return seen;
}

const TAB = { id: 7, url: "https://messages.google.com/web/conversations" };
const FILES = ["common.js", "messages-content.js"];

test("a self-reload injects the Messages tab in place, once, and reloads only the mail tabs", () => {
  const seen = startWorker({ flagged: true, tabs: [TAB, { id: 8, url: TAB.url, discarded: true }] });
  seen.installed({ reason: "update" }); // both triggers fire on one reload
  assert.deepEqual(seen.injected, [[7, FILES]]);
  assert.deepEqual(seen.reloaded, [99]);
});

test("a reload from chrome://extensions injects it too; a first install does not", () => {
  const seen = startWorker({ flagged: false, tabs: [TAB] });
  seen.installed({ reason: "install" });
  assert.deepEqual(seen.injected, []);
  seen.installed({ reason: "update" });
  assert.deepEqual(seen.injected, [[7, FILES]]);
});

// A Messages page whose timers run only when told to, with `version` as the extension it belongs to.
function openPage(leftover) {
  const page = { polls: [], timers: [], observers: [], listeners: 0 };
  const noop = () => undefined;
  const none = { addEventListener: noop, hasFocus: () => true, querySelector: () => null, querySelectorAll: () => [], documentElement: {}, body: {} };
  const context = vm.createContext({
    console, URL, document: none,
    location: { hostname: "messages.google.com", host: "messages.google.com", pathname: "/web/conversations",
      reload: () => assert.fail("the Messages tab was reloaded") },
    setTimeout: (fn) => page.timers.push(fn), clearTimeout: noop, setInterval: noop, clearInterval: noop,
    fetch: (url) => { page.polls.push(url.split("v=")[1]); return new Promise((resolve) => { page.answer = resolve; }); },
    MutationObserver: function (fn) {
      this.fire = fn;
      this.observe = () => page.observers.push(this);
      this.disconnect = () => page.observers.splice(page.observers.indexOf(this), 1);
    },
  });
  context.window = context;
  Object.assign(context, leftover);
  page.runTimers = () => page.timers.splice(0).forEach((fn) => fn());
  page.inject = (version, sendMessage) => {
    page.chrome = { runtime: { id: "bento", getManifest: () => ({ version }), sendMessage: sendMessage || noop,
      onMessage: { addListener: () => { page.listeners++; } } } };
    context.chrome = page.chrome;
    FILES.forEach((name) => vm.runInContext(read(name), context, { filename: name }));
  };
  return page;
}

test("injecting twice into a live page starts one copy", () => {
  const page = openPage();
  page.inject("1.0");
  const { listeners } = page;
  page.inject("1.0");
  assert.deepEqual([page.polls, page.observers.length, page.listeners], [["1.0"], 2, listeners]);
});

test("after an extension reload the new copy checks in and the orphan stops", async () => {
  const page = openPage();
  page.inject("1.0");
  const answerOld = page.answer;
  page.chrome.runtime.id = undefined; // the extension went away
  page.inject("2.0");
  assert.deepEqual(page.polls, ["1.0", "2.0"]);
  answerOld({ ok: true, status: 200, json: async () => ({ sync: false }) });
  await new Promise(setImmediate);
  assert.deepEqual(page.polls, ["1.0", "2.0"]); // the orphan never polls again
});

test("a send that throws 'Extension context invalidated' stops the copy and lets a new one start", () => {
  const page = openPage();
  page.inject("1.0", () => { throw new Error("Extension context invalidated."); });
  page.runTimers();
  page.observers.slice().forEach((watch) => watch.fire()); // the page changes once more
  assert.equal(page.observers.length, 0);
  page.inject("2.0");
  assert.deepEqual(page.polls, ["1.0", "2.0"]);
});

test("a copy left by a build that predates the liveness check does not block the new one", () => {
  const page = openPage({ Bento: { start: () => assert.fail("the old copy was used") }, __bentoMessagesStarted: true });
  page.inject("2.0");
  assert.deepEqual(page.polls, ["2.0"]);
});
