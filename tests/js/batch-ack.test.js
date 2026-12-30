"use strict";

// The worker's answer to a scraped batch (a2819): a Messages tab waits to hear whether Bento stored it, so
// a lost batch is sent again; every other source is answered at once, as before.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "../../extension/chrome");

// Hands one batch from `source` to the real worker, whose request to Bento ends as `ingest` does.
function submit(source, ingest) {
  const noop = () => undefined;
  const listeners = [];
  const chrome = {
    runtime: { onMessage: { addListener: (fn) => listeners.push(fn) }, onInstalled: { addListener: noop } },
    alarms: { create: noop, onAlarm: { addListener: noop } },
    action: { onClicked: { addListener: noop }, setBadgeBackgroundColor: noop, setBadgeText: noop },
    storage: { local: { get: noop } },
    tabs: { query: (_filter, callback) => callback([]) },
  };
  const context = vm.createContext({ chrome, console, setTimeout: noop, clearTimeout: noop, URL,
    fetch: (url) => (url.includes("/api/ingest") ? ingest() : new Promise(noop)) });
  context.importScripts = (name) => vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  context.importScripts("background.js");
  const replies = [];
  const message = { type: "BENTO_BATCH", source, account: source, messages: [{}] };
  const kept = listeners.map((fn) => fn(message, {}, (reply) => replies.push({ ...reply }))).includes(true);
  return { replies, kept };
}

const settle = () => new Promise(setImmediate);

test("a Messages batch is answered only once Bento has, with what it stored", async () => {
  let finish;
  const { replies, kept } = submit("messages", () => new Promise((resolve) => { finish = resolve; }));
  await settle();
  assert.deepEqual([replies, kept], [[], true]);
  finish({ status: 200, json: async () => ({ stored: 1, new: 0 }) });
  await settle();
  assert.deepEqual(replies, [{ ok: true, stored: 1 }]);
});

test("a Messages batch Bento refused, or never received, is reported lost", async () => {
  for (const ingest of [async () => ({ status: 500 }), async () => { throw new Error("down"); }]) {
    const { replies } = submit("messages", ingest);
    await settle();
    assert.deepEqual(replies, [{ ok: false }]);
  }
});

test("any other source is answered at once", () => {
  const { replies, kept } = submit("slack", () => new Promise(() => undefined));
  assert.deepEqual([replies, kept], [[{ ok: true }], false]);
});
