"use strict";

// The worker's answer to a scraped batch: every tab waits to hear whether Bento stored it, so a lost batch is sent
// again (a2819, a2832).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "../../extension/chrome");

// Hands one message to the real worker, whose request to `path` ends as `answer` does.
function ask(message, path_, answer) {
  const noop = () => undefined;
  const listeners = [];
  const delays = [];
  const chrome = {
    runtime: { onMessage: { addListener: (fn) => listeners.push(fn) }, onInstalled: { addListener: noop } },
    alarms: { get: noop, create: noop, onAlarm: { addListener: noop } },
    action: { onClicked: { addListener: noop }, setBadgeBackgroundColor: noop, setBadgeText: noop },
    storage: { local: { get: noop } },
    tabs: { query: (_filter, callback) => callback([]) },
  };
  const context = vm.createContext({ chrome, console, setTimeout: (fn, ms) => delays.push({ fn, ms }), clearTimeout: noop, URL,
    fetch: (url) => (url.includes(path_) ? answer() : new Promise(noop)) });
  context.importScripts = (name) => vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  context.importScripts("background.js");
  const replies = [];
  const kept = listeners.map((fn) => fn(message, {}, (reply) => replies.push(reply))).includes(true);
  return { replies, kept, delays };
}

const submit = (source, ingest) => ask({ type: "BENTO_BATCH", source, account: source, messages: [{}] }, "/api/ingest", ingest);
const plain = (value) => JSON.parse(JSON.stringify(value)); // out of the worker's own realm

const settle = () => new Promise(setImmediate);

const SOURCES = ["gmail", "slack", "messages", "messenger", "linkedin"];

test("a batch is answered only once Bento has, with what it stored, whatever the source", async () => {
  for (const source of SOURCES) {
    let finish;
    const { replies, kept } = submit(source, () => new Promise((resolve) => { finish = resolve; }));
    await settle();
    assert.deepEqual([replies, kept], [[], true], source);
    finish({ status: 200, json: async () => ({ stored: 1, new: 0 }) });
    await settle();
    assert.deepEqual(plain(replies), [{ ok: true, stored: 1 }], source);
  }
});

test("the lines Bento set aside are named to the tab, so that it sends them again (a2985)", async () => {
  for (const source of ["messages", "messenger", "linkedin"]) {
    const { replies } = submit(source, async () => ({ status: 200, json: async () => ({ stored: 1, new: 0, again: ["Lc_1"] }) }));
    await settle();
    assert.deepEqual(plain(replies), [{ ok: true, stored: 1, again: ["Lc_1"] }], source);
  }
});

test("a batch Bento refused, or never received, is reported lost, whatever the source", async () => {
  for (const source of SOURCES) {
    for (const ingest of [async () => ({ status: 500 }), async () => { throw new Error("down"); }]) {
      const { replies } = submit(source, ingest);
      await settle();
      assert.deepEqual(plain(replies), [{ ok: false }], source);
    }
  }
});

test("the account switch the history walk obeys: only an approved, enabled account is On", async () => {
  const state = async (answer) => {
    const { replies } = ask({ type: "BENTO_ACCOUNT_STATE", account: "messages" }, "/api/accounts", answer);
    await settle();
    return replies[0];
  };
  // The server's own shape: no status on a row, and an account awaiting approval listed apart.
  const messages = { address: "messages", enabled: true };
  const listed = (over) => async () => ({ status: 200, json: async () => ({ accounts: [{ ...messages, ...over }], pending: [] }) });
  const pending = async () => ({ status: 200, json: async () => ({ accounts: [], pending: [messages] }) });
  assert.equal(await state(listed({})), "On");
  assert.equal(await state(listed({ enabled: false })), "Off");
  assert.equal(await state(pending), "Off");
  assert.equal(await state(listed({ address: "other" })), "Off");
  assert.equal(await state(async () => { throw new Error("down"); }), "BentoDown");
});

test("an account's lookback: what applies to it, or null when Bento can't say", async () => {
  const lookback = async (answer) => {
    const { replies, kept } = ask({ type: "BENTO_LOOKBACK", account: "T0TEAM01" }, "/api/accounts", answer);
    await settle();
    assert.equal(kept, true);
    return replies[0];
  };
  const listed = (over) => async () => ({ status: 200, json: async () => ({ accounts: [
    { address: "T0TEAM01", lookback_days: null, lookback_days_effective: 90, ...over }] }) });
  assert.equal(await lookback(listed({})), 90);
  assert.equal(await lookback(listed({ lookback_days_effective: 0 })), 0); // all of it, not "unknown"
  assert.equal(await lookback(listed({ address: "other" })), null);
  assert.equal(await lookback(async () => { throw new Error("down"); }), null);
});

test("the worker answers a hidden tab's delay", async () => {
  const { replies, kept, delays } = ask({ type: "BENTO_BG_TICK", ms: 123 }, "/none", async () => undefined);
  assert.deepEqual([replies, kept], [[], true]);
  delays.find((delay) => delay.ms === 123).fn();
  assert.equal(replies.length, 1);
});
