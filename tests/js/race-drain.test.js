"use strict";

// The worker when things overlap (a2832): requests that arrive while the queue is being worked through, a Gmail
// tab that is slow or goes away halfway, and what may be said about a message whose Send may have been pressed.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "../../extension/chrome");
const ME = "a@example.com";
const plain = (value) => JSON.parse(JSON.stringify(value)); // out of the worker's own realm
const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise(setImmediate); };

// A worker with one Gmail tab. ``queues`` is what the server hands out, one entry per ask: {actions, sends, bodies}.
// ``asked`` holds what the tab was asked to do, each with its ``reply``; a call to ``lose`` is a page that went away.
// Timers run only when ``runTimers`` is called.
function loadWorker(queues) {
  const noop = () => undefined;
  const heard = [];
  const listener = { addListener: noop };
  const w = { asked: [], reports: [], timers: new Map(), fetched: [] };
  const answer = (cb, value) => {
    chrome.runtime.lastError = value === undefined ? { message: "The message port closed" } : undefined;
    cb(value);
    chrome.runtime.lastError = undefined;
  };
  const chrome = {
    runtime: { onMessage: { addListener: (fn) => heard.push(fn) }, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { get: noop, create: noop, onAlarm: listener },
    action: { onClicked: listener, setBadgeText: noop, setBadgeBackgroundColor: noop },
    storage: { local: { get: noop, set: async () => undefined }, session: { get: async () => ({}), set: async () => undefined } },
    tabs: {
      query: (filter, cb) => cb(String(filter.url).startsWith("https://mail.google.com") ? [{ id: 7 }] : []),
      sendMessage: (_tab, message, cb) => {
        if (message.type === "BENTO_WHOAMI") cb({ account: ME, session: true });
        else w.asked.push({ ...message, reply: (value) => answer(cb, value), lose: () => answer(cb, undefined) });
      },
      reload: noop,
    },
  };
  const fetch = async (url, options) => {
    const { pathname } = new URL(url);
    w.fetched.push(pathname);
    if (/\/api\/(actions|sends)\/report$/.test(pathname)) w.reports.push(...JSON.parse(options.body).results);
    const [, kind, what] = /^\/api\/(\w+)\/(pending[-\w]*)$/.exec(pathname) || [];
    const body = what === "pending-accounts" ? { accounts: queues[kind] ? [ME] : [] }
      : what ? { [kind]: queues[kind].shift() || [] } : {};
    return { ok: true, status: 200, json: async () => body };
  };
  let timerId = 0;
  const context = vm.createContext({ chrome, console, URL, TextEncoder, fetch,
    setTimeout: (fn, ms) => { timerId += 1; w.timers.set(timerId, { fn, ms }); return timerId; },
    clearTimeout: (id) => w.timers.delete(id) });
  context.importScripts = (name) => vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  context.importScripts("background.js");
  w.worker = context;
  w.runTimers = () => { const due = [...w.timers.values()]; w.timers.clear(); due.forEach(({ fn }) => fn()); };
  w.tell = (message) => { let reply; heard.forEach((fn) => fn(message, { tab: { id: 7 } }, (r) => { reply = r; })); return reply; };
  w.count = (pathname) => w.fetched.filter((p) => p === pathname).length;
  return w;
}

const act = (id) => ({ id, action: "archive", thread_id: "gmail:t" + id, gmail_thread_ids: ["t" + id] });
const did = (id) => ({ action: act(id), result: { id, ok: true, error: "" } });
const send = (id) => ({ id, source: "gmail", account: ME });

test("an action queued while others are being applied is applied as soon as they are done", async () => {
  const w = loadWorker({ actions: [[act(1)], [act(2)]] });
  const first = w.worker.drainActions();
  await settle();
  assert.deepEqual(w.asked.map((a) => a.actions[0].id), [1]);
  await w.worker.drainActions(); // the Refresh for the second action
  w.asked[0].reply({ results: [{ id: 1, ok: true }] });
  await settle();
  assert.deepEqual(w.asked.map((a) => a.actions[0].id), [1, 2]);
  w.asked[1].reply({ results: [{ id: 2, ok: true }] });
  await first;
  assert.deepEqual(w.reports.map((r) => [r.id, r.ok]), [[1, true], [2, true]]);
  assert.equal(w.count("/api/actions/pending"), 2); // and not a third time: nothing asked again
});

test("every open tab relaying the same Refresh starts one round, not one each", async () => {
  const w = loadWorker({ actions: [[act(1)], [act(2)]], sends: [[send(1)], [send(2)]] });
  for (let i = 0; i < 3; i += 1) { w.worker.drainActions(); w.worker.drainSends(); }
  await settle();
  assert.deepEqual(w.asked.map((a) => a.type).sort(), ["BENTO_APPLY_ACTIONS", "BENTO_SEND_GMAIL"]);
});

test("a message queued while another is being sent goes out right after it", async () => {
  const w = loadWorker({ sends: [[send(1)], [send(2)]] });
  w.worker.drainSends();
  await settle();
  await w.worker.drainSends();
  w.asked[0].reply({ ok: false, error: "Not sent" });
  await settle();
  assert.deepEqual(w.asked.map((a) => a.draft.id), [1, 2]);
});

test("message bodies are read one batch at a time, and no faster for being asked twice", async () => {
  const w = loadWorker({ bodies: [[{ message_id: "m1" }], [{ message_id: "m2" }]] });
  const passes = [w.worker.drainBodies(), w.worker.drainBodies()];
  await settle();
  assert.deepEqual(w.asked.map((a) => a.type), ["BENTO_BACKFILL_BODIES"]);
  w.asked[0].reply({ bodies: [], attempted: 1, misses: [] });
  await Promise.all(passes);
  assert.equal(w.asked.length, 1);
});

test("a round that goes wrong doesn't stop the next one", async () => {
  const w = loadWorker({ actions: [[act(1)]] });
  const { openGmailTabs } = w.worker;
  w.worker.openGmailTabs = async () => { throw new Error("no tabs"); };
  await w.worker.drainActions();
  w.worker.openGmailTabs = openGmailTabs;
  w.worker.drainActions();
  await settle();
  assert.equal(w.asked.length, 1);
});

test("Gmail reports each conversation as it lands; what a lost page hadn't got to is held, never failed", async () => {
  const w = loadWorker({ actions: [[act(1), act(2), act(3)]] });
  const round = w.worker.drainActions();
  await settle();
  const [{ batch, lose }] = w.asked;
  w.tell({ type: "BENTO_ACTIONS_DONE", batch, done: [did(1)] });
  await settle();
  assert.deepEqual(plain(w.reports), [{ id: 1, ok: true, error: "" }]); // with the other two still going
  w.tell({ type: "BENTO_ACTIONS_DONE", batch, done: [{ action: act(2), result: { id: 2, ok: false, error: "Gmail answered 400" } }] });
  lose();
  await round;
  assert.deepEqual(plain(w.reports.slice(1)), [{ id: 2, ok: false, error: "Gmail answered 400" },
    { id: 3, ok: false, retry: true, error: "waiting: the Gmail tab didn't answer" }]);
});

test("a Gmail tab that answers nothing, or can't be asked, has its actions held", async () => {
  const slow = loadWorker({ actions: [[act(1)]] });
  const round = slow.worker.drainActions();
  await settle();
  slow.runTimers();
  await round;
  const broken = loadWorker({ actions: [[act(1)]] });
  const { sendMessage } = broken.worker.chrome.tabs;
  broken.worker.chrome.tabs.sendMessage = (tab, message, cb) => {
    if (message.type === "BENTO_APPLY_ACTIONS") throw new Error("no such tab");
    sendMessage(tab, message, cb);
  };
  await broken.worker.drainActions();
  for (const { reports } of [slow, broken]) assert.deepEqual(reports.map((r) => [r.id, r.ok, r.retry]), [[1, false, true]]);
});

test("the label ids Gmail showed before and after a change reach the server whichever way the result comes", async () => {
  const labels = { before: { b1: ["^i"] }, after: { b1: [] } };
  const w = loadWorker({ actions: [[act(1), act(2)]] });
  const round = w.worker.drainActions();
  await settle();
  const [{ batch, reply }] = w.asked;
  w.tell({ type: "BENTO_ACTIONS_DONE", batch, done: [{ action: act(1), result: { id: 1, ok: true, gmail_labels: labels } }] });
  reply({ results: [{ id: 1, ok: true, gmail_labels: labels }, { id: 2, ok: false, retry: true, gmail_labels: labels }] });
  await round;
  assert.deepEqual(plain(w.reports).map((r) => [r.id, r.gmail_labels]), [[1, labels], [2, labels]]);
});

test("an action the Gmail tab's last answer leaves out is held, not forgotten", async () => {
  const w = loadWorker({ actions: [[act(1), act(2)]] });
  const round = w.worker.drainActions();
  await settle();
  w.asked[0].reply({ results: [{ id: 1, ok: true }] });
  await round;
  assert.deepEqual(w.reports.map((r) => [r.id, r.ok, !!r.retry]), [[1, true, false], [2, false, true]]);
});

test("every Gmail report names the try it was handed out for, late or not (a2828)", async () => {
  const w = loadWorker({ actions: [[{ ...act(1), turn: 3 }, { ...act(2), turn: 5 }, act(3)]] });
  const round = w.worker.drainActions();
  await settle();
  const [{ batch, lose }] = w.asked;
  w.tell({ type: "BENTO_ACTIONS_DONE", batch, done: [{ action: { ...act(1), turn: 3 }, result: { id: 1, ok: true } }] });
  lose();
  await round;
  // Heard after the worker gave up on the batch, so only the page still knows which try it was.
  w.tell({ type: "BENTO_ACTIONS_DONE", batch, done: [{ action: { ...act(2), turn: 5 }, result: { id: 2, ok: true } }] });
  await settle();
  assert.deepEqual(plain(w.reports).map((r) => [r.id, r.ok, r.turn]),
    [[1, true, 3], [2, false, 5], [3, false, undefined], [2, true, 5]]);
});

test("a Gmail batch is given up on only after a silence, not for being long", async () => {
  const w = loadWorker({ actions: [[act(1), act(2), act(3)]] });
  w.worker.drainActions();
  await settle();
  const waits = () => [...w.timers.values()].map((t) => t.ms).filter((ms) => ms > 30000);
  assert.deepEqual(waits(), [45000]);
  w.tell({ type: "BENTO_ACTIONS_DONE", batch: w.asked[0].batch, done: [did(1)] });
  assert.deepEqual(waits(), [40000]); // started over, for the two that are left
});

test("after the worker gave up, only word that a change worked still counts, and it comes after the hold", async () => {
  const w = loadWorker({ actions: [[act(1), act(2)]] });
  const round = w.worker.drainActions();
  await settle();
  const [{ batch }] = w.asked;
  w.runTimers();
  w.tell({ type: "BENTO_ACTIONS_DONE", batch, done: [did(1), { action: act(2), result: { id: 2, ok: false, error: "late" } }] });
  await round;
  await settle();
  assert.deepEqual(w.reports.filter((r) => r.id === 1).map((r) => r.ok), [false, true]);
  assert.deepEqual(w.reports.filter((r) => r.id === 2).map((r) => !!r.retry), [true]);
  // The same for a batch from before the worker was restarted.
  const restarted = loadWorker({});
  restarted.tell({ type: "BENTO_ACTIONS_DONE", batch, done: [did(1), { action: act(2), result: { id: 2, ok: false, error: "late" } }] });
  await settle();
  assert.deepEqual(plain(restarted.reports), [{ id: 1, ok: true, error: "" }]);
});

test("a Gmail page lost before Send leaves the message waiting; lost after, Scott is told to look first", async () => {
  for (const gone of ["lose", "timeout"]) {
    for (const pressing of [false, true]) {
      const w = loadWorker({ sends: [[send(5)]] });
      const round = w.worker.drainSends();
      await settle();
      const [{ attempt, lose }] = w.asked;
      if (pressing) assert.deepEqual(plain(w.tell({ type: "BENTO_GMAIL_PRESSING", attempt })), { ok: true });
      if (gone === "lose") lose(); else w.runTimers();
      await round;
      const [{ ok, retry, maybe_sent, error }] = plain(w.reports);
      assert.deepEqual([ok, retry, maybe_sent], pressing ? [false, false, true] : [false, true, undefined]);
      assert.match(error, pressing ? /check Sent before retrying$/ : /^waiting for the Gmail tab/);
      // It is in the queue again, or up to Scott: the page that was given up on must not press now.
      assert.deepEqual(plain(w.tell({ type: "BENTO_GMAIL_PRESSING", attempt })), { ok: false });
    }
  }
});

test("a worker restarted while a Gmail page prepares a message tells that page not to press Send", async () => {
  const before = loadWorker({ sends: [[send(5)]] });
  before.worker.drainSends();
  await settle();
  const after = loadWorker({ sends: [[send(5)]] });
  after.worker.drainSends(); // the message is handed out again, as a try of its own
  await settle();
  assert.deepEqual(plain(after.tell({ type: "BENTO_GMAIL_PRESSING", attempt: before.asked[0].attempt })), { ok: false });
  assert.deepEqual(plain(after.tell({ type: "BENTO_GMAIL_PRESSING", attempt: after.asked[0].attempt })), { ok: true });
});

test("'may have been sent' reaches the server whichever way a message goes, and is left out otherwise", async () => {
  const unsure = { ok: false, error: "check it before trying again", maybe_sent: true };
  const report = async (draft, account, answer) => {
    const w = loadWorker({ sends: [[{ id: 9, ...draft }]] });
    const { bentoFetch } = w.worker;
    w.worker.bentoFetch = async (url, options) => (url === "/api/sends/pending-accounts"
      ? { ok: true, json: async () => ({ accounts: [account] }) } : bentoFetch(url, options));
    w.worker.probeMessengerTabs = async () => [{ tabId: 7, openCid: "42", rowCids: new Set(), hasGrid: true }];
    w.worker.rankSlackTabs = async () => [{ tab: { id: 7, url: "https://app.slack.com/client/T0TEAM01/C1" }, look: { sized: true } }];
    w.worker.findMessagesTab = async () => ({ id: 7 });
    const { sendMessage } = w.worker.chrome.tabs;
    w.worker.chrome.tabs.sendMessage = (tab, message, cb) => (/^BENTO_(SEND|PREPARE)_/.test(message.type) ? cb(answer) : sendMessage(tab, message, cb));
    w.worker.drainSends();
    await settle();
    return plain(w.reports[0]).maybe_sent;
  };
  for (const [draft, account] of [[{ source: "gmail" }, ME], [{ source: "messenger", thread_id: "messenger:42" }, "messenger"],
    [{ source: "slack", slack_conv_id: "C1", slack_channel: "C1" }, "T0TEAM01"], [{ source: "messages" }, "messages"]]) {
    assert.equal(await report(draft, account, unsure), true, draft.source);
    assert.equal(await report(draft, account, { ok: false, error: "not sent" }), undefined, draft.source);
  }
  // A text's outcome comes later, when Scott has pressed Send or not.
  const w = loadWorker({});
  w.tell({ type: "BENTO_TEXT_OUTCOME", id: 9, ...unsure });
  w.tell({ type: "BENTO_TEXT_OUTCOME", id: 9, ok: true, error: "" });
  await settle();
  assert.deepEqual(plain(w.reports).map((r) => r.maybe_sent), [true, undefined]);
});
