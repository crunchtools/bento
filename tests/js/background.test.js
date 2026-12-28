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
