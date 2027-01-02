"use strict";

// Worker-level test of tabsByAccount (extension/chrome/background.js): the worker is loaded into a
// node vm with a fake chrome, so the real WHOAMI round trip feeds the real tab matching. Guards the
// case that stranded every action on one account (two tabs open, the stale one answering first) and
// the S5 URL-keyed routing: two accounts on two /mail/u/N URLs each drive their own tab.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "../../extension/chrome");
const { BENTO_DRIVERS } = require("../../extension/chrome/drivers.js");

// A worker's timers, cleared once its test is over: some run for a minute, and node waits for every one.
const pending = new Set();
const workerTimeout = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  pending.add(timer);
  return timer;
};
test.afterEach(() => {
  pending.forEach(clearTimeout);
  pending.clear();
});

// A clock for a worker whose waits race each other: whatever is due first ends first, however busy the computer is.
function inOrder() {
  const due = [];
  let now = 0;
  let last = 0;
  const turn = () => {
    due.sort((a, b) => a.at - b.at || a.id - b.id);
    const next = due.shift();
    if (!next) return;
    now = next.at;
    next.fn();
  };
  return {
    setTimeout: (fn, ms) => {
      due.push({ id: ++last, at: now + (ms || 0), fn });
      setImmediate(turn);
      return last;
    },
    clearTimeout: (id) => {
      const at = due.findIndex((timer) => timer.id === id);
      if (at >= 0) due.splice(at, 1);
    },
  };
}

// A chrome whose tabs.query returns `tabs` and whose tabs.sendMessage answers WHOAMI from `replies`
// (by tab id), in the order the tabs are listed. Every other chrome.* call is a no-op.
function loadWorker(tabs, replies) {
  // The chrome.* calls this test does not observe: listeners, alarms, storage, reloads.
  const noop = () => undefined;
  const listener = { addListener: noop };
  const onMessageHandlers = []; // captured so a test can dispatch a runtime message (e.g. BENTO_ACCOUNT_STATE)
  const chrome = {
    runtime: { onMessage: { addListener: (fn) => onMessageHandlers.push(fn) }, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { get: noop, create: noop, onAlarm: listener },
    action: { onClicked: listener },
    storage: { local: { get: noop, set: () => Promise.resolve() } },
    tabs: {
      query: (filter, callback) => {
        // The worker's startup queries (Gmail and Slack together, then Google Messages) get nothing.
        callback(Array.isArray(filter.url) || filter.url.includes("messages.google") ? [] : tabs);
      },
      sendMessage: (tabId, message, callback) => {
        if (message.type === "BENTO_WHOAMI") callback(replies[tabId]);
      },
      reload: noop,
    },
  };
  const context = vm.createContext({ chrome, console, setTimeout: workerTimeout, clearTimeout, URL, fetch: noop });
  context.importScripts = (name) => {
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  };
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, {
    filename: "background.js",
  });
  context.__onMessage = onMessageHandlers;
  return context;
}

// Dispatch a runtime message to the worker's own onMessage listeners and resolve with the first sendResponse,
// awaiting the async handlers (those that return true) -- the same contract chrome.runtime.sendMessage gives a
// content script.
function sendToWorker(worker, message) {
  return new Promise((resolve) => {
    let settled = false;
    const sendResponse = (reply) => { if (!settled) { settled = true; resolve(reply); } };
    const async = worker.__onMessage.some((fn) => fn(message, {}, sendResponse) === true);
    if (!async && !settled) resolve(undefined);
  });
}

// Fill the worker's /api/accounts cache for a test (the URL-keyed matching reads it), then leave bentoFetch
// answering nothing else. Gmail's /mail/u/N mailboxes under one documentation host.
const U0 = "https://mail.example.test/mail/u/0/";
const U1 = "https://mail.example.test/mail/u/1/";
async function setAccounts(worker, accounts) {
  worker.bentoFetch = async (path) => path.startsWith("/api/accounts")
    ? { ok: true, json: async () => ({ accounts: accounts }) }
    : { ok: true, json: async () => ({}) };
  await worker.refreshAccountsCache();
}

test("tabsByAccount: a live tab wins over a stale one on the same account that answered first", async () => {
  const worker = loadWorker([{ id: 1 }, { id: 2 }], {
    1: { account: "a@example.com", session: false },
    2: { account: "a@example.com", session: true },
  });
  const byAccount = await worker.tabsByAccount(BENTO_DRIVERS.gmail);
  assert.equal(byAccount.get("a@example.com"), 2);
});

test("tabsByAccount: a stale tab is still used when it is the account's only tab", async () => {
  const worker = loadWorker([{ id: 1 }, { id: 2 }], {
    1: { account: "a@example.com", session: false },
    2: { account: "b@example.com", session: true },
  });
  const byAccount = await worker.tabsByAccount(BENTO_DRIVERS.gmail);
  assert.equal(byAccount.get("a@example.com"), 1);
  assert.equal(byAccount.get("b@example.com"), 2);
});

test("tabsByAccount: a discarded tab or one that never answers is left out", async () => {
  const worker = loadWorker([{ id: 1, discarded: true }, { id: 2 }], {
    1: { account: "a@example.com", session: true },
    2: undefined,
  });
  const byAccount = await worker.tabsByAccount(BENTO_DRIVERS.gmail);
  assert.equal(byAccount.size, 0);
});

test("tabsByAccount: two Gmail tabs on different account URLs each resolve to their own account (a2848 S5)", async () => {
  const worker = loadWorker([{ id: 10, url: U0 + "#inbox" }, { id: 11, url: U1 + "#inbox" }], {
    10: { account: "a@example.com", url_key: U0, session: true },
    11: { account: "b@example.com", url_key: U1, session: true },
  });
  await setAccounts(worker, [
    { address: "a@example.com", driver: "gmail", url: U0, enabled: true },
    { address: "b@example.com", driver: "gmail", url: U1, enabled: true },
  ]);
  const byAccount = await worker.tabsByAccount(BENTO_DRIVERS.gmail);
  assert.equal(byAccount.get("a@example.com"), 10);
  assert.equal(byAccount.get("b@example.com"), 11);
});

test("tabsByAccount: a tab signed in as another account at the url is skipped and flagged other (a2848 S5)", async () => {
  const worker = loadWorker([{ id: 12, url: U1 + "#inbox" }], {
    12: { account: "intruder@example.com", url_key: U1, session: true },
  });
  await setAccounts(worker, [{ address: "b@example.com", driver: "gmail", url: U1, enabled: true }]);
  const byAccount = await worker.tabsByAccount(BENTO_DRIVERS.gmail);
  assert.equal(byAccount.has("b@example.com"), false); // never the wrong tab for the stored account
  assert.equal(worker.signedInOther(U1), true); // flagged for the health report
});

test("tabsByAccount: an account whose url is not learned yet resolves through the identity ping (a2848 S5)", async () => {
  const worker = loadWorker([{ id: 13, url: U0 + "#inbox" }], {
    13: { account: "a@example.com", url_key: U0, session: true },
  });
  await setAccounts(worker, [{ address: "a@example.com", driver: "gmail", url: "", enabled: true }]);
  const byAccount = await worker.tabsByAccount(BENTO_DRIVERS.gmail);
  assert.equal(byAccount.get("a@example.com"), 13);
});

test("tabsByAccount: a fixed-account driver maps its one account to a live tab (a2848 S5)", async () => {
  const worker = loadWorker([{ id: 14, discarded: true }, { id: 15 }], {});
  const byAccount = await worker.tabsByAccount(BENTO_DRIVERS.messenger);
  assert.equal(byAccount.size, 1);
  assert.equal(byAccount.get("messenger"), 15); // the awake tab, not the discarded one
});

test("tabsByAccount: a tab at one account's url that pings as a second url-keyed account is not routed to it (a2848 S5)", async () => {
  // The tab sits at A's learned url (U0) but answers as B; B has its OWN learned url (U1) with no tab there.
  // B must never be driven through a tab at A's url (wrong-account sends), and A's url is flagged as other.
  const worker = loadWorker([{ id: 20, url: U0 + "#inbox" }], {
    20: { account: "b@example.com", url_key: U0, session: true },
  });
  await setAccounts(worker, [
    { address: "a@example.com", driver: "gmail", url: U0, enabled: true },
    { address: "b@example.com", driver: "gmail", url: U1, enabled: true },
  ]);
  const byAccount = await worker.tabsByAccount(BENTO_DRIVERS.gmail);
  assert.equal(byAccount.has("b@example.com"), false); // never through a foreign account's tab
  assert.equal(byAccount.has("a@example.com"), false); // no tab is actually signed in as A
  assert.equal(worker.signedInOther(U0), true);        // A's url flagged: someone else is signed in there
});

test("tabsByAccount: a url-keyed account is not routed through a tab at a different url (a2848 S5)", async () => {
  // A's learned url is U0, but the only tab answering as A sits at U1. A resolves ONLY through its own url, so it
  // is left unmapped rather than driven through the foreign tab (the identity fallback used to grab it).
  const worker = loadWorker([{ id: 23, url: U1 + "#inbox" }], {
    23: { account: "a@example.com", url_key: U1, session: true },
  });
  await setAccounts(worker, [{ address: "a@example.com", driver: "gmail", url: U0, enabled: true }]);
  const byAccount = await worker.tabsByAccount(BENTO_DRIVERS.gmail);
  assert.equal(byAccount.has("a@example.com"), false);
});

test("tabsByAccount: a second tab at the url signed in as another account is flagged even when the right tab is found (a2848 S5)", async () => {
  const worker = loadWorker([{ id: 21, url: U1 + "#inbox" }, { id: 22, url: U1 + "#inbox" }], {
    21: { account: "b@example.com", url_key: U1, session: true },        // the right one
    22: { account: "intruder@example.com", url_key: U1, session: true }, // a wrong one at the same url
  });
  await setAccounts(worker, [{ address: "b@example.com", driver: "gmail", url: U1, enabled: true }]);
  const byAccount = await worker.tabsByAccount(BENTO_DRIVERS.gmail);
  assert.equal(byAccount.get("b@example.com"), 21); // the matching tab still drives the account
  assert.equal(worker.signedInOther(U1), true);     // and the wrong tab is still surfaced to the health row
});

test("openSlackTabs: prefers the tab at the account's learned url (a2848 S5)", async () => {
  const S0 = "https://slack.example.test/client/T0TEAM/";
  const worker = loadWorker([
    { id: 30, url: "https://slack.example.test/client/T0TEAM/C0AAA" },
    { id: 31, url: "https://slack.example.test/client/T0OTHER/C0BBB" },
  ], {});
  await setAccounts(worker, [{ address: "T0TEAM", driver: "slack", url: S0, enabled: true }]);
  const tabs = await worker.openSlackTabs("T0TEAM");
  assert.deepEqual(tabs.map((t) => t.id), [30]);
});

test("openSlackTabs: a learned url with no matching tab drives nothing, never another workspace (a2848 S5)", async () => {
  const S0 = "https://slack.example.test/client/T0TEAM/";
  const worker = loadWorker([{ id: 40, url: "https://slack.example.test/client/T0OTHER/C0BBB" }], {});
  await setAccounts(worker, [{ address: "T0TEAM", driver: "slack", url: S0, enabled: true }]);
  const tabs = await worker.openSlackTabs("T0TEAM");
  assert.deepEqual(tabs.map((t) => t.id), []); // the only live tab is another workspace's -> not offered
});

test("openSlackTabs: with no learned url, matches the workspace id in the address (a2848 S5)", async () => {
  const worker = loadWorker([
    { id: 32, url: "https://slack.example.test/client/T0TEAM/C0AAA" },
    { id: 33, url: "https://slack.example.test/client/T0OTHER/C0BBB" },
  ], {});
  await setAccounts(worker, [{ address: "T0TEAM", driver: "slack", url: "", enabled: true }]);
  const tabs = await worker.openSlackTabs("T0TEAM");
  assert.deepEqual(tabs.map((t) => t.id), [32]);
});

test("openSlackTabs: a known workspace with no matching tab drives nothing, never another workspace (a2848 S5)", async () => {
  const worker = loadWorker([
    { id: 34, url: "https://slack.example.test/client/T0TEAM/C0AAA" },
    { id: 35, url: "https://slack.example.test/client/T0OTHER/C0BBB" },
  ], {});
  await setAccounts(worker, [{ address: "T0NONE", driver: "slack", url: "", enabled: true }]);
  const tabs = await worker.openSlackTabs("T0NONE");
  assert.deepEqual(tabs.map((t) => t.id), []); // no tab for this workspace -> none, not everyone's
});

test("openSlackTabs: with no exact match, keeps an ambiguous tab but never another workspace's (a2848 S5)", async () => {
  const S0 = "https://slack.example.test/client/T0TEAM/";
  const worker = loadWorker([
    { id: 50, url: "https://slack.example.test/client/T0OTHER/C0BBB" }, // positively another workspace
    { id: 51, url: "https://slack.example.test/" },                     // no /client/ yet -> ambiguous
  ], {});
  await setAccounts(worker, [{ address: "T0TEAM", driver: "slack", url: S0, enabled: true }]);
  const tabs = await worker.openSlackTabs("T0TEAM");
  assert.deepEqual(tabs.map((t) => t.id), [51]); // the ambiguous/loading tab is kept; T0OTHER's is excluded
});

test("openSlackTabs: with no account to scope by, every live tab is offered (a2848 S5)", async () => {
  const worker = loadWorker([
    { id: 36, url: "https://slack.example.test/client/T0TEAM/C0AAA" },
    { id: 37, url: "https://slack.example.test/client/T0OTHER/C0BBB" },
  ], {});
  await setAccounts(worker, []);
  const tabs = await worker.openSlackTabs("");
  assert.deepEqual(tabs.map((t) => t.id).sort((a, b) => a - b), [36, 37]); // nothing to scope -> all live
});

test("refreshAccountsCache: a rejected fetch reports failure and keeps the prior cache (a2848 S5)", async () => {
  const worker = loadWorker([], {});
  await setAccounts(worker, [{ address: "a@example.com", driver: "gmail", url: U0, enabled: true }]);
  assert.equal(worker.cachedAccounts().length, 1);
  worker.bentoFetch = async () => { throw new Error("offline"); };
  assert.equal(await worker.refreshAccountsCache(), false);
  assert.equal(worker.cachedAccounts().length, 1); // prior cache retained, not wiped to empty
});

test("refreshAccountsCache: a malformed reply reports failure and keeps the prior cache (a2848 S5)", async () => {
  const worker = loadWorker([], {});
  await setAccounts(worker, [{ address: "a@example.com", driver: "gmail", url: U0, enabled: true }]);
  worker.bentoFetch = async () => ({ ok: true, json: async () => ({ oops: true }) });
  assert.equal(await worker.refreshAccountsCache(), false);
  assert.equal(worker.cachedAccounts()[0].address, "a@example.com"); // reachable-but-garbled != accounts gone
});

test("BENTO_ACCOUNT_STATE: an enabled account answers On (a2848 S5)", async () => {
  const worker = loadWorker([], {});
  worker.bentoFetch = async (p) => (p.startsWith("/api/accounts")
    ? { ok: true, json: async () => ({ accounts: [{ address: "a@example.com", driver: "gmail", url: U0, enabled: true }] }) }
    : { ok: true, json: async () => ({}) });
  assert.equal(await sendToWorker(worker, { type: "BENTO_ACCOUNT_STATE", account: "a@example.com" }), "On");
});

test("BENTO_ACCOUNT_STATE: a disabled or unknown account answers Off (a2848 S5)", async () => {
  const worker = loadWorker([], {});
  worker.bentoFetch = async (p) => (p.startsWith("/api/accounts")
    ? { ok: true, json: async () => ({ accounts: [{ address: "a@example.com", driver: "gmail", url: U0, enabled: false }] }) }
    : { ok: true, json: async () => ({}) });
  assert.equal(await sendToWorker(worker, { type: "BENTO_ACCOUNT_STATE", account: "a@example.com" }), "Off"); // disabled
  assert.equal(await sendToWorker(worker, { type: "BENTO_ACCOUNT_STATE", account: "nobody@example.com" }), "Off"); // not listed
});

test("BENTO_ACCOUNT_STATE: a failed cache refresh answers BentoDown (a2848 S5)", async () => {
  const worker = loadWorker([], {});
  worker.bentoFetch = async () => { throw new Error("offline"); };
  assert.equal(await sendToWorker(worker, { type: "BENTO_ACCOUNT_STATE", account: "a@example.com" }), "BentoDown");
});

test("tabsByAccount: tabs that don't answer are counted in the log, with how many are frozen", async () => {
  const diags = [];
  const reads = async (tabs, replies, silent) => {
    const worker = loadWorker(tabs, replies);
    worker.workerDiag = (type, counts) => diags.push([type, plain(counts)]);
    if (silent) {
      const tell = worker.chrome.tabs.sendMessage;
      worker.chrome.tabs.sendMessage = (id, message, callback) => { if (id !== silent) tell(id, message, callback); };
      worker.setTimeout = (fn) => workerTimeout(fn, 5);
    }
    return [...(await worker.tabsByAccount(BENTO_DRIVERS.gmail)).values()];
  };
  const mine = { account: "a@example.com", session: true };
  assert.deepEqual(await reads([{ id: 1 }], { 1: mine }), [1]);
  assert.deepEqual(diags, []); // nothing to say when all answer
  assert.deepEqual(await reads([{ id: 1 }, { id: 2, frozen: true }, { id: 3 }], { 1: mine }, 2), [1]);
  assert.deepEqual(diags, [["gmail-tabs", { tabs: 3, tabsQuiet: 2, quietFrozen: 1 }]]);
});

test("drainSends: two Gmail accounts on two URLs each send through their own tab (a2848 S5)", async () => {
  const worker = loadWorker([{ id: 20, url: U0 }, { id: 21, url: U1 }], {
    20: { account: "a@example.com", url_key: U0, session: true },
    21: { account: "b@example.com", url_key: U1, session: true },
  });
  const accounts = [
    { address: "a@example.com", driver: "gmail", url: U0, enabled: true },
    { address: "b@example.com", driver: "gmail", url: U1, enabled: true },
  ];
  const sent = [];
  worker.sendGmailInTab = async (tabId, draft) => { sent.push([draft.account, tabId]); return { ok: true }; };
  worker.syncInboxes = () => undefined; // the post-send inbox pull is not under test here
  worker.bentoFetch = async (path) => {
    if (path.startsWith("/api/accounts")) return { ok: true, json: async () => ({ accounts: accounts }) };
    if (path.startsWith("/api/sends/pending-accounts")) {
      return { ok: true, json: async () => ({ accounts: ["a@example.com", "b@example.com"] }) };
    }
    if (path.startsWith("/api/sends/pending")) {
      const who = decodeURIComponent(path.split("account=")[1]);
      return { ok: true, json: async () => ({ sends: [{ id: who === "a@example.com" ? 1 : 2, account: who }] }) };
    }
    return { ok: true, json: async () => ({}) };
  };
  await worker.refreshAccountsCache();
  await worker.drainSends();
  assert.deepEqual(sent.sort(), [["a@example.com", 20], ["b@example.com", 21]]);
});

test("drainActions: two Gmail accounts on two URLs each apply in their own tab (a2848 S5)", async () => {
  const worker = loadWorker([{ id: 30, url: U0 }, { id: 31, url: U1 }], {
    30: { account: "a@example.com", url_key: U0, session: true },
    31: { account: "b@example.com", url_key: U1, session: true },
  });
  const accounts = [
    { address: "a@example.com", driver: "gmail", url: U0, enabled: true },
    { address: "b@example.com", driver: "gmail", url: U1, enabled: true },
  ];
  const applied = [];
  worker.applyForAccount = async (tabId, address) => { applied.push([address, tabId]); };
  worker.bentoFetch = async (path) => {
    if (path.startsWith("/api/accounts")) return { ok: true, json: async () => ({ accounts: accounts }) };
    if (path.startsWith("/api/actions/pending-accounts")) {
      return { ok: true, json: async () => ({ accounts: ["a@example.com", "b@example.com"] }) };
    }
    return { ok: true, json: async () => ({}) };
  };
  await worker.refreshAccountsCache();
  await worker.drainActions();
  assert.deepEqual(applied.sort(), [["a@example.com", 30], ["b@example.com", 31]]);
});

// A worker whose fetch records every request (method, path without the version tag, parsed JSON
// body) and answers 200, so a post sequence can be asserted. Only the fields postInbox needs are
// mocked; everything else is a no-op, as in loadWorker.
function loadWorkerRecording(calls) {
  const noop = () => undefined;
  const listener = { addListener: noop };
  const chrome = {
    runtime: { onMessage: listener, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { get: noop, create: noop, onAlarm: listener },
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
  const context = vm.createContext({ chrome, console, setTimeout: workerTimeout, clearTimeout, URL, TextEncoder, fetch });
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

// A worker whose Google Messages tabs answer (or do not) per tab id, so the ping-first routing and the
// transport-miss hold can be exercised. ``answers[tabId]`` is a function(message)->response for a tab
// that holds a live content script, or the string "no-listener" (also the default for an unlisted tab)
// for a stale or absent one: it sets chrome.runtime.lastError and replies undefined, exactly as
// chrome.tabs.sendMessage does when nothing receives.
function loadMessagesWorker(tabs, answers) {
  const noop = () => undefined;
  const listener = { addListener: noop };
  const heard = [];
  const shown = [];
  const reloaded = []; // tab ids reloaded in place (a2976: a discarded Messages tab is woken before it is given up on)
  const updatedListeners = []; // chrome.tabs.onUpdated listeners, so a reload can report the page ready
  // Every chrome.debugger call, in order ("attach" / method name / "detach"), so a test can prove the attach ->
  // click -> detach sequence and that detach runs even when a step fails. ``answers.attachError`` / ``commandError``
  // make attach or the dispatch reject, as Chrome does when it refuses a debuggee or a protocol call fails.
  const debuggerCalls = [];
  const chrome = {
    debugger: {
      attach: (target, _version, cb) => {
        debuggerCalls.push("attach " + target.tabId);
        if (answers.attachError) chrome.runtime.lastError = { message: answers.attachError };
        cb();
        chrome.runtime.lastError = undefined;
      },
      sendCommand: (target, method, params, cb) => {
        debuggerCalls.push(params.type ? method + " " + params.type + " @" + params.x + "," + params.y : method);
        if (answers.commandError) chrome.runtime.lastError = { message: answers.commandError };
        cb({});
        chrome.runtime.lastError = undefined;
      },
      detach: (target, cb) => { debuggerCalls.push("detach " + target.tabId); cb(); },
    },
    runtime: { onMessage: { addListener: (fn) => heard.push(fn) }, onInstalled: listener, lastError: undefined, reload: noop,
      getManifest: () => ({ content_scripts: [{ matches: ["https://messages.google.com/*"], js: ["messages-content.js"] }] }) },
    // Putting the script back into a tab: only one listed in ``answers.revives`` comes alive.
    scripting: { executeScript: ({ target }, callback) => {
      if (answers.refuses) chrome.runtime.lastError = { message: "Cannot access contents of the page." };
      if (answers.revives && answers.revives[target.tabId]) answers[target.tabId] = answers.revives[target.tabId];
      callback();
      chrome.runtime.lastError = undefined;
    } },
    alarms: { get: noop, create: noop, onAlarm: listener },
    action: { onClicked: listener },
    notifications: { create: (what) => shown.push(what.message) },
    windows: { update: (id) => shown.push("window " + id) },
    storage: { local: { get: noop, set: () => Promise.resolve() } },
    tabs: {
      query: (filter, callback) => {
        callback(filter.url === "https://messages.google.com/*" ? tabs : []);
      },
      sendMessage: (tabId, message, callback) => {
        const a = answers[tabId];
        if (a === "silent") return; // stuck: neither an answer nor an error
        if (a === undefined || a === "no-listener") {
          chrome.runtime.lastError = { message: "Could not establish connection." };
          callback(undefined);
          chrome.runtime.lastError = undefined;
          return;
        }
        callback(a(message));
      },
      update: (id, _what, callback) => { shown.push("tab " + id); if (callback) callback({ windowId: 9 }); },
      reload: (id, callback) => {
        reloaded.push(id);
        if (callback) callback();
        // A discarded tab that ``wakes`` comes back loaded and answering after the reload; otherwise it stays
        // asleep. Either way the worker hears the page is ready, as Chrome reports a reloaded tab finishing.
        if (answers.wakes) {
          const t = (tabs || []).find((x) => x.id === id);
          if (t) t.discarded = false;
          answers[id] = PING;
        }
        updatedListeners.forEach((fn) => fn(id, { status: "complete" }));
      },
      onUpdated: { addListener: (fn) => updatedListeners.push(fn),
        removeListener: (fn) => { const at = updatedListeners.indexOf(fn); if (at >= 0) updatedListeners.splice(at, 1); } },
    },
  };
  const hurried = (fn, ms) => workerTimeout(fn, ms / 100);
  const context = vm.createContext({ chrome, console, setTimeout: hurried, clearTimeout, URL, fetch: () => new Promise(noop) });
  context.importScripts = (name) => {
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  };
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  context.hear = (message, sender, reply) => heard.forEach((fn) => fn(message, sender || null, reply || noop));
  context.shown = shown;
  context.reloaded = reloaded;
  context.debuggerCalls = debuggerCalls;
  return context;
}

const PING = (m) => (m.type === "BENTO_PING" ? { ok: true, source: "messages" } : { results: [] });

test("findMessagesTab: skips a stale tab that never answers and picks the live one", async () => {
  const worker = loadMessagesWorker([{ id: 1 }, { id: 2 }], { 1: "no-listener", 2: PING });
  assert.equal((await worker.findMessagesTab()).id, 2);
});

test("findMessagesTab: undefined when no Messages tab answers (all stale or closed)", async () => {
  const worker = loadMessagesWorker([{ id: 1 }], { 1: "no-listener" });
  assert.equal((await worker.findMessagesTab()).id, undefined);
});

test("findMessagesTab: a discarded tab is woken and retried; while still asleep it is never pinged (a2976)", async () => {
  // It must not be messaged while discarded -- a reload brings it back first, and only a woken tab is pinged.
  const stuck = loadMessagesWorker([{ id: 1, discarded: true }], {
    1: () => { throw new Error("a discarded tab must not be messaged"); },
  });
  assert.equal((await stuck.findMessagesTab({ wake: true })).id, undefined); // stayed discarded after the reload
  assert.deepEqual(stuck.reloaded, [1]); // but it was woken once before being given up on
  // A tab that wakes on the reload answers and is used, instead of the old dead-end "asleep".
  const woken = loadMessagesWorker([{ id: 1, discarded: true }], { wakes: true });
  assert.equal((await woken.findMessagesTab({ wake: true })).id, 1);
  assert.deepEqual(woken.reloaded, [1]);
});

test("findMessagesTab: a discarded tab holding Scott's unsent draft is never reloaded out from under him (a2981, pre-review item 4)", async () => {
  // A sleeping tab last seen holding unsent text: waking it reloads it and throws the draft away, so it must be
  // reported "asleep" (he clicks it) rather than revived. The last-known flag arrives via BENTO_MESSAGES_UNSENT.
  const held = loadMessagesWorker([{ id: 1, discarded: true }], { wakes: true });
  held.hear({ type: "BENTO_MESSAGES_UNSENT", unsent: true }, { tab: { id: 1 } });
  assert.equal((await held.findMessagesTab({ wake: true })).why, "asleep");
  assert.deepEqual(held.reloaded, []); // never woken: his words are safe

  // With two sleeping tabs, only the one NOT holding a draft is spared for the reload, and then used.
  const pick = loadMessagesWorker([{ id: 1, discarded: true }, { id: 2, discarded: true }], { wakes: true });
  pick.hear({ type: "BENTO_MESSAGES_UNSENT", unsent: true }, { tab: { id: 1 } }); // tab 1 holds a draft
  const got = await pick.findMessagesTab({ wake: true });
  assert.deepEqual(pick.reloaded, [2]); // tab 2 (no draft) is the sparable one
  assert.equal(got.id, 2);
});

test("findMessagesTab: a tab orphaned by an extension reload gets its script back and is used", async () => {
  const worker = loadMessagesWorker([{ id: 1 }], { 1: "no-listener", revives: { 1: PING } });
  assert.equal((await worker.findMessagesTab()).id, 1);
});

test("prepareMessagesDraft: says whether the tab is missing, asleep, or open and not answering", async () => {
  for (const [tabs, why] of [[[], /isn't open/], [[{ id: 1, discarded: true }], /asleep/], [[{ id: 1 }], /couldn't start in its tab/]]) {
    const reply = await loadMessagesWorker(tabs, {}).prepareMessagesDraft({ id: 1, body: "hi" });
    assert.match(reply.error, why);
    assert.match(reply.error, /not sent$/);
    assert.doesNotMatch(reply.error, /reload/i); // a reload can end the one paired session (a2943)
  }
});

test("prepareMessagesDraft: a tab that never responds, or that Chrome keeps Bento out of, gets its own reason and never hangs", async () => {
  const silent = loadMessagesWorker([{ id: 1 }], { 1: "silent" });
  assert.match((await silent.prepareMessagesDraft({ id: 1, body: "hi" })).error, /isn't responding.*not sent$/);
  const refused = loadMessagesWorker([{ id: 1 }], { refuses: true });
  assert.match((await refused.prepareMessagesDraft({ id: 1, body: "hi" })).error, /won't let Bento into.*not sent$/);
});

// --- a2877: the background presses Send itself, over chrome.debugger ---

test("clickSendInMessages: attaches, clicks the Send point, then detaches -- in that order", async () => {
  const worker = loadMessagesWorker([{ id: 1 }], {});
  const r = await worker.clickSendInMessages(1, { x: 10, y: 20 });
  assert.equal(r.pressed, true);
  assert.deepEqual(worker.debuggerCalls, [
    "attach 1",
    "Input.dispatchMouseEvent mouseMoved @10,20",
    "Input.dispatchMouseEvent mousePressed @10,20",
    "Input.dispatchMouseEvent mouseReleased @10,20",
    "detach 1",
  ]);
});

test("clickSendInMessages: no Send point means no attach and no click", async () => {
  const worker = loadMessagesWorker([{ id: 1 }], {});
  const r = await worker.clickSendInMessages(1, null);
  assert.equal(r.pressed, false);
  assert.match(r.why, /couldn't find the Send button/);
  assert.deepEqual(worker.debuggerCalls, []);
});

test("clickSendInMessages: a refused attach never clicks (nothing to detach) and says why", async () => {
  const worker = loadMessagesWorker([{ id: 1 }], { attachError: "Another debugger is already attached" });
  const r = await worker.clickSendInMessages(1, { x: 5, y: 5 });
  assert.equal(r.pressed, false);
  assert.match(r.why, /couldn't reach Google Messages/);
  assert.deepEqual(worker.debuggerCalls, ["attach 1"]); // attach failed, so no dispatch and no detach
});

test("clickSendInMessages: a dispatch that throws STILL detaches, and reports it didn't press", async () => {
  const worker = loadMessagesWorker([{ id: 1 }], { commandError: "Target closed" });
  const r = await worker.clickSendInMessages(1, { x: 7, y: 9 });
  assert.equal(r.pressed, false);
  assert.match(r.why, /didn't take the Send click/);
  // Attach, the dispatch that threw, then the detach that must run on every path.
  assert.deepEqual(worker.debuggerCalls, ["attach 1", "Input.dispatchMouseEvent mouseMoved @7,9", "detach 1"]);
});

// A Messages tab that answers the ping and returns a ready box with the Send point.
const PREPARED = (m) => (m.type === "BENTO_PING" ? { ok: true, source: "messages" } : { ok: true, send: { x: 42, y: 99 } });

test("prepareMessagesDraft: on a ready box it clicks Send itself and leaves the tab where it is", async () => {
  const worker = loadMessagesWorker([{ id: 1 }], { 1: PREPARED });
  const r = await worker.prepareMessagesDraft({ id: 7, body: "hi", thread_id: "messages:c1" });
  assert.equal(r, null); // waits: the tab's awaitPress reports what became of it
  assert.deepEqual(worker.debuggerCalls, [
    "attach 1",
    "Input.dispatchMouseEvent mouseMoved @42,99",
    "Input.dispatchMouseEvent mousePressed @42,99",
    "Input.dispatchMouseEvent mouseReleased @42,99",
    "detach 1",
  ]);
  assert.equal(worker.shown.includes("tab 1"), false); // no focus stolen when Bento pressed it
});

test("BENTO_DRAW_MESSAGES: the tab is drawn only until it says so, and the debugger is off before the answer (a2911)", async () => {
  const worker = loadMessagesWorker([{ id: 1 }], {});
  const ask = (on) => new Promise((resolve) => worker.hear({ type: "BENTO_DRAW_MESSAGES", on }, { tab: { id: 1 } }, resolve));
  assert.equal(await ask(true), true);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(await ask(false), true);
  const calls = worker.debuggerCalls.slice();
  assert.deepEqual([calls[0], calls.at(-1)], ["attach 1", "detach 1"]);
  assert.ok(calls.length > 3 && calls.slice(1, -1).every((c) => c === "Page.captureScreenshot"), calls.join());
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(worker.debuggerCalls.slice(), calls, "nothing after it");
  assert.deepEqual(worker.shown, [], "the tab is never brought forward");
  const refused = loadMessagesWorker([{ id: 1 }], { attachError: "DevTools is open" });
  assert.equal(await new Promise((resolve) => refused.hear({ type: "BENTO_DRAW_MESSAGES", on: true }, { tab: { id: 1 } }, resolve)), false);
});

test("BENTO_DRAW_MESSAGES: a tab that goes quiet doesn't keep the debugger on (a2911)", async () => {
  const worker = loadMessagesWorker([{ id: 1 }], {});
  await new Promise((resolve) => worker.hear({ type: "BENTO_DRAW_MESSAGES", on: true }, { tab: { id: 1 } }, resolve));
  vm.runInContext("Date.now = ((now) => () => now() + 60000)(Date.now)", worker); // its time is up
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(worker.debuggerCalls.at(-1), "detach 1");
  // The tab is told it wasn't drawn to the end, so it never takes what it didn't find for gone (a2916).
  assert.equal(await new Promise((resolve) => worker.hear({ type: "BENTO_DRAW_MESSAGES", on: false }, { tab: { id: 1 } }, resolve)), false);
});

test("prepareMessagesDraft: when it can't click (attach refused), it brings the tab forward for Scott", async () => {
  const worker = loadMessagesWorker([{ id: 1 }], { 1: PREPARED, attachError: "DevTools is open" });
  const r = await worker.prepareMessagesDraft({ id: 7, body: "hi", thread_id: "messages:c1" });
  assert.equal(r, null); // still no second report: the same awaitPress reports the outcome
  assert.deepEqual(worker.debuggerCalls, ["attach 1"]); // attach failed, no click
  assert.equal(worker.shown.includes("tab 1"), true); // fell back to his own press
});

// Results objects are built in the vm realm, so bring them across before a strict structural compare.
const plain = (v) => JSON.parse(JSON.stringify(v));

test("stampTurns: stamps each result with the turn of the item handed out for it, matched by id", () => {
  const worker = loadWorker([], {});
  const items = [{ id: 1, turn: 5 }, { id: 2, turn: 6 }];
  const results = [{ id: 2, ok: true }, { id: 1, ok: false, retry: true }];
  assert.deepEqual(plain(worker.stampTurns(results, items)), [
    { id: 2, ok: true, turn: 6 },
    { id: 1, ok: false, retry: true, turn: 5 },
  ]);
});

test("stampTurns: an item with no turn (older server) is reported WITHOUT the key, never turn:undefined", () => {
  const worker = loadWorker([], {});
  const out = worker.stampTurns([{ id: 1, ok: true }], [{ id: 1 }]);
  assert.deepEqual(plain(out), [{ id: 1, ok: true }]);
  assert.equal("turn" in out[0], false);
});

test("stampTurns: the turn comes from the handed-out item, so an old try keeps its OLD turn after a re-handout", () => {
  const worker = loadWorker([], {});
  // The same id is handed out again (turn 8) while the old try (turn 7) is still running. Each stamps
  // from the very batch it was handed, so the old try still reports 7 -- never the current 8.
  const oldTry = worker.stampTurns([{ id: 1, ok: false }], [{ id: 1, turn: 7 }]);
  const newTry = worker.stampTurns([{ id: 1, ok: true }], [{ id: 1, turn: 8 }]);
  assert.equal(oldTry[0].turn, 7);
  assert.equal(newTry[0].turn, 8);
});

test("sendApply holds (retry:true), never fails, when the Messages tab has no listener", async () => {
  const worker = loadMessagesWorker([], {});
  const results = await worker.sendApply(99, [{ id: 10 }, { id: 11 }]);
  assert.deepEqual(plain(results), [
    { id: 10, ok: false, retry: true, error: "no response from tab" },
    { id: 11, ok: false, retry: true, error: "no response from tab" },
  ]);
});

// A worker for the Messages apply path: one open Messages tab that answers the ping and replies a dry-run
// probe to each BENTO_APPLY_ACTIONS, a fetch that hands out `pending` once then records every report POST.
// Captures each apply message and each report body so the streaming (one action per message, each reported
// as it lands) can be asserted without real multi-second probe delays.
function loadApplyWorker(pending, throwForId) {
  const noop = () => undefined;
  const listener = { addListener: noop };
  const sentMessages = [];
  const reports = [];
  const chrome = {
    runtime: { onMessage: listener, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { get: noop, create: noop, onAlarm: listener },
    action: { onClicked: listener },
    storage: { local: { get: noop, set: () => Promise.resolve() } },
    tabs: {
      query: (filter, cb) => cb(filter.url === "https://messages.google.com/*" ? [{ id: 7 }] : []),
      sendMessage: (tabId, message, cb) => {
        if (message.type === "BENTO_PING") { cb({ ok: true, source: "messages" }); return; }
        sentMessages.push(message);
        // Simulate one action's probe blowing up the send itself, to prove the loop survives it.
        if (throwForId !== undefined && message.actions.some((a) => a.id === throwForId)) {
          throw new Error("probe threw");
        }
        // Reply a dry-run probe per action, as the content script does when nothing is clicked.
        cb({ results: message.actions.map((a) => ({ id: a.id, ok: false, dry_run: true, probe: { found: false } })) });
      },
      reload: noop,
    },
  };
  let handedOut = false;
  const fetch = (url, opts) => {
    const u = String(url);
    if (u.includes("/api/actions/pending")) {
      const body = handedOut ? { actions: [] } : { actions: pending };
      handedOut = true;
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    }
    if (u.includes("/api/actions/report")) {
      reports.push(JSON.parse(opts.body).results);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
  };
  const context = vm.createContext({ chrome, console, setTimeout: workerTimeout, clearTimeout, URL, TextEncoder, fetch });
  context.importScripts = (name) => {
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  };
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  return { worker: context, sentMessages, reports };
}

test("Messages apply streams one action per message and reports each as it lands", async () => {
  const pending = Array.from({ length: 14 }, (_, i) => ({ id: i + 1, action: "archive", messages_thread_id: "c" + i }));
  const { worker, sentMessages, reports } = loadApplyWorker(pending);
  await worker.applyForAccount(7, "messages", true);
  // One message per action (never a single 14-action batch that one timeout could strand)...
  assert.equal(sentMessages.length, 14);
  for (const m of sentMessages) {
    assert.equal(m.type, "BENTO_APPLY_ACTIONS");
    assert.equal(m.actions.length, 1);
  }
  // ...and each result reported as it lands, so a slow later action never loses an earlier one's report.
  assert.equal(reports.length, 14);
  assert.deepEqual(reports.map((r) => r.length), Array(14).fill(1));
});

test("Gmail apply still sends the whole batch in one message", async () => {
  const pending = [{ id: 1, action: "archive" }, { id: 2, action: "read" }];
  const { worker, sentMessages, reports } = loadApplyWorker(pending);
  await worker.applyForAccount(7, "worker@example.com", false);
  assert.equal(sentMessages.length, 1); // one whole-batch message
  assert.equal(sentMessages[0].actions.length, 2);
  assert.equal(reports.length, 1);
});

test("Messages apply survives one action whose probe throws and keeps draining the rest", async () => {
  const pending = [1, 2, 3].map((id) => ({ id, action: "archive", messages_thread_id: "c" + id }));
  const { worker, sentMessages, reports } = loadApplyWorker(pending, 2);
  // Must not reject: a thrown probe is swallowed as a transport miss, so the worker keeps polling.
  await worker.applyForAccount(7, "messages", true);
  assert.equal(sentMessages.length, 3); // every action was still attempted, including after the throw
  const reported = plain(reports).flat();
  const byId = Object.fromEntries(reported.map((r) => [r.id, r]));
  assert.equal(reported.length, 3); // all three reported
  assert.equal(byId[2].retry, true); // the thrown one is held (queued), not failed
  assert.equal(byId[1].dry_run, true); // the others probed normally
  assert.equal(byId[3].dry_run, true);
});

test("an action result carries the turn it was handed, and an action with no turn omits the key (a2828)", async () => {
  const pending = [
    { id: 1, action: "archive", messages_thread_id: "c1", turn: 3 },
    { id: 2, action: "archive", messages_thread_id: "c2" }, // older server: no turn
  ];
  const { worker, reports } = loadApplyWorker(pending);
  await worker.applyForAccount(7, "messages", true);
  const byId = Object.fromEntries(plain(reports).flat().map((r) => [r.id, r]));
  assert.equal(byId[1].turn, 3);
  assert.equal("turn" in byId[2], false);
});

test("messengerCidOf: strips the messenger: prefix, leaves a bare id untouched", () => {
  const worker = loadWorker([], {});
  assert.equal(worker.messengerCidOf("messenger:123"), "123");
  assert.equal(worker.messengerCidOf("123"), "123");
  assert.equal(worker.messengerCidOf(""), "");
  assert.equal(worker.messengerCidOf(null), "");
});

test("pickMessengerTab: a react prefers the tab already showing the thread, then any tab holding its row", () => {
  const worker = loadWorker([], {});
  const tabs = [
    { tabId: 10, openCid: "", rowCids: new Set(["aaa"]), hasGrid: true },      // a /requests/-style tab w/o the row
    { tabId: 11, openCid: "bbb", rowCids: new Set(["bbb", "ccc"]), hasGrid: true }, // shows bbb
    { tabId: 12, openCid: "", rowCids: new Set(["bbb", "ddd"]), hasGrid: true },    // holds bbb's row, not open
  ];
  // react on bbb -> the tab SHOWING bbb wins (its bubbles are rendered).
  assert.equal(worker.pickMessengerTab(tabs, "bbb", true), 11);
  // react on ddd -> no tab shows it, but tab 12 holds its row, so the content script can open it there.
  assert.equal(worker.pickMessengerTab(tabs, "ddd", true), 12);
  // react on a conversation no tab shows or holds -> fall back to the first tab WITH a grid, which scrolls
  // the virtualized list to surface the row (#16).
  assert.equal(worker.pickMessengerTab(tabs, "zzz", true), 10);
});

test("pickMessengerTab: a row action prefers the row, else any grid tab (it scrolls it in); no grid -> hold", () => {
  const worker = loadWorker([], {});
  const tabs = [
    { tabId: 20, openCid: "other", rowCids: new Set(["aaa"]), hasGrid: true },
    { tabId: 21, openCid: "", rowCids: new Set(["bbb"]), hasGrid: true },
  ];
  assert.equal(worker.pickMessengerTab(tabs, "aaa", false), 20); // the tab holding aaa's row
  // bbb's row is in tab 21; but even a cid NO tab currently holds falls back to a grid tab (virtualized out).
  assert.equal(worker.pickMessengerTab(tabs, "ccc", false), 20); // first grid tab scrolls to find ccc
  // Only when NO tab has a grid at all (every messenger.com tab is on /requests/) do we hold.
  const noGrid = [{ tabId: 30, openCid: "", rowCids: new Set([]), hasGrid: false }];
  assert.equal(worker.pickMessengerTab(noGrid, "ccc", false), undefined);
});

// A worker that keeps every runtime.onMessage listener it registers, so a message can be dispatched to
// them directly, and whose fetch records each request (path without the version tag, parsed body). The
// relay listeners are fire-and-forget (no sendResponse), so the test drives them and then asserts the POST.
function loadListenerWorker(calls) {
  const noop = () => undefined;
  const listeners = [];
  const chrome = {
    runtime: {
      onMessage: { addListener: (fn) => listeners.push(fn) },
      onInstalled: { addListener: noop },
      lastError: undefined,
      reload: noop,
    },
    alarms: { get: noop, create: noop, onAlarm: { addListener: noop } },
    // setBadge*/setTitle: the BENTO_BATCH relay flashes a count on success, so the stub must answer them.
    action: { onClicked: { addListener: noop }, setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    storage: { local: { get: noop, set: () => Promise.resolve() },
      session: { get: () => Promise.resolve({}), set: () => Promise.resolve() } },
    tabs: { query: (filter, cb) => cb([]), sendMessage: noop, reload: noop },
  };
  const fetch = (url, opts) => {
    const path = String(url).replace(/[?&]v=[^&]*/, "");
    calls.push({ method: (opts && opts.method) || "GET", path: path,
      body: opts && opts.body ? JSON.parse(opts.body) : null });
    return Promise.resolve({ status: 200, json: () => Promise.resolve({}) });
  };
  const context = vm.createContext({ chrome, console, setTimeout: workerTimeout, clearTimeout, URL, TextEncoder, fetch });
  context.importScripts = (name) => {
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  };
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  // Pass a sender and a no-op sendResponse: fire-and-forget relays ignore them, but BENTO_BATCH answers the tab.
  return { listeners, context, dispatch: (m) => listeners.forEach((fn) => fn(m, {}, () => {})) };
}

function slackUnreadCalls(calls) {
  return calls.filter((c) => c.path.endsWith("/api/slack-unread"));
}

// A toISOString() UTC stamp, the exact shape observed_at/sent_at must take on the wire (a2985).
const ISO_STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

test("BENTO_SLACK_UNREAD relays the sidebar read state to the server as a POST", async () => {
  const calls = [];
  const { dispatch } = loadListenerWorker(calls);
  const observed = "2027-01-01T11:00:00.000Z";
  dispatch({ type: "BENTO_SLACK_UNREAD", rows: [{ cid: "D0ABC123", unread: true }], complete: true, observed_at: observed });
  await Promise.resolve(); // let the relay's bentoFetch promise settle
  const relay = slackUnreadCalls(calls);
  assert.equal(relay.length, 1);
  assert.equal(relay[0].method, "POST");
  assert.equal(relay[0].body.rows[0].cid, "D0ABC123");
  assert.equal(relay[0].body.complete, true);
  // observed_at forwarded untouched; sent_at added centrally at the POST (a2985).
  assert.equal(relay[0].body.observed_at, observed);
  assert.match(relay[0].body.sent_at, ISO_STAMP_RE);
});

test("BENTO_SLACK_UNREAD forwards complete=false (missed scrape) so the server skips, never clears", async () => {
  const calls = [];
  const { dispatch } = loadListenerWorker(calls);
  // Sidebar not found: rows absent -> relayed as [], complete coerced to false.
  dispatch({ type: "BENTO_SLACK_UNREAD", complete: false });
  await Promise.resolve();
  const relay = slackUnreadCalls(calls);
  assert.equal(relay.length, 1);
  assert.deepEqual(relay[0].body.rows, []);
  assert.equal(relay[0].body.complete, false);
  // No observed_at was sent, so none is forwarded -- never invented (a2985); sent_at is still added.
  assert.equal("observed_at" in relay[0].body, false);
  assert.match(relay[0].body.sent_at, ISO_STAMP_RE);
});

test("a message of another type never hits the slack-unread endpoint", async () => {
  const calls = [];
  const { dispatch } = loadListenerWorker(calls);
  dispatch({ type: "BENTO_SOMETHING_ELSE", rows: [{ cid: "D0ABC123", unread: true }] });
  await Promise.resolve();
  assert.deepEqual(slackUnreadCalls(calls), []);
});

// --- a2985 causal stamps: the relays forward observed_at + view and add sent_at centrally -------------
function ingestCalls(calls) { return calls.filter((c) => c.path.endsWith("/api/ingest")); }
function inboxTruthCalls(calls) { return calls.filter((c) => c.path.endsWith("/api/inbox-truth")); }

test("BENTO_BATCH (ingest) forwards observed_at and leaves view untouched, adding sent_at (a2985)", async () => {
  const calls = [];
  const { dispatch } = loadListenerWorker(calls);
  const observed = "2027-01-01T10:00:00.000Z";
  dispatch({ type: "BENTO_BATCH", source: "slack", messages: [{}], view: "history", observed_at: observed });
  await Promise.resolve();
  const body = ingestCalls(calls)[0].body;
  assert.equal(body.observed_at, observed);           // forwarded untouched
  assert.equal(body.view, "history");                 // the content script's view is never moved by the relay
  assert.match(body.sent_at, ISO_STAMP_RE);           // added here, at the POST
  assert.ok(body.sent_at >= observed);                // the read started no later than it was sent
});

test("BENTO_BATCH with no observed_at stays unstamped, and a malformed one is dropped, never invented (a2985)", async () => {
  const calls = [];
  const { dispatch } = loadListenerWorker(calls);
  dispatch({ type: "BENTO_BATCH", source: "gmail", messages: [{}] });                 // none sent
  dispatch({ type: "BENTO_BATCH", source: "gmail", messages: [{}], observed_at: "yesterday" }); // malformed
  await Promise.resolve();
  const bodies = ingestCalls(calls).map((c) => c.body);
  assert.equal("observed_at" in bodies[0], false);
  assert.match(bodies[0].sent_at, ISO_STAMP_RE);
  assert.equal("observed_at" in bodies[1], false);    // a value that is not a toISOString() stamp is not forwarded
});

test("a re-sent batch keeps its first observed_at -- the relay never re-stamps it (a2985)", async () => {
  const calls = [];
  const { dispatch } = loadListenerWorker(calls);
  const observed = "2027-01-01T09:30:00.000Z";
  const batch = { type: "BENTO_BATCH", source: "messenger", messages: [{}], view: "", observed_at: observed };
  dispatch(batch);              // first send
  await Promise.resolve();
  dispatch(batch);              // the content script re-sends the same batch after a failure
  await Promise.resolve();
  const bodies = ingestCalls(calls).map((c) => c.body);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].observed_at, observed);
  assert.equal(bodies[1].observed_at, observed);      // unchanged across the re-send
});

test("BENTO_INBOX_TRUTH forwards observed_at and view, adds sent_at; missing observed_at stays missing (a2985)", async () => {
  const calls = [];
  const { dispatch } = loadListenerWorker(calls);
  const observed = "2027-01-01T08:00:00.000Z";
  dispatch({ type: "BENTO_INBOX_TRUTH", account: "me", source: "messenger", ids: ["1"], complete: true,
    view: "requests", observed_at: observed });
  dispatch({ type: "BENTO_INBOX_TRUTH", account: "me", source: "linkedin", ids: ["2"], complete: false }); // no stamp
  await Promise.resolve();
  const bodies = inboxTruthCalls(calls).map((c) => c.body);
  assert.equal(bodies[0].observed_at, observed);
  assert.equal(bodies[0].view, "requests");
  assert.match(bodies[0].sent_at, ISO_STAMP_RE);
  assert.equal("observed_at" in bodies[1], false);
  assert.match(bodies[1].sent_at, ISO_STAMP_RE);
});

test("a Gmail inbox read posts rows and truth with view inbox, carrying that one read's observed_at (a2985)", async () => {
  const calls = [];
  const { context } = loadListenerWorker(calls);
  const observed = "2027-01-01T07:00:00.000Z";
  await context.postInbox("me@example.com",
    { rows: [{}], ids: ["a"], complete: true, observed_at: observed }, true);
  const ingest = ingestCalls(calls)[0].body;
  const truth = inboxTruthCalls(calls)[0].body;
  assert.equal(ingest.observed_at, observed);
  assert.equal(truth.observed_at, observed);
  assert.equal(truth.view, "inbox");
  assert.match(truth.sent_at, ISO_STAMP_RE);
});

test("the merged gmail-folders post carries the OLDEST read's start, not a later one (a walk stamps its START) (a2985)", async () => {
  const calls = [];
  const { context } = loadListenerWorker(calls);
  const early = "2027-01-01T06:00:00.000Z"; // the inbox read began first -- the walk's start
  const late = "2027-01-01T06:05:00.000Z";  // a later read in the same sweep
  await context.postFolders("me@example.com", 1, [
    { ok: true, folders: { a: [] }, observed_at: late },
    { ok: true, folders: { b: [] }, observed_at: early },
  ]);
  const body = calls.filter((c) => c.path.endsWith("/api/gmail-folders"))[0].body;
  assert.equal(body.observed_at, early);   // oldest == the start, never the end
  assert.match(body.sent_at, ISO_STAMP_RE);
});

test("slackDeepLink: a DM/group DM opens its conversation", () => {
  const worker = loadWorker([], {});
  assert.equal(
    worker.slackDeepLink("T0TEAM", { slack_conv_id: "D0ABC123", slack_channel: "D0ABC123" }),
    "https://app.slack.com/client/T0TEAM/D0ABC123"
  );
});

test("slackDeepLink: a channel thread opens the thread pane (channel + root ts)", () => {
  const worker = loadWorker([], {});
  assert.equal(
    worker.slackDeepLink("T0TEAM", { slack_conv_id: "C0CHAN99", slack_channel: "1735241234.001200" }),
    "https://app.slack.com/client/T0TEAM/C0CHAN99/thread/C0CHAN99-1735241234.001200"
  );
});

test("slackDeepLink: no link without a team or a conversation id (so we never guess a target)", () => {
  const worker = loadWorker([], {});
  assert.equal(worker.slackDeepLink("", { slack_conv_id: "D0ABC123" }), "");
  assert.equal(worker.slackDeepLink("T0TEAM", { slack_channel: "1735241234.001200" }), "");
});

test("slackWorkspaceOf: reads a team (T…) AND an Enterprise Grid org (E…) id, else empty", () => {
  const worker = loadWorker([], {});
  // The regression: Scott's workspace is an Enterprise Grid org id (E…), which a T-only match dropped, so
  // the deep link was never built and the tab never navigated -- the SL-02 timeout Prime saw.
  assert.equal(worker.slackWorkspaceOf("https://app.slack.com/client/E0GRID01/activity-inbox"), "E0GRID01");
  assert.equal(worker.slackWorkspaceOf("https://app.slack.com/client/T0TEAM/D0ABC123"), "T0TEAM");
  assert.equal(worker.slackWorkspaceOf("https://app.slack.com/"), "");
  assert.equal(worker.slackWorkspaceOf(""), "");
});

test("slackDeepLink: builds a target from an Enterprise Grid (E…) workspace too", () => {
  const worker = loadWorker([], {});
  const team = worker.slackWorkspaceOf("https://app.slack.com/client/E0GRID01/activity-inbox");
  assert.equal(
    worker.slackDeepLink(team, { slack_conv_id: "D0ABC123", slack_channel: "D0ABC123" }),
    "https://app.slack.com/client/E0GRID01/D0ABC123"
  );
});

test("slackDeepLinkShape: path only, every id redacted (so the send diag never logs one)", () => {
  const worker = loadWorker([], {});
  assert.equal(
    worker.slackDeepLinkShape({ slack_conv_id: "D0ABC123", slack_channel: "D0ABC123" }),
    "/client/<ws>/<conv>"
  );
  assert.equal(
    worker.slackDeepLinkShape({ slack_conv_id: "C0CHAN99", slack_channel: "1735241234.001200" }),
    "/client/<ws>/<chan>/thread/<chan>-<ts>"
  );
  assert.equal(worker.slackDeepLinkShape({ slack_channel: "1735241234.001200" }), "");
});

// A worker with no Gmail tabs and one Slack tab, recording which message types the Slack tab is sent.
// Lets us assert whether syncInboxes pokes the read-only Slack web-API backfill (BENTO_SLACK_BACKFILL).
// The Slack DOM scrape only sees the open conversation, so a sweep that skipped the backfill left Slack
// refreshing solely on its own 30-min alarm -- a manual Resync (syncInboxes(true)) never reached it.
function loadSweepWorker(slackSent, slackAsleep) {
  const noop = () => undefined;
  const listener = { addListener: noop };
  const SLACK_MATCH = "https://app.slack.com/*";
  const handlers = [];
  const chrome = {
    runtime: { onMessage: { addListener: (fn) => handlers.push(fn) }, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { get: noop, create: noop, onAlarm: listener },
    action: { onClicked: listener, setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    scripting: { executeScript: (_opts, cb) => cb && cb() },
    storage: {
      local: { get: noop, set: () => Promise.resolve() },
      session: { get: () => Promise.resolve({}), set: () => Promise.resolve() },
    },
    tabs: {
      // Only the Slack-match query returns a tab; every Gmail / startup query gets nothing, so the
      // Gmail sweep does nothing and only the Slack backfill poke is observable.
      query: (filter, cb) => cb(filter && filter.url === SLACK_MATCH ? [{ id: 99 }] : []),
      sendMessage: (tabId, message, cb) => {
        if (message.type === "BENTO_SLACK_LOOK") { cb({ open: false, unread: null, busy: false, sized: true }); return; }
        if (message && message.type) slackSent.push(message.type);
        if (cb && !(slackAsleep && message.type === "BENTO_SLACK_BACKFILL")) cb({ ok: true });
      },
      reload: noop,
    },
  };
  const fetch = () => Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve({}) });
  const context = vm.createContext({ chrome, console, setTimeout: workerTimeout, clearTimeout, URL, TextEncoder, fetch });
  context.importScripts = (name) => {
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  };
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  context.batch = (...args) => handlers.forEach((fn) => fn(...args));
  return context;
}

test("syncInboxes(true): a full sweep pokes the Slack web-API backfill", async () => {
  const slackSent = [];
  const worker = loadSweepWorker(slackSent);
  await worker.syncInboxes(true);
  assert.ok(slackSent.includes("BENTO_SLACK_BACKFILL"), "a full sweep must poke the Slack backfill");
});

test("syncInboxes(true): a Slack tab that never answers doesn't hold up the next read", async () => {
  const slackSent = [];
  const worker = loadSweepWorker(slackSent, true);
  const gaveUp = new Promise((resolve) => { setTimeout(() => resolve("still waiting"), 5000).unref(); });
  assert.equal(await Promise.race([worker.syncInboxes(true).then(() => "done"), gaveUp]), "done");
  await worker.syncInboxes(true);
  assert.equal(slackSent.filter((type) => type === "BENTO_SLACK_BACKFILL").length, 2);
});

test("syncInboxes(false): a quick sweep leaves Slack alone", async () => {
  const slackSent = [];
  const worker = loadSweepWorker(slackSent);
  await worker.syncInboxes(false);
  assert.ok(!slackSent.includes("BENTO_SLACK_BACKFILL"), "a quick sweep must not poke the Slack backfill");
});

// A worker that only counts its quick inbox reads, on a clock the test moves. ``last`` is how long ago it read Gmail.
function loadReadingWorker(last) {
  const worker = loadSweepWorker([]);
  const clock = { now: 1e12, timers: [], reads: [] };
  // A real Date whose now() the test drives: the worker builds ISO stamps with new Date(ms) (a2985), so the
  // fake has to stay constructable, not a bare { now }.
  worker.Date = class extends Date { static now() { return clock.now; } };
  worker.chrome.storage.session.get = () => Promise.resolve({ bentoLastQuickSweep: 1e12 - last });
  worker.setTimeout = (fn, ms) => { const timer = { fn, at: clock.now + ms }; clock.timers.push(timer); return timer; };
  worker.clearTimeout = (timer) => { clock.timers = clock.timers.filter((t) => t !== timer); };
  worker.syncInboxes = async (full) => { clock.reads.push({ full, after: (clock.now - 1e12) / 1000 }); };
  clock.pass = (seconds) => {
    clock.now += seconds * 1000;
    const due = clock.timers.filter((t) => t.at <= clock.now);
    clock.timers = clock.timers.filter((t) => t.at > clock.now);
    due.forEach((t) => t.fn());
  };
  // A Gmail tab hands over a message Bento didn't have.
  clock.newMail = async () => {
    worker.bentoFetch = async () => ({ status: 200, ok: true, json: async () => ({ stored: 1, new: 1 }) });
    worker.batch({ type: "BENTO_BATCH", source: "gmail", messages: [{}] }, {}, () => undefined);
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { worker, clock };
}

test("new mail is read within 20 seconds of the last read of Gmail, a burst of it once (a2938)", async () => {
  const { clock } = loadReadingWorker(1000);
  await clock.newMail();
  await clock.newMail();
  for (let i = 0; i < 60; i += 1) clock.pass(1);
  assert.deepEqual(clock.reads, [{ full: false, after: 19 }]);
});

test("new mail brings a waiting Refresh forward, and a Refresh never puts new mail off (a2938)", async () => {
  const { worker, clock } = loadReadingWorker(1000);
  await worker.requestQuickSweep(60 * 1000); // a Refresh alone keeps to once a minute
  clock.pass(10);
  await clock.newMail();
  await worker.requestQuickSweep(60 * 1000);
  for (let i = 0; i < 80; i += 1) clock.pass(1);
  assert.deepEqual(clock.reads, [{ full: false, after: 19 }]);
});

test("mail that comes while Gmail is being read is read for afterwards, not forgotten (a2938)", async () => {
  const worker = loadSweepWorker([]);
  const asked = [];
  worker.requestQuickSweep = (floor) => { asked.push(floor); };
  const running = worker.syncInboxes(false);
  await worker.syncInboxes(false);
  await running;
  assert.deepEqual(asked, [20 * 1000]);
  await worker.syncInboxes(false);
  assert.equal(asked.length, 1, "nothing came meanwhile, so nothing more is read");
});

test("new mail a Gmail tab was told of is looked for until a read shows it, three reads at most (a2938)", async () => {
  const worker = loadSweepWorker([]);
  const asked = [];
  worker.requestQuickSweep = (floor) => { asked.push(floor); };
  const shown = [[], ["a1"], ["b2"], [], [], [], []]; // what each read in turn finds
  worker.tabsByAccount = async () => new Map([["me@example.com", 7]]);
  worker.postInbox = async () => undefined;
  worker.readListInTab = async (_tab, type) => (type === "BENTO_READ_INBOX" ? { ok: true, ids: shown.shift() } : { ok: false });
  const reads = async () => {
    for (let due = asked.length; due; due = asked.length) { asked.length = 0; await worker.syncInboxes(false); }
    return 7 - shown.length;
  };
  worker.batch({ type: "BENTO_NEW_MAIL", ids: ["a1"] });
  assert.deepEqual(asked, [20 * 1000]);
  assert.equal(await reads(), 2, "the first read was too early, the second showed it");
  worker.batch({ type: "BENTO_NEW_MAIL", ids: ["b2"] });
  assert.equal(await reads(), 3, "shown at once, so read once");
  worker.batch({ type: "BENTO_NEW_MAIL", ids: ["c3"] });
  assert.equal(await reads(), 6, "never shown: archived meanwhile, say");
});

// A worker whose send endpoints answer from `accounts` and `sendsByAccount`, records the results
// POSTed to /api/sends/report, and routes a Slack send to a fake Slack tab. Guards the drainSends
// routing: an account with no sender must fail explicitly, never fall through to the Slack
// composer (whose workspace guard rejects it with a misleading error) -- the a2807 Compose bug.
function loadSendsWorker(accounts, sendsByAccount, opts) {
  opts = opts || {};
  const noop = () => undefined;
  const listener = { addListener: noop };
  const reported = [];
  const slackSends = [];
  const chrome = {
    runtime: { onMessage: listener, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { get: noop, create: noop, onAlarm: listener },
    action: { onClicked: listener, setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    notifications: { create: noop },
    storage: { local: { get: noop, set: () => Promise.resolve() },
      session: { get: noop, set: () => Promise.resolve() } },
    scripting: { executeScript: (inj, cb) => cb && cb() },
    tabs: {
      query: (filter, cb) => cb(filter.url === "https://app.slack.com/*" ? (opts.slackTabs || []) : []),
      sendMessage: (tabId, message, cb) => {
        if (message.type === "BENTO_SEND_SLACK") { slackSends.push(message.draft); cb({ ok: true }); return; }
        cb(undefined);
      },
      reload: noop,
    },
  };
  const fetch = (url, fopts) => {
    const u = String(url);
    let body = {};
    if (u.indexOf("/api/sends/pending-accounts") >= 0) {
      body = { accounts: accounts };
    } else if (u.indexOf("/api/sends/pending") >= 0) {
      const acct = decodeURIComponent((u.split("account=")[1] || "").split("&")[0]);
      body = { sends: sendsByAccount[acct] || [] };
    } else if (u.indexOf("/api/sends/report") >= 0) {
      (JSON.parse(fopts.body).results || []).forEach((r) => reported.push(r));
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  };
  const context = vm.createContext({ chrome, console, setTimeout: workerTimeout, clearTimeout, URL, TextEncoder, fetch });
  context.importScripts = (name) =>
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  context.__reported = reported;
  context.__slackSends = slackSends;
  return context;
}

test("drainSends: a Messenger draft goes only to a tab that can reach the chat, and is held without one", async () => {
  const outcome = async (probes, draft = {}) => {
    const worker = loadSendsWorker(["messenger"], { messenger: [{ id: 8, source: "messenger", thread_id: "messenger:42", ...draft }] });
    const asked = [];
    worker.chrome.tabs.query = (filter, cb) => cb(String(filter.url).includes("messenger") ? Object.keys(probes).map((id) => ({ id: Number(id) })) : []);
    worker.chrome.tabs.sendMessage = (tabId, message, cb) => {
      if (message.type === "BENTO_MSGR_PROBE") { cb({ ok: true, openCid: "", rowCids: [], hasGrid: false, ...probes[tabId] }); return; }
      asked.push([tabId, message.type]);
      cb({ ok: true, error: "" });
    };
    await worker.drainSends();
    const [{ ok, retry }] = worker.__reported;
    return [asked, ok, retry];
  };
  const lists = { rowCids: ["41"], hasGrid: true };
  const sentTo = (tabId) => [[[tabId, "BENTO_SEND_MESSENGER"]], true, false];
  const held = [[], false, true];
  assert.deepEqual(await outcome({ 1: lists, 2: { rowCids: ["42"], hasGrid: true } }), sentTo(2), "the tab listing the chat");
  assert.deepEqual(await outcome({ 1: lists, 2: { ...lists, openCid: "42" } }), sentTo(2), "the tab showing the chat");
  assert.deepEqual(await outcome({ 1: { archived: true }, 2: lists }, { thread_id: "" }), sentTo(2), "a new message needs a chat list");
  assert.deepEqual(await outcome({ 1: { archived: true } }), held, "a tab on the Archived list");
  assert.deepEqual(await outcome({}), held, "no tab");
});

test("drainSends: an unknown source also fails explicitly, not through Slack", async () => {
  const worker = loadSendsWorker(["elsewhere"], { elsewhere: [{ id: 7, source: "elsewhere", account: "elsewhere" }] });
  await worker.drainSends();
  assert.equal(worker.__reported[0].ok, false);
  assert.equal(worker.__reported[0].error, "sending isn't supported for this account yet");
  assert.deepEqual(worker.__slackSends, []);
});

test("drainSends: a Slack draft still routes to the open Slack tab", async () => {
  const worker = loadSendsWorker(
    ["ws1"],
    { ws1: [{ id: 5, source: "slack", account: "ws1" }] },
    { slackTabs: [{ id: 9 }] },
  );
  await worker.drainSends();
  assert.equal(worker.__reported[0].id, 5);
  assert.equal(worker.__reported[0].ok, true);
  assert.equal(worker.__slackSends.length, 1); // the Slack composer was driven
});

test("drainSends: a send result carries its handed-out turn, and one without a turn omits the key (a2828)", async () => {
  const withTurn = loadSendsWorker(
    ["ws1"], { ws1: [{ id: 5, source: "slack", account: "ws1", turn: 4 }] }, { slackTabs: [{ id: 9 }] });
  await withTurn.drainSends();
  assert.equal(withTurn.__reported[0].turn, 4);
  const without = loadSendsWorker(
    ["ws1"], { ws1: [{ id: 6, source: "slack", account: "ws1" }] }, { slackTabs: [{ id: 9 }] });
  await without.drainSends();
  assert.equal("turn" in without.__reported[0], false);
});

// A worker with one Messenger tab. ``answers`` are the page's replies in turn: null is a page lost before it
// answered, and "typed" one lost after it said it was about to type.
function messengerSend(answers) {
  const heard = [];
  const seen = { asks: 0, injected: 0 };
  const noop = () => undefined;
  const listener = { addListener: noop };
  const chrome = {
    runtime: { onMessage: { addListener: (fn) => heard.push(fn) }, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { get: noop, create: noop, onAlarm: listener },
    action: { onClicked: listener },
    storage: { local: { get: noop, set: () => Promise.resolve() } },
    scripting: { executeScript: (what, done) => { seen.injected++; done(); } },
    tabs: { query: (filter, cb) => cb([]), reload: noop,
      sendMessage: (tabId, message, callback) => {
        if (message.type !== "BENTO_SEND_MESSENGER") return;
        const answer = answers[seen.asks++];
        if (answer !== "typed") { callback(answer || undefined); return; }
        let ok = false;
        heard.forEach((fn) => fn({ type: "BENTO_MSGR_TYPING", id: message.draft.id }, {}, (r) => { ok = r.ok; }));
        assert.equal(ok, true);
        callback(undefined);
      } },
  };
  const context = vm.createContext({ chrome, console, setTimeout: noop, clearTimeout, setInterval: noop, URL, fetch: noop });
  context.importScripts = (name) => vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  return context.sendMessengerDraft(1, { id: 7 }).then((r) => ({ ...r, ...seen }));
}

test("sendMessengerDraft: a page lost before typing is asked once more, then the draft waits", async () => {
  const again = await messengerSend([null, { ok: true, error: "" }]);
  assert.deepEqual([again.ok, again.asks, again.injected], [true, 2, 1]);
  const lost = await messengerSend([null, null]);
  assert.deepEqual([lost.ok, lost.retry, lost.asks], [false, true, 2]);
});

test("sendMessengerDraft: once the words may have gone, it is never sent again on its own", async () => {
  for (const answers of [["typed"], [null, "typed"]]) {
    const outcome = await messengerSend(answers);
    assert.equal(outcome.asks, answers.length);
    assert.deepEqual([outcome.ok, !!outcome.retry, outcome.maybe_sent], [false, false, true]);
    assert.match(outcome.error, /check it before sending again/);
  }
  const unsure = await messengerSend([{ ok: false, maybe_sent: true, error: "check Messenger before retrying" }]);
  assert.deepEqual([unsure.ok, unsure.retry, unsure.maybe_sent, unsure.asks], [false, false, true, 1]);
});

test("sendMessengerDraft: the page's own wait or failure is passed on", async () => {
  const held = await messengerSend([{ ok: false, retry: true, error: "waiting" }]);
  assert.deepEqual([held.ok, held.retry, held.error, held.asks], [false, true, "waiting", 1]);
  assert.ok(!held.maybe_sent);
});

test("an unarchive goes to the tab already on the Archived list, and is asked again when the page load loses it", async () => {
  const { worker, reports } = loadApplyWorker([{ id: 5, action: "unarchive", thread_id: "messenger:42" }]);
  const probes = { 1: { ok: true, rowCids: ["41"], hasGrid: true }, 2: { ok: true, rowCids: [], hasGrid: false, archived: true } };
  const asked = [];
  const injected = [];
  const query = worker.chrome.tabs.query;
  worker.chrome.tabs.query = (filter, cb) => (String(filter.url).includes("messenger") ? cb([{ id: 1 }, { id: 2 }]) : query(filter, cb));
  worker.chrome.tabs.sendMessage = (tabId, message, cb) => {
    if (message.type === "BENTO_MSGR_PROBE") { cb(probes[tabId]); return; }
    if (message.type !== "BENTO_APPLY_ACTIONS") { cb(); return; }
    asked.push(tabId);
    cb(asked.length === 1 ? undefined : { results: [{ id: 5, ok: true, retry: false, error: "" }] });
  };
  worker.chrome.runtime.getManifest = () => ({ version: "1", content_scripts: [{ matches: ["https://messages.google.com/*"], js: [] }] });
  worker.chrome.scripting = { executeScript: (what, cb) => { if (probes[what.target.tabId]) injected.push(what.target.tabId); cb(); } };
  await worker.drainMessengerActions("messenger");
  assert.deepEqual([asked, injected], [[2, 2], [2]]);
  assert.deepEqual(plain(reports), [[{ id: 5, ok: true, retry: false, error: "" }]]);
});

test("a delete checking the archived copy goes to the /archived/ tab for that chat, and is re-asked after the page load (a2916)", async () => {
  const { worker, reports } = loadApplyWorker([{ id: 7, action: "delete", thread_id: "messenger:42" }]);
  // Tab 1 holds the Chats grid; tab 2 is already on /archived/, driven there by Bento for chat 42 (navCid).
  const probes = { 1: { ok: true, rowCids: ["41"], hasGrid: true }, 2: { ok: true, rowCids: [], hasGrid: false, archived: true, navCid: "42" } };
  const asked = [];
  const injected = [];
  const query = worker.chrome.tabs.query;
  worker.chrome.tabs.query = (filter, cb) => (String(filter.url).includes("messenger") ? cb([{ id: 1 }, { id: 2 }]) : query(filter, cb));
  worker.chrome.tabs.sendMessage = (tabId, message, cb) => {
    if (message.type === "BENTO_MSGR_PROBE") { cb(probes[tabId]); return; }
    if (message.type !== "BENTO_APPLY_ACTIONS") { cb(); return; }
    asked.push(tabId);
    cb(asked.length === 1 ? undefined : { results: [{ id: 7, ok: true, retry: false, error: "" }] });
  };
  worker.chrome.runtime.getManifest = () => ({ version: "1", content_scripts: [{ matches: ["https://messages.google.com/*"], js: [] }] });
  worker.chrome.scripting = { executeScript: (what, cb) => { if (probes[what.target.tabId]) injected.push(what.target.tabId); cb(); } };
  await worker.drainMessengerActions("messenger");
  assert.deepEqual([asked, injected], [[2, 2], [2]]); // routed to the /archived/ tab (2), re-asked there after the reload
  assert.deepEqual(plain(reports), [[{ id: 7, ok: true, retry: false, error: "" }]]);
});

test("a fresh delete goes to a Chats-grid tab, not a tab merely parked on /archived/ for another chat (a2916)", async () => {
  const { worker, reports } = loadApplyWorker([{ id: 8, action: "delete", thread_id: "messenger:42" }]);
  // Tab 2 is on /archived/ but for chat 99, not 42: a fresh delete of 42 must go to the Chats-grid tab (1).
  const probes = { 1: { ok: true, rowCids: ["42"], hasGrid: true }, 2: { ok: true, rowCids: [], hasGrid: false, archived: true, navCid: "99" } };
  const asked = [];
  const query = worker.chrome.tabs.query;
  worker.chrome.tabs.query = (filter, cb) => (String(filter.url).includes("messenger") ? cb([{ id: 1 }, { id: 2 }]) : query(filter, cb));
  worker.chrome.tabs.sendMessage = (tabId, message, cb) => {
    if (message.type === "BENTO_MSGR_PROBE") { cb(probes[tabId]); return; }
    if (message.type !== "BENTO_APPLY_ACTIONS") { cb(); return; }
    asked.push(tabId);
    cb({ results: [{ id: 8, ok: true, retry: false, error: "" }] });
  };
  worker.chrome.runtime.getManifest = () => ({ version: "1", content_scripts: [{ matches: ["https://messages.google.com/*"], js: [] }] });
  worker.chrome.scripting = { executeScript: (what, cb) => cb() };
  await worker.drainMessengerActions("messenger");
  assert.deepEqual(asked, [1]); // the grid tab, which checks the Chats list first
  assert.deepEqual(plain(reports), [[{ id: 8, ok: true, retry: false, error: "" }]]);
});

test("a reaction goes to the tab showing the chat, waits without one, and is never sent twice when the tab goes quiet", async () => {
  const react = { id: 6, action: "react", thread_id: "messenger:42", source_message_id: "M42_a", emoji: "\u{1F44D}", dry_run: false, remove: false };
  const outcome = async (probe, answer) => {
    const { worker, reports } = loadApplyWorker([react]);
    const asked = [];
    worker.chrome.tabs.query = (filter, cb) => cb(String(filter.url).includes("messenger") ? [{ id: 1 }, { id: 2 }] : []);
    worker.chrome.tabs.sendMessage = (tabId, message, cb) => {
      if (message.type === "BENTO_PING") { cb({ ok: true }); return; } // the worker's own start-up check
      if (message.type === "BENTO_MSGR_PROBE") { cb(probe && { ok: true, openCid: tabId === 2 ? "42" : "", ...probe }); return; }
      if (message.type === "BENTO_REACT_MESSENGER") asked.push([tabId, plain(message.react)]);
      cb(answer);
    };
    await worker.drainMessengerActions("messenger");
    return [asked, plain(reports)[0][0]];
  };
  const { id, action, ...sent } = react;
  assert.equal(action, "react");
  assert.deepEqual(await outcome({ rowCids: ["42"], hasGrid: true }, { ok: true, error: "" }), [[[2, sent]], { id, ok: true, retry: false, error: "" }]);
  const quiet = await outcome({ rowCids: ["42"], hasGrid: true }, undefined);
  assert.deepEqual([quiet[0].length, quiet[1].ok, !!quiet[1].retry], [1, false, false]);
  const none = await outcome(undefined, undefined);
  assert.deepEqual([none[0], none[1].ok, none[1].retry], [[], false, true]);
});

test("a Gmail reaction asks the Gmail page, by its own ids, and is held when the page doesn't answer (a2902)", async () => {
  // As /api/actions/pending hands it out (test_gmail_react_is_handed_out_as_gmails in test_messenger_actions.py).
  const react = { id: 8, turn: 1, action: "react", source: "gmail", thread_id: "gmail:19c0000000000001",
    source_message_id: "19c0000000000002", emoji: "\u{1F389}", remove: false, gmail_id: "msg-a:r42" };
  const outcome = async (answer) => {
    const { worker, reports } = loadApplyWorker([react]);
    const asked = [];
    worker.chrome.tabs.sendMessage = (tabId, message, cb) => {
      if (message.type === "BENTO_PING") { cb({ ok: true }); return; } // the worker's own start-up check
      asked.push([tabId, plain(message)]);
      cb(message.type === "BENTO_GMAIL_REACT" ? answer : undefined); // the Gmail page knows no other reaction
    };
    await worker.applyForAccount(5, "you@example.com");
    const [{ ok, retry }] = plain(reports)[0];
    return { asked, ok, retry };
  };
  const landed = await outcome({ ok: true, retry: false, error: "" });
  assert.deepEqual([landed.ok, landed.asked.length, landed.asked[0][0]], [true, 1, 5]);
  const { type, react: sent } = landed.asked[0][1];
  assert.equal(type, "BENTO_GMAIL_REACT");
  assert.deepEqual([sent.thread_id, sent.source_message_id, sent.emoji, sent.gmail_id],
    ["19c0000000000001", "19c0000000000002", "\u{1F389}", "msg-a:r42"]);
  const quiet = await outcome(undefined);
  assert.deepEqual([quiet.ok, quiet.retry], [false, true]);
});

test("a Gmail reaction nothing was heard of may have landed, unless no page was there to take it (a2926)", async () => {
  const react = { id: 8, turn: 1, action: "react", source: "gmail", thread_id: "gmail:19c1", source_message_id: "19c2", emoji: "\u{1F389}", gmail_id: "msg-a:r42" };
  const outcome = async (answer, lastError, action = react) => {
    const worker = loadWorker([], {});
    worker.chrome.tabs.sendMessage = (_tab, _message, cb) => {
      worker.chrome.runtime.lastError = lastError;
      cb(answer);
      worker.chrome.runtime.lastError = undefined;
    };
    const [r] = plain(await worker.sendReact(5, action));
    return [r.ok, r.retry, r.maybe_sent === true];
  };
  const reloaded = { message: "The message port closed before a response was received." };
  const nobody = { message: "Could not establish connection. Receiving end does not exist." };
  assert.deepEqual(await outcome(undefined, reloaded), [false, true, true]);
  assert.deepEqual(await outcome(undefined, undefined), [false, true, true]);
  assert.deepEqual(await outcome(undefined, nobody), [false, true, false]);
  assert.deepEqual(await outcome({ ok: false, retry: true, maybe_sent: true }), [false, true, true]);
  assert.deepEqual(await outcome({ ok: false, retry: true, maybe_sent: false }), [false, true, false]);
  assert.deepEqual(await outcome(undefined, reloaded, { ...react, source: "messages" }), [false, true, false]); // that page looks first
  const slow = loadWorker([], {});
  slow.chrome.tabs.sendMessage = () => undefined;
  slow.setTimeout = (fn) => { setImmediate(fn); return 0; };
  assert.equal((await slow.sendReact(5, react))[0].maybe_sent, true);
});

// Drive learnLabelIds with a fake server and a fake Gmail tab; returns what was asked and posted.
async function learnLabels(toLearn, tabAnswer) {
  const worker = loadWorkerRecording([]);
  const seen = { posts: [], asked: null, diag: {} };
  worker.bentoFetch = (url, opts) => {
    if (url.startsWith("/api/gmail-labels/ids")) seen.posts.push(JSON.parse(opts.body));
    if (url === "/api/diag") { const { type, ...fields } = JSON.parse(opts.body); seen.diag[type] = fields; }
    const body = url.startsWith("/api/gmail-labels/to-learn") ? toLearn : { recorded: 1 };
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  };
  worker.chrome.tabs.sendMessage = (tabId, message, callback) => { seen.asked = message; callback(tabAnswer); };
  await worker.learnLabelIds("you@example.com", 1);
  return seen;
}

test("learnLabelIds: every id the tab saw is posted, not only the few the server asked about", async () => {
  const seen = await learnLabels({ paths: ["Empty"], known: { Known: "^x_1" } },
    { ids: { Empty: "^x_2", "Customers/Acme": "^x_3", Known: "^x_1" } });
  assert.deepEqual([...seen.asked.paths], ["Empty"]);
  // An id Bento already holds is not sent again.
  assert.deepEqual(seen.posts, [{ account: "you@example.com",
    label_ids: { Empty: "^x_2", "Customers/Acme": "^x_3" } }]);
});

test("learnLabelIds: an id Bento learned wrongly is corrected even with nothing left to learn", async () => {
  const seen = await learnLabels({ paths: [], known: { Travel: "^x_1" } }, { ids: { Travel: "^x_8" } });
  assert.deepEqual(seen.posts.map((p) => p.label_ids), [{ Travel: "^x_8" }]);
});

test("learnLabelIds: the tab's counts reach the worker's diagnostic, and no answer reads as zeros", async () => {
  const answer = { ids: { Empty: "^x_2", Known: "^x_1" }, observer: { responses: 3, bytes: 120, xIds: 4, pairs: 2 } };
  const { diag } = await learnLabels({ paths: ["Empty"], known: { Known: "^x_1" } }, answer);
  assert.deepEqual(diag["gmail-labels-observer"],
    { account: "you@example.com", responses: 3, bytes: 120, xIds: 4, extracted: 2, posted: 1, accepted: 1 });
  const silent = await learnLabels({ paths: ["Empty"], known: {} }, undefined);
  assert.deepEqual(silent.diag["gmail-labels-observer"],
    { account: "you@example.com", responses: 0, bytes: 0, xIds: 0, extracted: 0, posted: 0, accepted: 0 });
});

test("learnLabelIds: a tab that knows nothing new posts nothing", async () => {
  assert.deepEqual((await learnLabels({ paths: ["Empty"], known: { A: "^x_1" } }, { ids: { A: "^x_1" } })).posts, []);
  assert.deepEqual((await learnLabels({ paths: ["Empty"], known: {} }, undefined)).posts, []);
});

const MARK = { id: 9, account: "E0GRID01", thread_id: "slack:D0ABC123" };

// Four Slack tabs: one asleep, one Scott is using, one idle elsewhere, one idle on the conversation.
const FOUR_TABS = [1, 2, 3, 4].map((id) => ({ id, url: "https://app.slack.com/client/E0GRID01/" + (id === 4 ? "D0ABC123" : "C0AAA") }));
const fourTabs = (drove) => (m, reply, _worker, id) => {
  if (id === 1) return;
  if (m.type === "BENTO_SLACK_LOOK") reply({ ...LOOK, open: id === 4, busy: id === 2 });
  else if (!/_(CANCEL_SLACK|LIGHT)$/.test(m.type)) { drove.push(id); reply({ ok: true }); }
};

test("a Slack tab that is asleep or in use never blocks one that is free", async () => {
  const using = async (tabs, run) => {
    const drove = [];
    const { worker } = slackSendWorker({ tabs: tabs.map((t) => Object.assign({}, t)), answer: fourTabs(drove) });
    assert.equal((await run(worker)).ok, true);
    await settle();
    return drove;
  };
  const send = (worker) => worker.sendSlackDraft(SLACK_DM);
  // The one already on the conversation first, so nothing has to move; else any idle one.
  assert.deepEqual(await using(FOUR_TABS, send), [4]);
  assert.deepEqual(await using(FOUR_TABS.slice(0, 3), send), [3]);
});

test("sendSlackDraft: waits while Scott is using Slack, and looks again soon (a2829), but not for a read (a2964)", async () => {
  const at = (conv) => [{ id: 7, url: "https://app.slack.com/client/E0GRID01/" + conv }];
  const send = async (look, draft, conv) => {
    let drains = 0;
    const { worker, log } = slackSendWorker({ tabs: at(conv || "C0ELSEWHERE"), answer: (m, reply) => {
      if (m.type === "BENTO_SLACK_LOOK") reply({ ...LOOK, ...look });
      if (m.inPage && look.stuck) reply({ ok: false, unopened: true, error: "nothing was sent" }); // a hidden tab, or nothing to click
      else sendOk(m, reply);
    } });
    worker.drainSends = () => { drains += 1; };
    const sent = await worker.sendSlackDraft(draft);
    const moved = log.navs.length;
    await settle();
    return [sent.ok, sent.retry, sent.error, log.sent.length, moved, log.diags[0].hold, drains];
  };
  const inUse = [false, true, "Slack is in use", 0, 0, 3, 1];
  assert.deepEqual(await send({ busy: true }, SLACK_DM), inUse);
  assert.deepEqual(await send({ busy: true, open: true }, SLACK_DM, "D0ABC123"), inUse);
  // A full read can take minutes. The page that loads next takes it up again, so a message loads its address at once.
  const loaded = [true, false, "", 2, 1, undefined, 0];
  assert.deepEqual(await send({ reading: true, stuck: true }, SLACK_DM), loaded);
  assert.deepEqual(await send({ reading: true, stuck: true }, SLACK_THREAD), loaded);
  const through = [true, false, "", 1, 0, undefined, 0]; // the page opens it as it stands, or is already there
  assert.deepEqual(await send({ reading: true }, SLACK_DM), through);
  assert.deepEqual(await send({ reading: true, open: true }, SLACK_DM, "D0ABC123"), through);
  // Nor does a thread reply wait for one: the page opens the thread as it stands (a2955).
  assert.deepEqual(await send({ reading: true, open: true }, SLACK_THREAD, "C0CHAN99"), through);
  assert.deepEqual(await send({ reading: true }, SLACK_THREAD), through);
});

test("sendSlackDraft: what the page says of a send is passed on, whether it waits or may have gone out (a2829)", async () => {
  const outcome = async (said) => {
    const { worker } = slackSendWorker({ answer: (m, reply) => { if (m.type === "BENTO_SEND_SLACK") reply(said); } });
    worker.drainSends = () => undefined;
    const { ok, retry, maybe_sent: maybe } = await worker.sendSlackDraft(SLACK_DM);
    return [ok, retry, maybe];
  };
  assert.deepEqual(await outcome({ ok: false, retry: true, error: "Slack is in use" }), [false, true, undefined]);
  assert.deepEqual(await outcome({ ok: false, maybe_sent: true, error: "check Slack before retrying" }), [false, false, true]);
  assert.deepEqual(await outcome({ ok: false, error: "nothing was sent" }), [false, false, undefined]);
  assert.deepEqual(await outcome(undefined), [false, false, true]); // it took the draft and went quiet
});

test("a Slack tab Scott has started using where Bento took it is not pulled away again (a2829)", async () => {
  let there = false;
  const { worker, log } = slackSendWorker({ answer: (m, reply) => {
    if (m.type === "BENTO_SLACK_LOOK") reply({ ...LOOK, open: there, busy: there });
    if (m.type === "BENTO_SEND_SLACK" && m.inPage) reply({ ok: false, unopened: true, error: "nothing was sent" });
    else if (m.type === "BENTO_SEND_SLACK") { there = true; reply({ ok: true }); }
  } });
  assert.equal((await worker.sendSlackDraft(SLACK_DM)).ok, true);
  await settle();
  assert.deepEqual(log.navs.map((u) => u.replace(/.*E0GRID01\//, "")), ["D0ABC123"]);
});

test("a Slack tab without scripts is given all of them, the reader too, when it is asked to scrape (a2829)", async () => {
  const { worker } = slackSendWorker({ answer: () => undefined });
  const put = [];
  worker.chrome.scripting.executeScript = (what) => put.push(plain(what.files));
  worker.chrome.tabs.sendMessage = (_id, _message, cb) => {
    worker.chrome.runtime.lastError = { message: "Receiving end does not exist." };
    cb();
    worker.chrome.runtime.lastError = undefined;
  };
  worker.requestScrape(true); // by hand, so LinkedIn's history walk isn't started too
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));
  assert.deepEqual(put, [manifest.content_scripts.find((c) => c.matches[0].includes("slack")).js]);
});

test("requestScrape maps each open tab to its driver and injects that driver's scripts (a2848)", () => {
  // The worker-level dispatch: a scrape poke to a scriptless tab of any source re-injects exactly the
  // scripts the driver table names for that source -- the integration the driver-table unit tests don't
  // cover. Each tab's URL is this file's shared TAB_URLS fixture, independent of the driver's own match
  // pattern (so a wrong match host is still caught) and adding no hostname of its own (constitution P4).
  const ids = Object.keys(BENTO_DRIVERS);
  const tabs = ids.map((on, i) => ({ id: i + 1, on, url: TAB_URLS[on] }));
  const { worker } = tabWorker(tabs);
  const put = {};
  worker.chrome.scripting.executeScript = (what) => { put[what.target.tabId] = plain(what.files); };
  worker.chrome.tabs.sendMessage = (_id, _message, cb) => { // no content script yet: injection must follow
    worker.chrome.runtime.lastError = { message: "Receiving end does not exist." };
    if (cb) cb();
    worker.chrome.runtime.lastError = undefined;
  };
  worker.requestScrape(true);
  tabs.forEach((tab) => assert.deepEqual(put[tab.id], BENTO_DRIVERS[tab.on].scripts, tab.on));
});

// drainSearches no longer awaits the per-account search chains (a2973): it hands each query to a turn of its
// own and returns. So after the drain, pump the async queue until the expected reports have posted.
const drainedReports = async (reports, n = 1) => { for (let i = 0; i < 300 && reports.length < n; i++) await settle(); };

test("a search a busy tab hasn't run yet is asked for again, never reported as nothing found (a2916)", async () => {
  const worker = loadWorker([{ id: 7 }], { 7: { account: "scott@example.com", session: true } });
  const reports = [];
  let asked = 0;
  worker.chrome.tabs.sendMessage = (id, message, cb) => {
    if (message.type === "BENTO_WHOAMI") return cb({ account: "scott@example.com", session: true });
    if (message.type === "BENTO_SEARCH") return cb(++asked < 3 ? { rows: [], error: "busy" } : { rows: [{ source_message_id: "m1" }] });
    return cb && cb();
  };
  worker.bentoFetch = async (path, opts) => {
    if (path.startsWith("/api/search/pending-accounts")) return { ok: true, json: async () => ({ accounts: ["scott@example.com"] }) };
    if (path.startsWith("/api/search/pending")) return { ok: true, json: async () => ({ searches: [{ query: "quarterly plan" }] }) };
    if (path.startsWith("/api/search/report")) reports.push(JSON.parse(opts.body).found);
    return { ok: true, json: async () => ({}) };
  };
  await worker.drainSearches();
  await drainedReports(reports, 1);
  assert.deepEqual([asked, reports], [3, [1]]);
});

test("a tab still busy past the retry limit reports asked:false, while a search that ran carries no key (a2923)", async () => {
  // Two Gmail accounts, one tab each: scott@'s tab never stops being busy (clock crawls past the 2-min limit
  // so the retry loop gives up), boss@'s tab runs and finds nothing. The give-up report must say asked:false,
  // not an honest-looking 0; the ordinary "ran, found nothing" report must stay byte-for-byte as before (no key).
  const worker = loadWorker(
    [{ id: 7 }, { id: 8 }],
    { 7: { account: "scott@example.com", session: true }, 8: { account: "boss@example.com", session: true } }
  );
  let clock = 0;
  // Drive the worker's wall clock so the busy loop can reach its limit; stays constructable because the worker
  // stamps observed_at/sent_at with new Date(ms) (a2985).
  worker.Date = class extends Date { static now() { return clock; } };
  const reports = [];
  let busyAsks = 0;
  worker.chrome.tabs.sendMessage = (id, message, cb) => {
    if (message.type === "BENTO_WHOAMI") {
      return cb(id === 7 ? { account: "scott@example.com", session: true } : { account: "boss@example.com", session: true });
    }
    if (message.type === "BENTO_SEARCH") {
      if (id === 7) { clock += 61000; busyAsks += 1; return cb({ rows: [], error: "busy" }); } // always busy
      return cb({ rows: [] }); // boss@: ran, found nothing
    }
    return cb && cb();
  };
  worker.bentoFetch = async (path, opts) => {
    if (path.startsWith("/api/search/pending-accounts")) {
      return { ok: true, json: async () => ({ accounts: ["scott@example.com", "boss@example.com"] }) };
    }
    if (path.startsWith("/api/search/pending")) return { ok: true, json: async () => ({ searches: [{ query: "quarterly plan" }] }) };
    if (path.startsWith("/api/search/report")) reports.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({}) };
  };
  await worker.drainSearches();
  await drainedReports(reports, 2);
  const byAccount = Object.fromEntries(reports.map((r) => [r.account, r]));
  assert.ok(busyAsks >= 2, "the busy tab is re-asked before the worker gives up"); // not taken at face value
  assert.equal(byAccount["scott@example.com"].found, 0);
  assert.equal(byAccount["scott@example.com"].done, true);
  assert.deepEqual([byAccount["scott@example.com"].asked, byAccount["scott@example.com"].reason], [false, "busy"]); // never ran -> say so
  assert.equal(byAccount["boss@example.com"].found, 0);
  assert.equal(byAccount["boss@example.com"].done, true);
  assert.ok(!("asked" in byAccount["boss@example.com"]), "a search that ran carries no new key"); // old servers read this
});

test("drainSearches runs a Gmail account's phrase search in its tab and ingests the hits (a2848 S19)", async () => {
  const worker = loadWorker([{ id: 7 }], { 7: { account: "scott@example.com", session: true } });
  const posted = [];
  const reports = [];
  worker.chrome.tabs.sendMessage = (id, message, cb) => {
    if (message.type === "BENTO_WHOAMI") return cb({ account: "scott@example.com", session: true });
    if (message.type === "BENTO_SEARCH") return cb({ rows: [{ source_message_id: "m1" }, { source_message_id: "m2" }] });
    return cb && cb();
  };
  worker.bentoFetch = async (path, opts) => {
    if (path.startsWith("/api/search/pending-accounts")) return { ok: true, json: async () => ({ accounts: ["scott@example.com"] }) };
    if (path.startsWith("/api/search/pending")) return { ok: true, json: async () => ({ searches: [{ query: "quarterly plan" }] }) };
    if (path.startsWith("/api/ingest")) { posted.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({}) }; }
    if (path.startsWith("/api/search/report")) { reports.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({}) }; }
    return { ok: true, json: async () => ({}) };
  };
  await worker.drainSearches();
  await drainedReports(reports, 1);
  assert.equal(posted.length, 1);
  assert.deepEqual(
    [posted[0].account, posted[0].source, posted[0].view, posted[0].messages.length],
    ["scott@example.com", "gmail", "search", 2] // ingested as a normal batch, under the search view
  );
  assert.deepEqual([reports[0].account, reports[0].found, reports[0].done], ["scott@example.com", 2, true]);
});

test("drainSearches: a search that throws mid-run (a failed ingest) still reports settled, never left spinning (pre-review item 5)", async () => {
  const worker = loadWorker([{ id: 7 }], { 7: { account: "scott@example.com", session: true } });
  const reports = [];
  worker.chrome.tabs.sendMessage = (id, message, cb) => {
    if (message.type === "BENTO_WHOAMI") return cb({ account: "scott@example.com", session: true });
    if (message.type === "BENTO_SEARCH") return cb({ rows: [{ source_message_id: "m1" }] }); // a hit, so postRows runs
    return cb && cb();
  };
  worker.bentoFetch = async (path, opts) => {
    if (path.startsWith("/api/search/pending-accounts")) return { ok: true, json: async () => ({ accounts: ["scott@example.com"] }) };
    if (path.startsWith("/api/search/pending")) return { ok: true, json: async () => ({ searches: [{ query: "quarterly plan" }] }) };
    if (path.startsWith("/api/ingest")) throw new Error("offline"); // the network blips while posting the hits
    if (path.startsWith("/api/search/report")) { reports.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({}) }; }
    return { ok: true, json: async () => ({}) };
  };
  await worker.drainSearches();
  await drainedReports(reports, 1);
  // The chip settles as a failed attempt -- never an honest-looking "0 found", never left spinning "searching".
  assert.deepEqual(
    [reports[0].account, reports[0].done, reports[0].asked, reports[0].reason],
    ["scott@example.com", true, false, "failed"]
  );
});

test("drainSearches runs a Slack workspace's phrase search in its tab and ingests the hits (a2848 S19)", async () => {
  // Slack uses a different tab resolver and a URL-shaped account than Gmail, so cover its route too.
  const account = "https://app.slack.com/client/T0ACME/";
  const worker = loadWorker([{ id: 9, url: account + "C123" }], {});
  const posted = [];
  const reports = [];
  let searchedTab;
  worker.chrome.tabs.sendMessage = (id, message, cb) => {
    if (message.type === "BENTO_SEARCH") { searchedTab = id; return cb({ rows: [{ source_message_id: "s1" }] }); }
    return cb && cb();
  };
  worker.bentoFetch = async (path, opts) => {
    if (path.startsWith("/api/search/pending-accounts")) return { ok: true, json: async () => ({ accounts: [account] }) };
    if (path.startsWith("/api/search/pending")) return { ok: true, json: async () => ({ searches: [{ query: "budget" }] }) };
    if (path.startsWith("/api/ingest")) { posted.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({}) }; }
    if (path.startsWith("/api/search/report")) { reports.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({}) }; }
    return { ok: true, json: async () => ({}) };
  };
  await worker.drainSearches();
  await drainedReports(reports, 1);
  assert.equal(posted.length, 1);
  assert.deepEqual(
    [posted[0].account, posted[0].source, posted[0].view, posted[0].messages.length],
    [account, "slack", "search", 1] // the Slack tab ran it; ingested under the search view with the slack source
  );
  assert.equal(searchedTab, 9); // the search went to the Slack tab, not some other
  assert.deepEqual([reports[0].account, reports[0].found, reports[0].done], [account, 1, true]);
});

// One phrase search of scott@'s mailbox; ``reply`` is the tab's answer to it (null: it never gives one).
async function searchReport(tabs, reply) {
  const worker = loadWorker(tabs, { 7: { account: "scott@example.com", session: true } });
  const realWithin = worker.within;
  worker.within = (ms, otherwise, start) => realWithin(Math.min(ms, 50), otherwise, start); // a silent tab, without the minute's wait
  const reports = [];
  worker.chrome.tabs.sendMessage = (id, message, cb) => {
    if (message.type === "BENTO_WHOAMI") return cb({ account: "scott@example.com", session: true });
    if (message.type === "BENTO_SEARCH" && reply) return cb(reply);
  };
  worker.bentoFetch = async (path, opts) => {
    if (path.startsWith("/api/search/pending-accounts")) return { ok: true, json: async () => ({ accounts: ["scott@example.com"] }) };
    if (path.startsWith("/api/search/pending")) return { ok: true, json: async () => ({ searches: [{ query: "quarterly plan" }] }) };
    if (path.startsWith("/api/search/report")) reports.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({}) };
  };
  await worker.drainSearches();
  await drainedReports(reports, 1);
  assert.equal(reports.length, 1);
  return reports[0];
}

test("a search that never ran says why, never an honest-looking 0 found (a2927)", async () => {
  const unsearched = { account: "scott@example.com", query: "quarterly plan", found: 0, done: true, asked: false };
  const open = [{ id: 7 }];
  assert.deepEqual(await searchReport([], null), { ...unsearched, reason: "no_tab" });
  assert.deepEqual(await searchReport(open, null), { ...unsearched, reason: "no_answer" });
  // The page's own words name its parts, not the reason Scott needs: only the fixed word leaves the worker.
  assert.deepEqual(await searchReport(open, { rows: [], error: "no search box" }), { ...unsearched, reason: "failed" });
});

test("a search that ran carries no reason: nothing found, or hits alongside an error (a2927)", async () => {
  const ran = { account: "scott@example.com", query: "quarterly plan", done: true };
  assert.deepEqual(await searchReport([{ id: 7 }], { rows: [], error: "" }), { ...ran, found: 0 });
  assert.deepEqual(await searchReport([{ id: 7 }], { rows: [{ source_message_id: "m1" }], error: "stopped short" }), { ...ran, found: 1 });
});

test("drainSearches reports an account with no open tab, touching no tab and ingesting nothing (a2848 S19)", async () => {
  const worker = loadWorker([], {});
  const reports = [];
  let messaged = 0;
  worker.chrome.tabs.sendMessage = (_id, _message, cb) => { messaged += 1; return cb && cb(); };
  worker.bentoFetch = async (path, opts) => {
    if (path.startsWith("/api/search/pending-accounts")) return { ok: true, json: async () => ({ accounts: ["messenger"] }) };
    if (path.startsWith("/api/search/pending")) return { ok: true, json: async () => ({ searches: [{ query: "dinner plans" }] }) };
    if (path.startsWith("/api/ingest")) return assert.fail("a source that wasn't searched must not ingest");
    if (path.startsWith("/api/search/report")) { reports.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({}) }; }
    return { ok: true, json: async () => ({}) };
  };
  await worker.drainSearches();
  await drainedReports(reports, 1);
  assert.deepEqual([reports[0].account, reports[0].asked, reports[0].reason], ["messenger", false, "no_tab"]);
  assert.equal(messaged, 0);
});

test("Slack change: a tab open since before an update gets its script back", async () => {
  const marks = [];
  let looks = 0;
  const { worker, log } = slackSendWorker({ answer: (m, reply, w) => {
    if (m.type === "BENTO_SLACK_LOOK" && ++looks === 1) {
      w.chrome.runtime.lastError = { message: "Could not establish connection. Receiving end does not exist." };
      reply();
      w.chrome.runtime.lastError = undefined;
    } else if (m.type === "BENTO_SLACK_LOOK") reply(LOOK);
    else { marks.push(m.type); reply({ ok: true }); }
  } });
  assert.equal((await worker.changeInSlack({ ...MARK, action: "unread" })).ok, true);
  assert.deepEqual([log.injected, marks], [1, ["BENTO_SLACK_MARK"]]);
});

// Bento's end of the action queue: ``queue`` is what waits for Slack, reactions (only) and the rest (none), and
// ``others`` the other accounts with something waiting. Returns the results reported, as they come.
function slackQueue(worker, queue, others = []) {
  const reports = [];
  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  worker.bentoFetch = async (path, opts) => {
    if (path === "/api/actions/pending-accounts") return json({ accounts: [...others, "E0GRID01"], slack_reacts: queue.only.length ? ["E0GRID01"] : [] });
    if (path.startsWith("/api/actions/pending?")) return json({ actions: queue[new URLSearchParams(path.split("?")[1]).get("reacts")].splice(0) });
    if (path === "/api/actions/report") reports.push(...JSON.parse(opts.body).results);
    return json({});
  };
  return reports;
}
async function reported(reports, count) {
  for (let n = 0; n < 50 && reports.length < count; n++) await settle();
  return reports.map((r) => [r.id, r.ok, r.turn]).sort((a, b) => a[0] - b[0]);
}

test("Slack marks and archives go out while another service's queue is stuck, and are never handed to Gmail (a2908)", async () => {
  const asked = [];
  const { worker } = slackSendWorker({ answer: (m, reply) => {
    if (m.type === "BENTO_SLACK_LOOK") reply(LOOK);
    else { asked.push(m.type); reply({ ok: true }); }
  } });
  const reports = slackQueue(worker, { only: [], none: [{ ...MARK, action: "unread", turn: 1 }, { ...MARK, id: 10, action: "archive", turn: 2 }] },
    ["you@example.com"]);
  worker.tabsByAccount = () => new Promise(() => {}); // Gmail's tabs never answer
  worker.drainActions();
  assert.deepEqual(await reported(reports, 2), [[9, true, 1], [10, true, 2]]);
  assert.deepEqual(asked, ["BENTO_SLACK_MARK", "BENTO_SLACK_ARCHIVE"]);
});

test("Slack actions are left in Bento's queue, not fetched, while no Slack tab is open (a2908)", async () => {
  const { worker } = slackSendWorker({ tabs: [], answer: () => {} });
  const queue = { only: [{ ...REACT, turn: 1 }], none: [{ ...MARK, action: "read", turn: 1 }] };
  slackQueue(worker, queue);
  await worker.drainActions();
  await settle();
  assert.deepEqual([queue.only.length, queue.none.length], [1, 1]);
});

const REACT = { id: 11, action: "react", account: "E0GRID01", thread_id: "slack:D0ABC123", slack_conv_id: "D0ABC123",
  slack_root_ts: "", source_message_id: "1735241234.001200", emoji: "\u2764\uFE0F", remove: false };
// Two tabs as Scott had them: the first has stopped answering, the second does.
const QUIET_FIRST = [{ id: 1, url: "https://app.slack.com/client/E0GRID01/C0AAA", frozen: true, status: "complete" },
  { id: 2, url: "https://app.slack.com/client/E0GRID01/C0BBB", status: "complete" }];

test("Slack reads go to a tab that answers, and the log says what the quiet one is", async () => {
  const read = [];
  const { worker, log } = slackSendWorker({ tabs: QUIET_FIRST, answer: (m, reply, _w, id) => {
    if (id === 1) return;
    if (m.type === "BENTO_SLACK_LOOK") reply(LOOK);
    else { read.push([id, m.type]); reply({ ok: true }); }
  } });
  await worker.readSlackLightly("");
  assert.equal(await worker.runSlackBackfill(), true);
  assert.deepEqual(read, [[2, "BENTO_SLACK_LIGHT"], [2, "BENTO_SLACK_BACKFILL"]]);
  const { type, light, taken, tabs, tabsQuiet, quietFrozen, quietDiscarded, quietLoading, quietUnloaded } = log.diags[0];
  assert.deepEqual([type, light, taken, tabs, tabsQuiet, quietFrozen, quietDiscarded, quietLoading, quietUnloaded],
    ["slack-read", 1, 1, 2, 1, 1, 0, 0, 0]);
});

test("a Slack read no tab takes is logged, and a full one is asked for again at the next alarm", async () => {
  let up = false;
  const { worker, log } = slackSendWorker({ tabs: QUIET_FIRST, answer: (m, reply) => { if (up) reply(m.type === "BENTO_SLACK_LOOK" ? LOOK : { ok: true }); } });
  const stamps = [];
  worker.chrome.storage.session = { get: async () => ({}), set: async (items) => { stamps.push(plain(items)); } };
  await worker.maybeSlackBackfillOnAlarm();
  await settle();
  assert.deepEqual(log.diags.map((d) => [d.type, d.taken, d.tabsQuiet]), [["slack-read", 0, 2], ["slack-read", 0, 2]]);
  assert.deepEqual(stamps, []);
  up = true;
  await worker.maybeSlackBackfillOnAlarm();
  await settle();
  assert.equal(stamps.length, 1);
  assert.equal(log.diags.length, 2); // nothing to say when all is well
});

const IN_THREAD = { slack_conv_id: "C0CHAN99", thread_id: "slack:1735240000.000100", slack_root_ts: "1735240000.000100" };

test("a send in a thread takes a tab that has a size over one never shown", async () => {
  const drove = [];
  const looks = { 1: { ...LOOK, sized: false }, 2: LOOK };
  const tabs = () => [1, 2].map((id) => ({ id, url: "https://app.slack.com/client/E0GRID01/C0AAA" }));
  const answer = (m, reply, _w, id) => {
    if (m.type === "BENTO_SLACK_LOOK") reply(looks[id]);
    else if (m.type !== "BENTO_SLACK_LIGHT") { drove.push(id); reply({ ok: true }); }
  };
  const { worker } = slackSendWorker({ tabs: tabs(), answer });
  await worker.sendSlackDraft(SLACK_THREAD);
  assert.deepEqual(drove, [2]);
});

test("with only a tab that has never been shown, a send in a thread says to open it, and moves nothing", async () => {
  const { worker, log } = slackSendWorker({ answer: (m, reply) => {
    if (m.type === "BENTO_SLACK_LOOK") reply({ ...LOOK, sized: false });
    else if (m.type !== "BENTO_SLACK_LIGHT") assert.fail("asked the page for " + m.type);
  } });
  const sent = await worker.sendSlackDraft(SLACK_THREAD);
  assert.equal(sent.ok, false);
  assert.match(sent.error, /open the Slack tab once/);
  assert.deepEqual(log.navs, []);
});

test("Slack change: asked through any tab that answers, whatever it is doing, and the page never moves (a2908)", async () => {
  const at = { account: "E0GRID01", cid: "D0ABC123" };
  const changes = [
    [{ ...REACT, ...IN_THREAD, replaces: ["\u{1F44D}", "\u{1F389}"] }, { type: "BENTO_SLACK_REACT", account: "E0GRID01", cid: "C0CHAN99",
      ts: "1735241234.001200", name: "heart", remove: false, replaces: ["+1", "tada"] }],
    [{ ...MARK, action: "unread", slack_conv_id: "" }, { type: "BENTO_SLACK_MARK", ...at, read: false }],
    [{ ...MARK, action: "read" }, { type: "BENTO_SLACK_MARK", ...at, read: true }],
    [{ ...MARK, action: "archive", slack_conv_id: "D0ABC123" }, { type: "BENTO_SLACK_ARCHIVE", ...at, open: false }],
    [{ ...MARK, action: "unarchive", slack_conv_id: "D0ABC123" }, { type: "BENTO_SLACK_ARCHIVE", ...at, open: true }],
  ];
  const looks = [LOOK, { ...LOOK, busy: true }, { ...LOOK, reading: true }, { ...LOOK, open: true }, { ...LOOK, sized: false }];
  for (const [action, want] of changes) for (const look of looks) {
    const asked = [];
    const { worker, log } = slackSendWorker({ answer: (m, reply) => {
      if (m.type === "BENTO_SLACK_LOOK") reply(look);
      else { asked.push(m); reply({ ok: true, error: "" }); }
    } });
    assert.deepEqual(plain(await worker.changeInSlack(action)), { id: action.id, ok: true, retry: false, error: "" });
    await settle();
    const [{ deadline, ...rest }, ...more] = plain(asked);
    assert.deepEqual(rest, want);
    assert.ok(deadline <= Date.now() + 15000);
    assert.deepEqual([more, log.navs], [[], []]);
  }
});

test("Slack change: held, with the reason, when no tab is open or answers; what Slack says is passed on", async () => {
  const outcome = async (o, action) => {
    const { worker, log } = slackSendWorker(o);
    const r = await worker.changeInSlack(action || { ...MARK, action: "unread" });
    return [r.ok, r.retry, r.error, log.diags.at(-1).hold];
  };
  assert.deepEqual(await outcome({ answer: () => {} }), [false, true, "no answer from the Slack tab", 2]);
  assert.deepEqual(await outcome({ answer: () => {}, tabs: [] }), [false, true, "no open Slack tab", 1]);
  const saying = (said) => ({ answer: (m, reply) => reply(m.type === "BENTO_SLACK_LOOK" ? LOOK : said) });
  assert.deepEqual(await outcome(saying({ ok: false, retry: true, error: "Slack was too slow" })), [false, true, "Slack was too slow", 0]);
  assert.deepEqual(await outcome(saying({ ok: false, error: "Slack still shows it read" })), [false, false, "Slack still shows it read", 0]);
});

test("Slack change: what Bento can't do there is refused, and never taken for a mark", async () => {
  for (const action of [{ ...REACT, emoji: "\u{1F92F}" }, { ...MARK, action: "star" }, { ...MARK, action: "read", thread_id: "slack:1735240000.000100" }]) {
    const { worker } = slackSendWorker({ answer: (m) => assert.fail("asked Slack for " + m.type) });
    const r = await worker.changeInSlack(action);
    assert.deepEqual([r.ok, r.retry], [false, false]);
  }
});

test("Slack reaction: one goes out at once while a mark is still waiting to be answered", async () => {
  const { worker } = slackSendWorker({ answer: (m, reply) => {
    if (m.type === "BENTO_SLACK_LOOK") reply(LOOK);
    else if (m.type === "BENTO_SLACK_REACT") reply({ ok: true }); // the mark is never answered
  } });
  const reports = slackQueue(worker, { only: [{ ...REACT, turn: 1 }], none: [{ ...MARK, action: "unread", turn: 1 }] });
  worker.drainActions();
  const done = (await reported(reports, 1)).filter(([, ok]) => ok);
  assert.deepEqual(done, [[REACT.id, true, 1]]); // the mark is only ever reported as held
});

test("Slack reaction: every emoji Bento offers has a Slack name", () => {
  const worker = loadWorker([], {});
  const names = vm.runInContext("SLACK_REACTION_NAMES", worker);
  const page = fs.readFileSync(path.join(__dirname, "../../web/static/app-thread.js"), "utf8");
  const offered = JSON.parse(page.match(/slack: (\[[^\]]+\])/)[1]);
  assert.equal(offered.length, 6);
  for (const emoji of offered) assert.ok(names[emoji.replace(/\ufe0f/g, "")], emoji);
});

test("postFolders: one map from every read that worked, then the doubtful ones looked up", async () => {
  const worker = loadWorkerRecording([]);
  const posts = [];
  const reminders = [];
  const settled = [];
  const asks = {};
  worker.bentoFetch = (url, opts) => {
    if (url !== "/api/gmail-folders") return Promise.resolve({ ok: true });
    posts.push(JSON.parse(opts.body).folders);
    reminders.push(JSON.parse(opts.body).reminders);
    settled.push([JSON.parse(opts.body).gone, JSON.parse(opts.body).here]);
    const reply = posts.length === 1 ? { changed: 2, check: ["b1"], reminders: ["e1", "e2"], ghosts: [{ id: "g1", thread: "t1", draft: true }] }
      : { changed: 1, check: [] };
    return Promise.resolve({ ok: true, json: () => Promise.resolve(reply) });
  };
  worker.chrome.tabs.sendMessage = (tabId, message, callback) => {
    asks[message.type] = message;
    callback(message.type === "BENTO_FIND_GONE" ? { ok: true, gone: ["g1"], here: ["g2"] } : { ok: true, folders: { b1: [] }, reminders: ["e1"] });
  };
  await worker.postFolders("you@example.com", 1, [
    { ok: true, folders: { a1: [] }, reminders: ["e0"] }, { ok: false, folders: { zz: ["Spam"] } }, { ok: true, folders: { s1: ["Spam"] } }]);
  assert.deepEqual(posts, [{ a1: [], s1: ["Spam"] }, { b1: [] }]);
  const asked = asks.BENTO_READ_MESSAGES;
  assert.deepEqual([...asked.ids], ["b1"]);
  assert.deepEqual([...asked.reminders], ["e1", "e2"]);
  assert.deepEqual(reminders, [["e0"], ["e1"]]); // seen by a read, then only the one Gmail confirmed
  assert.deepEqual(plain(asks.BENTO_FIND_GONE.suspects), [{ id: "g1", thread: "t1", draft: true }]);
  assert.deepEqual(settled, [[undefined, undefined], [["g1"], ["g2"]]]);
});

test("drainGmailDrafts: writes only where the account's tab is open, and stops at an answer it can't read", async () => {
  const worker = loadWorker([], {});
  const [asked, reports, fetched] = [[], [], []];
  const outcomes = [{ outcome: "" }, { outcome: "saved" }, { outcome: "failed", error: "odd" }, { outcome: "saved" }];
  worker.tabsByAccount = async () => new Map([["a@example.com", 7]]);
  worker.drainSends = () => assert.fail("a draft copy went near sending");
  worker.bentoFetch = async (url, options) => {
    fetched.push(url);
    if (options) { reports.push(JSON.parse(options.body)); return { ok: true }; }
    const body = url.includes("pending-accounts") ? { accounts: ["a@example.com", "closed@example.com"] }
      : { drafts: [1, 2, 3, 4].map((id) => ({ id, turn: 0, account: "a@example.com", stamp_ms: 100 + id })) };
    return { ok: true, json: async () => body };
  };
  worker.chrome.tabs.sendMessage = (tabId, message, callback) => { asked.push([tabId, message.type, message.draft.id]); callback(outcomes[message.draft.id - 1]); };
  await worker.drainGmailDrafts();
  assert.deepEqual(plain(asked), [1, 2, 3].map((id) => [7, "BENTO_SYNC_GMAIL_DRAFT", id]));
  assert.deepEqual(reports.map((r) => [r.id, r.outcome, r.stamp_ms]), [[2, "saved", 102], [3, "failed", 103]]);
  assert.ok(fetched.every((url) => url.startsWith("/api/gmail-drafts/") && !url.includes("closed")));
});

test("a request Bento refuses is logged by path and status, and folders stop there", async () => {
  const worker = loadWorkerRecording([]);
  const [asked, warned] = [[], []];
  worker.console = { warn: (text) => warned.push(text) };
  worker.bentoFetch = async (url) => { asked.push(url); return { ok: false, status: 500, json: () => assert.fail("read a refusal") }; };
  worker.chrome.tabs.sendMessage = () => assert.fail("asked Gmail after a refusal");
  await worker.postFolders("you@example.com", 1, [{ ok: true, folders: { a1: [] } }]);
  assert.deepEqual(asked, ["/api/gmail-folders"]);
  // Two lists refused; then one that comes, whose report is refused.
  worker.tabsByAccount = async () => new Map([["a@example.com", 7]]);
  await worker.drainGmailDrafts();
  worker.bentoFetch = async (url, options) => (options ? { ok: false, status: 503 } : { ok: true,
    json: async () => (url.includes("accounts") ? { accounts: ["a@example.com"] } : { drafts: [{ id: 1, account: "a@example.com" }] }) });
  worker.chrome.tabs.sendMessage = (_tab, _message, callback) => callback({ outcome: "saved" });
  await worker.drainGmailDrafts();
  assert.deepEqual(warned, ["Bento: /api/gmail-folders answered 500", "Bento: /api/gmail-drafts/pending-accounts answered 500",
    "Bento: /api/gmail-drafts/report answered 503"]);
});

test("reportBodies: message sources go in requests the server takes, and none is left out", async () => {
  const limits = fs.readFileSync(path.join(EXT, "../../src/bento/webserver/_constants.py"), "utf8");
  const serverMax = Number(/MAX_BODY_BYTES = (\d+) \* 1024 \* 1024/.exec(limits)[1]) * 1024 * 1024;
  const calls = [];
  const worker = loadWorkerRecording(calls);
  const item = (id, mb) => ({ message_id: id, sent_id: "s", eml: "x".repeat(mb * 1024 * 1024) });
  await worker.reportBodies("me@example.com", [item("a", 18), item("b", 18), item("c", 18), item("d", 38), item("e", 2)], ["m1"]);
  const sent = calls.filter((c) => c.path.endsWith("/api/bodies/report")).map((c) => c.body);
  assert.deepEqual(sent.map((b) => b.bodies.map((m) => m.message_id)), [["a", "b"], ["c"], ["d"], ["e"]]);
  assert.deepEqual(sent.map((b) => b.misses), [["m1"], [], [], []]); // counted once
  for (const body of sent) assert.ok(Buffer.byteLength(JSON.stringify(body)) < serverMax);
  calls.length = 0;
  await worker.reportBodies("me@example.com", [], ["m2"]);
  assert.deepEqual(calls.map((c) => [c.body.bodies, c.body.misses]), [[[], ["m2"]]]);
});

test("a message just opened has its text fetched on the Refresh, the latest first, even in a back-off (a2978)", async () => {
  const worker = loadWorker([], {});
  const [asked, reports, backOffs] = [[], [], []];
  worker.TextEncoder = TextEncoder;
  worker.chrome.storage.session = { get: async () => ({ bentoBodyBackoffUntil: Date.now() + 60_000 }), set: async (kept) => { backOffs.push(kept); } };
  worker.tabsByAccount = async () => new Map([["a@example.com", 7]]);
  const body = (id) => ({ message_id: "gmail:" + id, message_hex: id, thread_hex: "t1" });
  let wanted = [{ account: "closed@example.com", bodies: [body("z")] }, { account: "a@example.com", bodies: [body("new"), body("old"), body("older")] }];
  worker.bentoFetch = async (url, options) => {
    if (options && options.method === "POST") { if (url === "/api/bodies/report") reports.push(JSON.parse(options.body)); return { ok: true }; }
    if (url !== "/api/bodies/wanted") return { ok: false };
    const handed = wanted;
    wanted = []; // the server hands each out once, however many tabs relay the Refresh
    return { ok: true, json: async () => ({ wanted: handed }) };
  };
  let rateLimited = false;
  worker.chrome.tabs.sendMessage = (tabId, message, callback) => {
    if (message.type !== "BENTO_BACKFILL_BODIES") return;
    asked.push([tabId, message.bodies.map((b) => b.message_id)]);
    callback({ bodies: message.bodies.map((b) => ({ message_id: b.message_id, eml: "whole" })), attempted: 1, rateLimited, misses: [] });
  };
  await sendToWorker(worker, { type: "BENTO_REFRESH" });
  await sendToWorker(worker, { type: "BENTO_REFRESH" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(plain(asked), [[7, ["gmail:new"]], [7, ["gmail:old", "gmail:older"]]]);
  assert.deepEqual(reports.map((r) => [r.account, r.bodies.length]), [["a@example.com", 1], ["a@example.com", 2]]);
  assert.equal(backOffs.length, 0);

  // Gmail pushing back stops it there, and the backfill with it.
  rateLimited = true;
  wanted = [{ account: "a@example.com", bodies: [body("n2"), body("o2")] }];
  await worker.fetchOpenedBodies();
  assert.deepEqual(plain(asked.slice(2)), [[7, ["gmail:n2"]]]);
  assert.equal(backOffs.length, 1);
});

test("sendGmailInTab: what the Gmail tab says about its own copy reaches the server's report", async () => {
  const worker = loadWorkerRecording([]);
  const answer = (resp) => { worker.chrome.tabs.sendMessage = (_tab, _message, cb) => cb(resp); return worker.sendGmailInTab(1, {}); };
  assert.equal((await answer({ ok: false, error: "Not sent", copy_gone: true })).copy_gone, true);
  assert.equal((await answer({ ok: true })).copy_gone, false);
});

// --- One awake tab per platform (a2805) ---

const TAB_URLS = { gmail: "https://mail.google.com/", slack: "https://app.slack.com/", messages: "https://messages.google.com/",
  messenger: "https://www.messenger.com/", linkedin: "https://www.linkedin.com/messaging/" };

// A worker over ``tabs`` ({id, on: platform, ...Chrome's own fields}). ``log`` has what was asked of Chrome;
// ``stays`` keeps a reloaded tab as it was; ``clicked`` wakes a tab between the look and the reload, and
// ``turnedTo`` puts it in front of Scott then. ``silent``: a frozen tab doesn't answer.
function tabWorker(tabs, { stays, clicked, silent, turnedTo, whoami } = {}) {
  const log = { reloads: [], updates: [], diags: [], health: [], slack: [], running: [], asked: [], told: [], timers: [], created: 0 };
  const noop = () => undefined;
  const listener = { addListener: noop };
  const session = {};
  const heard = [];
  let alarm;
  let installed;
  const chrome = {
    runtime: { onMessage: { addListener: (fn) => heard.push(fn) }, onInstalled: { addListener: (fn) => { installed = fn; } }, lastError: undefined, reload: noop,
      getManifest: () => ({ version: "1", content_scripts: [{ matches: ["https://messages.google.com/*"], js: [] }] }) },
    alarms: { get: noop, create: noop, onAlarm: { addListener: (fn) => { alarm = fn; } } },
    action: { onClicked: listener, setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    scripting: { executeScript: (_opts, cb) => cb && cb() },
    storage: { local: { get: noop, set: async () => undefined }, session: {
      get: async (key) => (typeof key === "string" && key in session ? { [key]: session[key] } : {}),
      set: async (items) => { Object.assign(session, plain(items)); },
      remove: async (key) => { delete session[key]; } } },
    tabs: {
      query: (filter, cb) => {
        const wanted = [].concat(filter.url);
        const found = tabs.filter((tab) => wanted.some((match) => match.startsWith(TAB_URLS[tab.on])));
        return cb ? cb(found) : Promise.resolve(found);
      },
      get: async (id) => {
        const tab = tabs.find((t) => t.id === id);
        if (clicked) Object.assign(tab, { discarded: false, frozen: false, status: "loading" });
        if (turnedTo) Object.assign(tab, { active: true });
        return tab;
      },
      update: async (id, change) => { log.updates.push([id, plain(change)]); Object.assign(tabs.find((t) => t.id === id), change); },
      reload: (id, cb) => {
        log.reloads.push(id);
        if (!stays) Object.assign(tabs.find((t) => t.id === id), { discarded: false, frozen: false, status: "complete" });
        return cb ? cb() : Promise.resolve();
      },
      sendMessage: (id, message, cb) => { if (message.type === "BENTO_SLACK_LIGHT") log.slack.push([id, message.type]);
        if (message.type === "BENTO_KEEP_RUNNING") log.running.push(id);
        else if (message.type !== "BENTO_PING") log.asked.push(id); // but for the worker's own start-up check
        log.told.push([id, message.type]); // every message, whatever it was
        // A ping (BENTO_WHOAMI and the per-driver probes) can be answered per tab via ``whoami`` so a
        // test can stand up a wrong-account sign-in; everything else just acknowledges.
        const reply = whoami && whoami[id] ? whoami[id] : { ok: true };
        if (cb && !(silent && (tabs.find((t) => t.id === id) || {}).frozen)) cb(reply); },
      create: () => { log.created += 1; },
    },
    windows: { get: async () => ({ focused: turnedTo === "focused" }) },
  };
  const fetch = async (_url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : {};
    if (body.type === "tab-awake") log.diags.push(body);
    if (String(_url).includes("/api/sources/health")) log.health.push(body);
    return { status: 200, ok: true, json: async () => ({}) };
  };
  // Only the wait for a loaded Slack page is held back, to be run by hand.
  const later = (fn, ms) => (ms === 15000 ? log.timers.push(fn) : workerTimeout(fn, ms === 2000 ? 2 : ms));
  const context = vm.createContext({ chrome, console, setTimeout: later, clearTimeout, URL, TextEncoder, fetch });
  context.importScripts = (name) => {
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  };
  const autoDiscardableBefore = tabs.map((tab) => tab.autoDiscardable);
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  // The worker keeps every open driver tab from being discarded at startup (a2976). That is covered on its own in
  // keep-awake.test.js; here it is just startup noise, so undo its two effects -- the autoDiscardable updates it
  // logged and the state it set on the shared tab objects -- leaving each tendTabs/page-ready test to observe only
  // what its own alarm, ready() or tendTabs call does.
  tabs.forEach((tab, i) => {
    if (autoDiscardableBefore[i] === undefined) delete tab.autoDiscardable;
    else tab.autoDiscardable = autoDiscardableBefore[i];
  });
  log.updates.length = 0;
  log.reloads.length = 0;
  return { worker: context, log, hear: (...told) => heard.forEach((fn) => fn(...told)), alarm: (name = "bento-periodic-sync") => alarm({ name }), update: () => installed({ reason: "update" }),
    ready: (tab) => heard.forEach((fn) => fn({ type: "BENTO_PAGE_READY" }, { tab: { url: TAB_URLS[tab.on], ...tab } }, noop)) };
}

test("once a minute the Google Messages tab alone is asked to look, and is never woken, moved or poked to walk", async () => {
  const tabs = Object.keys(TAB_URLS).map((on, i) => ({ id: i + 1, on, active: false, discarded: false, status: "complete" }));
  const { log, alarm } = tabWorker(tabs);
  await new Promise(setImmediate);
  log.told.length = 0; // what a starting worker asks
  alarm("bento-messages-look");
  await new Promise(setImmediate);
  assert.deepEqual(log.told, [[tabs.find((t) => t.on === "messages").id, "BENTO_LOOK_MESSAGES"]]);
  assert.deepEqual([log.updates, log.reloads, log.created], [[], [], 0]);
});

const tendAll = (worker) => Promise.all(Object.keys(TAB_URLS).map((platform) => worker.tendTabs(platform, true)));
const RELOADABLE = ["gmail", "slack", "messenger", "linkedin"];

test("an alarm keeps one awake tab per platform from being put to sleep, and asks only once", async () => {
  const tabs = Object.keys(TAB_URLS).flatMap((on, i) => [
    { id: i * 10 + 1, on, discarded: true }, { id: i * 10 + 2, on, frozen: true }, { id: i * 10 + 3, on }, { id: i * 10 + 4, on }]);
  const { log, alarm } = tabWorker(tabs);
  alarm();
  await settle();
  assert.deepEqual(log.updates, [3, 13, 23, 33, 43].map((id) => [id, { autoDiscardable: false }]));
  alarm();
  await settle();
  assert.equal(log.updates.length, 5);
  assert.deepEqual([log.reloads, log.created], [[], 0]);
  assert.deepEqual(log.running, [3, 13, 33, 43, 3, 13, 33, 43]); // told each time not to let itself be frozen; never Google Messages
});

test("a live tab is never reloaded, even one that is frozen or beside a sleeping one", async () => {
  for (const on of RELOADABLE) {
    for (const live of [{ status: "complete" }, { status: "loading" }, { frozen: true, status: "complete" }]) {
      const { worker, log } = tabWorker([{ id: 1, on, discarded: true, status: "unloaded" }, { id: 2, on, ...live }]);
      await tendAll(worker);
      assert.deepEqual(log.reloads, [], on);
    }
  }
});

test("a page that has just loaded is kept at once if it is the one, and no sleeping tab is loaded for it", async () => {
  for (const on of Object.keys(TAB_URLS)) {
    const tabs = [{ id: 1, on, status: "loading" }, { id: 2, on }];
    const { log, ready } = tabWorker(tabs);
    ready(tabs[1]);
    await settle();
    assert.deepEqual([log.updates.map(([id]) => id), log.running], [[1], on === "messages" ? [] : [1]], on);
  }
  const mail = (id, n, more) => ({ id, on: "gmail", url: "https://mail.google.com/mail/u/" + n + "/#inbox", ...more });
  const tabs = [mail(1, 0), mail(2, 1, { discarded: true, status: "unloaded" })];
  const { log, ready } = tabWorker(tabs);
  ready(tabs[0]);
  await settle();
  assert.deepEqual([log.updates.map(([id]) => id), log.reloads, log.diags.length], [[1], [], 1]);
});

test("when the tab kept loaded is frozen, one that still runs is kept in its place", async () => {
  const { worker, log } = tabWorker([{ id: 1, on: "slack", frozen: true, autoDiscardable: false }, { id: 2, on: "slack" }]);
  await tendAll(worker);
  assert.deepEqual([log.updates.map(([id]) => id), log.running], [[2], [2]]);
});

const frozenTab = (id, on, more) => ({ id, on, frozen: true, autoDiscardable: false, status: "complete", ...more });

test("Slack tabs that are all frozen and don't answer: one is loaded again where it is, then read (a2829)", async () => {
  const { worker, log } = tabWorker([frozenTab(1, "slack"), frozenTab(2, "slack")], { silent: true });
  await worker.tendTabs("slack", true);
  assert.deepEqual([log.reloads, log.updates, log.created], [[1], [[1, { autoDiscardable: false }]], 0]); // never brought forward
  assert.equal(log.timers.length, 1);
  assert.deepEqual(log.diags.map((d) => [d.tabs_slack, d.silent, d.frozen, d.reloaded]), [[1, 1, 2, 1]]);
  await worker.tendTabs("slack", true); // running again
  assert.equal(log.reloads.length, 1);
});

// ---- source-health reports (spec 003 S7) ----------------------------------------------------

const healthRow = (log, driver) => log.health.find((h) => h.driver === driver) || {};

test("tendTabs reports a running tab as awake, with no duplicates (a2848 S7)", async () => {
  const { worker, log } = tabWorker([{ id: 1, on: "gmail", url: TAB_URLS.gmail }]);
  await tendAll(worker);
  await settle();
  const row = healthRow(log, "gmail");
  assert.deepEqual([row.tab_state, row.answering, row.duplicates], ["awake", true, 0]);
});

test("tendTabs reports signed_in 'other' for a URL a wrong-account tab is signed in at (a2848)", async () => {
  // tabsByAccount sees the tab at account A's URL answering as someone else, flags the URL, and leaves it
  // out of the drain; tendTabs' health row then reads that flag and reports "other" instead of yes/no.
  const U = "https://mail.example.test/mail/u/0/";
  const { worker, log } = tabWorker([{ id: 1, on: "gmail", url: U + "#inbox" }], {
    whoami: { 1: { account: "intruder@example.com", url_key: U, session: true } },
  });
  const realFetch = worker.bentoFetch; // keep the real path so the health POST still reaches the logging fetch
  worker.bentoFetch = async (p, opts) => (p.startsWith("/api/accounts")
    ? { ok: true, json: async () => ({ accounts: [{ address: "a@example.com", driver: "gmail", url: U, enabled: true }] }) }
    : realFetch(p, opts));
  await worker.refreshAccountsCache();
  await worker.tabsByAccount(BENTO_DRIVERS.gmail); // flags U: the live tab is signed in as another account
  assert.equal(worker.signedInOther(U), true);
  await worker.tendTabs("gmail", true);
  await settle();
  assert.equal(healthRow(log, "gmail").signed_in, "other");
});

test("tendTabs reports an all-discarded account as asleep (a2848 S7)", async () => {
  const { worker, log } = tabWorker([{ id: 1, on: "slack", url: TAB_URLS.slack, discarded: true, status: "unloaded" }]);
  await worker.tendTabs("slack", true);
  await settle();
  assert.deepEqual([healthRow(log, "slack").tab_state, healthRow(log, "slack").answering], ["asleep", false]);
});

test("tendTabs reports a frozen Google Messages tab as frozen, where the old log called it healthy (a2848 S7)", async () => {
  const { worker, log } = tabWorker([frozenTab(1, "messages", { url: TAB_URLS.messages })]);
  await worker.tendTabs("messages", true);
  await settle();
  assert.deepEqual([healthRow(log, "messages").tab_state, healthRow(log, "messages").answering], ["frozen", false]);
});

test("tendTabs reports a frozen tab that will not answer as silent (a2848 S7)", async () => {
  const { worker, log } = tabWorker([frozenTab(1, "slack", { url: TAB_URLS.slack })], { silent: true });
  await worker.tendTabs("slack", true);
  await settle();
  assert.deepEqual([healthRow(log, "slack").tab_state, healthRow(log, "slack").answering], ["silent", false]);
});

test("tendTabs carries signed_in per driver from the ping reply; Messages (no ping) stays unknown (a2848 S7, a2850 S8)", async () => {
  for (const [session, expected] of [[true, "yes"], [false, "no"]]) {
    const { worker, log } = tabWorker([frozenTab(1, "gmail", { url: TAB_URLS.gmail })]);
    worker.chrome.tabs.sendMessage = (_id, message, cb) => {
      if (!cb) return;
      if (message.type === "BENTO_WHOAMI") cb({ account: "you@example.com", session });
      else cb({ ok: true });
    };
    await worker.tendTabs("gmail", true);
    await settle();
    const row = healthRow(log, "gmail");
    assert.deepEqual([row.tab_state, row.signed_in, row.account], ["awake", expected, "you@example.com"], String(session));
  }
  // Slack, Messenger and LinkedIn carry a sign-in proxy (a2850 S8): a frozen tab that answers its ping with a
  // boolean signedIn maps to yes/no; a reply without the field is unknown ("").
  for (const [platform, ping] of [["slack", "BENTO_SLACK_LOOK"], ["messenger", "BENTO_MSGR_PROBE"], ["linkedin", "BENTO_LI_LOOK"]]) {
    for (const [signedIn, expected] of [[true, "yes"], [false, "no"], [undefined, ""]]) {
      const { worker, log } = tabWorker([frozenTab(1, platform, { url: TAB_URLS[platform] })]);
      worker.chrome.tabs.sendMessage = (_id, message, cb) => {
        if (!cb) return;
        if (message.type === ping) cb(signedIn === undefined ? { ok: true } : { ok: true, signedIn });
        else cb({ ok: true });
      };
      await worker.tendTabs(platform, true);
      await settle();
      assert.equal(healthRow(log, platform).signed_in, expected, `${platform} ${signedIn}`);
    }
  }
  // Google Messages has no ping, so it stays unknown and a frozen tab is reported, not probed (#46, S7).
  const { worker, log } = tabWorker([frozenTab(1, "messages", { url: TAB_URLS.messages })]);
  await worker.tendTabs("messages", true);
  await settle();
  assert.equal(healthRow(log, "messages").signed_in, "");
});

test("tendTabs counts duplicate tabs on one account (a2848 S7)", async () => {
  const { worker, log } = tabWorker([
    { id: 1, on: "gmail", url: TAB_URLS.gmail }, { id: 2, on: "gmail", url: TAB_URLS.gmail }]);
  await worker.tendTabs("gmail", true);
  await settle();
  assert.equal(healthRow(log, "gmail").duplicates, 1);
});

test("a frozen Slack tab is left alone when it answers, when another runs, or when a page has only just loaded (a2829)", async () => {
  const answering = tabWorker([frozenTab(1, "slack")]);
  await answering.worker.tendTabs("slack", true);
  const beside = tabWorker([frozenTab(1, "slack"), { id: 2, on: "slack" }], { silent: true });
  await beside.worker.tendTabs("slack", true);
  const justLoaded = tabWorker([frozenTab(1, "slack")], { silent: true });
  await justLoaded.worker.tendTabs("slack", false);
  for (const { log } of [answering, beside, justLoaded]) assert.deepEqual([log.reloads, log.timers.length], [[], 0]);
});

test("a frozen Slack tab Scott has just turned to is not reloaded; one in front of a window he isn't in is (a2829)", async () => {
  for (const [option, reloads] of [[{ clicked: true }, []], [{ turnedTo: "focused" }, []], [{ turnedTo: "behind" }, [1]]]) {
    const { worker, log } = tabWorker([frozenTab(1, "slack")], { silent: true, ...option });
    await worker.tendTabs("slack", true);
    assert.deepEqual(log.reloads, reloads, JSON.stringify(option));
  }
});

test("a Slack tab that stays frozen is tried three times in a row, and said to be silent at every alarm (a2829)", async () => {
  const tabs = [frozenTab(1, "slack")];
  const { worker, log } = tabWorker(tabs, { silent: true, stays: true });
  for (let i = 0; i < 5; i += 1) await worker.tendTabs("slack", true);
  assert.deepEqual([log.reloads.length, log.diags.map((d) => d.reloaded)], [3, [1, 1, 1, 0, 0]]);
  tabs[0].frozen = false; // Scott looked at it
  await worker.tendTabs("slack", true);
  tabs[0].frozen = true;
  await worker.tendTabs("slack", true);
  assert.equal(log.reloads.length, 4);
});

test("a frozen Slack tab is not reloaded under a send that is using it (a2829)", async () => {
  const { worker, log } = tabWorker([frozenTab(1, "slack")], { silent: true });
  let finishSend;
  const sending = worker.onSlackTab(() => new Promise((resolve) => { finishSend = resolve; }));
  const tending = worker.tendTabs("slack", true);
  await settle();
  assert.deepEqual(log.reloads, []);
  finishSend();
  await Promise.all([sending, tending]);
  assert.deepEqual(log.reloads, [1]);
});

test("a frozen Gmail, Messenger or LinkedIn tab that doesn't answer is only logged, and Google Messages isn't even asked (a2829)", async () => {
  for (const on of ["gmail", "messenger", "linkedin", "messages"]) {
    const { worker, log } = tabWorker([frozenTab(1, on)], { silent: true });
    for (let i = 0; i < 5; i += 1) await worker.tendTabs(on, true);
    assert.deepEqual([log.reloads, log.updates], [[], []], on);
    if (on === "messages") assert.deepEqual([log.asked, log.diags], [[], []]);
    else assert.deepEqual(log.diags.map((d) => [d["tabs_" + on], d.silent, d.reloaded]), Array(5).fill([1, 1, 0]), on);
  }
});

test("only one of several sleeping tabs is loaded again, in the background", async () => {
  for (const on of RELOADABLE) {
    const { worker, log } = tabWorker([1, 2, 3].map((id) => ({ id, on, discarded: true, status: "unloaded" })));
    await tendAll(worker);
    await tendAll(worker);
    assert.deepEqual(log.reloads, [1], on);
    assert.deepEqual(log.updates, [[1, { autoDiscardable: false }]], on); // never made the active tab
    assert.deepEqual([log.diags[0]["tabs_" + on], log.diags[0].asleep, log.diags[0].reloaded], [1, 3, 1]);
  }
});

test("a tab Chrome restored but never loaded counts as asleep, and is not offered for Slack work", async () => {
  const restored = { id: 1, on: "slack", discarded: false, status: "unloaded" };
  const { worker, log } = tabWorker([restored]);
  await tendAll(worker);
  assert.deepEqual(log.reloads, [1]);
  const both = tabWorker([{ ...restored, status: "unloaded" }, { id: 2, on: "slack", status: "complete" }]);
  assert.equal((await both.worker.openSlackTabs(""))[0].id, 2);
});

test("a sleeping Google Messages tab is never reloaded, only logged, once", async () => {
  const { worker, log } = tabWorker([{ id: 1, on: "messages", discarded: true }, { id: 2, on: "messages", status: "unloaded" }]);
  for (let i = 0; i < 6; i += 1) await tendAll(worker);
  assert.deepEqual([log.reloads, log.updates], [[], []]);
  assert.deepEqual(log.diags.map((d) => [d.tabs_messages, d.asleep, d.reloaded]), [[1, 2, 0]]);
});

test("three tries in a row that leave no live tab, then it stops until there is one", async () => {
  const tabs = [{ id: 1, on: "slack", discarded: true, status: "unloaded" }];
  const { worker, log } = tabWorker(tabs, { stays: true });
  for (let i = 0; i < 6; i += 1) await tendAll(worker);
  assert.equal(log.reloads.length, 3);
  assert.deepEqual(log.diags.map((d) => d.reloaded), [1, 1, 1, 0, 0, 0]); // said at every alarm for as long as it lasts
  Object.assign(tabs[0], { discarded: false, status: "complete" }); // Scott clicked it
  await tendAll(worker);
  Object.assign(tabs[0], { discarded: true, status: "unloaded" });
  await tendAll(worker);
  assert.equal(log.reloads.length, 4);
});

test("Gmail: one tab per account is kept or woken, and a wake that fails is not tried twice", async () => {
  const at = (id, path, more) => ({ id, on: "gmail", url: "https://mail.google.com/mail/" + path, status: "complete", ...more });
  const asleep = { discarded: true, status: "unloaded" };
  const { worker, log } = tabWorker([at(1, "u/0/#inbox"), at(2, "u/0/#sent"), at(3, "u/1/#inbox", asleep), at(4, "u/1/#all", asleep),
    at(5, "u/0/d/AEoRXR/#inbox")]);
  await tendAll(worker);
  assert.deepEqual(log.reloads, [3]); // the second account's, though the first has a live tab
  assert.deepEqual(log.updates.map(([id]) => id), [1, 3, 5]);
  assert.deepEqual(log.running, [1, 5]); // the one just loaded says so itself when its page is there
  const both = tabWorker([at(1, "u/0/#inbox"), at(2, "u/0/#sent"), at(3, "u/1/#inbox"), at(4, "u/1/#all", { frozen: true })]);
  await tendAll(both.worker);
  assert.deepEqual(both.log.running, [1, 3]); // each account's own tab, not just the first
  const frozen = tabWorker([at(1, "u/1/#inbox", { frozen: true })]);
  await tendAll(frozen.worker);
  assert.deepEqual(frozen.log.running, [1]); // told all the same: it hears it when Chrome lets it run for a moment
  const stuck = tabWorker([at(1, "u/0/#inbox", asleep)], { stays: true });
  for (let i = 0; i < 4; i += 1) await tendAll(stuck.worker);
  assert.deepEqual(stuck.log.reloads, [1]);
  assert.deepEqual(stuck.log.diags.map((d) => d.reloaded), [1, 0]);
});

test("a tab that woke between the look and the reload is left alone, and no tab is ever opened", async () => {
  const woke = tabWorker([{ id: 1, on: "gmail", discarded: true }], { clicked: true });
  await tendAll(woke.worker);
  assert.deepEqual(woke.log.reloads, []);
  const none = tabWorker([]);
  await tendAll(none.worker);
  assert.deepEqual([none.log.created, none.log.reloads, none.log.diags], [0, [], []]);
});

test("one platform's trouble doesn't keep the others from being looked after", async () => {
  const { worker, log } = tabWorker([{ id: 1, on: "gmail", discarded: true }, { id: 2, on: "slack", discarded: true }]);
  const get = worker.chrome.tabs.get;
  worker.chrome.tabs.get = async (id) => { if (id === 1) throw new Error("No tab with id: 1."); return get(id); };
  await tendAll(worker);
  assert.deepEqual(log.reloads, [2]);
  assert.deepEqual(log.diags.filter((d) => d.failed).map((d) => d.tabs_gmail), [1]);
});

test("Slack gets a light read once its page has loaded: after an extension update, and after being woken", async () => {
  const updated = tabWorker([{ id: 1, on: "slack", status: "complete" }]);
  updated.update();
  const woken = tabWorker([{ id: 1, on: "slack", discarded: true, status: "unloaded" }]);
  await tendAll(woken.worker);
  for (const { log } of [updated, woken]) {
    assert.deepEqual([log.timers.length, log.slack], [1, []]);
    log.timers[0]();
    await settle();
    assert.deepEqual(log.slack, [[1, "BENTO_SLACK_LIGHT"]]);
  }
});

test("drainSends: a text with no Google Messages tab open fails plainly and never reaches Slack", async () => {
  const worker = loadWorker([], {});
  const reports = [];
  worker.sendSlackDraft = () => assert.fail("a text was handed to the Slack sender");
  worker.bentoFetch = async (url, options) => {
    if (options) reports.push(...JSON.parse(options.body).results);
    const body = url.includes("pending-accounts") ? { accounts: ["messages"] } : { sends: [{ id: 5, source: "messages" }] };
    return { ok: true, json: async () => body };
  };
  await worker.drainSends();
  assert.deepEqual(reports.map((r) => [r.id, r.ok, r.retry]), [[5, false, false]]);
  assert.match(reports[0].error, /not sent$/);
});

test("a text is prepared in the open tab, which comes forward for his press; its outcome is reported later, once (a2819)", async () => {
  const attempt = async (answer) => {
    const worker = loadMessagesWorker([{ id: 4, windowId: 9 }], { 4: (message) => (message.type === "BENTO_PING" ? { ok: true } : answer) });
    const forward = [];
    const reports = [];
    worker.chrome.tabs.update = (id, what, done) => { forward.push([id, what.active]); done({ windowId: 9 }); };
    worker.chrome.windows = { update: (id, what) => forward.push(["window " + id, what.focused]) };
    worker.bentoFetch = async (url, options) => {
      if (options) reports.push(...JSON.parse(options.body).results);
      const body = url.includes("pending-accounts") ? { accounts: ["messages"] } : { sends: [{ id: 5, source: "messages" }] };
      return { ok: true, json: async () => body };
    };
    await worker.drainSends();
    return { worker, forward, reports };
  };
  const { worker, forward, reports } = await attempt({ ok: true, error: "" });
  assert.deepEqual([forward, reports], [[[4, true], ["window 9", true]], []], "waiting for him: nothing to report yet");
  worker.hear({ type: "BENTO_TEXT_OUTCOME", id: 5, ok: true, error: "" }, { tab: { id: 4 } }, () => undefined);
  await new Promise(setImmediate);
  assert.deepEqual(reports.map((r) => [r.id, r.ok, r.retry]), [[5, true, false]]);
  worker.hear({ type: "BENTO_TEXT_OUTCOME", id: 6, ok: false, error: "you left", maybe_sent: true }, { tab: { id: 4 } }, () => undefined);
  await new Promise(setImmediate);
  assert.deepEqual(reports.map((r) => r.maybe_sent), [undefined, true], "said only when he may have pressed Send");
  const failed = await attempt({ ok: false, error: "couldn't; not sent" });
  assert.deepEqual([failed.forward, failed.reports.map((r) => [r.ok, r.error])], [[], [[false, "couldn't; not sent"]]]);
  // The tab died on the way: the words may be in the box, so nothing may send them a second time.
  const lost = await attempt(undefined);
  assert.deepEqual([lost.forward, lost.reports.map((r) => [r.id, r.ok, r.retry, r.maybe_sent])], [[], [[5, false, false, true]]]);
  assert.match(lost.reports[0].error, /check it before trying again$/);
});

test("BENTO_TEXT_OUTCOME reports the turn the Messages tab echoed back, and omits it when there is none (a2828)", async () => {
  const report = async (message) => {
    const worker = loadMessagesWorker([{ id: 4 }], {});
    const reports = [];
    worker.bentoFetch = async (url, options) => {
      if (options) reports.push(...JSON.parse(options.body).results);
      return { ok: true, json: async () => ({}) };
    };
    worker.hear(message, { tab: { id: 4 } }, () => undefined);
    await new Promise(setImmediate);
    return reports[0];
  };
  assert.equal((await report({ type: "BENTO_TEXT_OUTCOME", id: 5, turn: 2, ok: true, error: "" })).turn, 2);
  assert.equal("turn" in (await report({ type: "BENTO_TEXT_OUTCOME", id: 6, ok: true, error: "" })), false);
});

test("a queued reaction to a text goes to the Messages tab as one, and a miss is held for another try (a2819)", async () => {
  const react = { id: 4, action: "react", source: "messages", thread_id: "messages:c1", source_message_id: "Mc1_x", emoji: "👍", remove: false };
  const worker = loadMessagesWorker([{ id: 1 }], {
    1: (message) => (message.type === "BENTO_REACT_MESSAGES" && message.react.emoji === "👍" ? { ok: false, retry: true, error: "busy" } : undefined),
  });
  assert.deepEqual(plain(await worker.sendReact(1, react)), [{ id: 4, ok: false, retry: true, error: "busy" }]);
  const gone = loadMessagesWorker([{ id: 1 }], {});
  assert.equal((await gone.sendReact(1, react))[0].retry, true);
  assert.equal((await gone.sendReact(1, { ...react, source: "messenger" }))[0].retry, false);
});

test("Open in Google Messages: brings his own tab forward, or tells him why it can't, and never opens one (a2819)", async () => {
  const press = async (tabs, answers) => {
    const worker = loadMessagesWorker(tabs, answers);
    worker.hear({ type: "BENTO_OPEN_MESSAGES", conversation: "c1" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    return worker.shown;
  };
  const tab = (listed) => (message) => (message.type === "BENTO_SHOW_MESSAGES" ? listed : PING(message));
  assert.deepEqual(await press([{ id: 1 }], { 1: tab(true) }), ["tab 1", "window 9"]);
  assert.match((await press([{ id: 1 }], { 1: tab("Google Messages no longer lists it") })).at(-1), /Couldn't open that conversation: Google Messages no longer lists it/);
  assert.deepEqual(await press([], {}), ["Google Messages isn't open in Chrome"]);
});

test("the message box is filled in the page's own world, only in the tab that asked (a2819)", async () => {
  const worker = loadMessagesWorker([], {});
  const asked = [];
  worker.chrome.scripting.executeScript = (what, callback) => { asked.push(what); callback([{ result: true }]); };
  const answer = await new Promise((resolve) => {
    worker.hear({ type: "BENTO_TYPE_MESSAGES", words: "hi", conversation: "c1", label: "Message to Sam" }, { tab: { id: 6 } }, resolve);
  });
  assert.equal(answer, true);
  assert.deepEqual([asked[0].target.tabId, asked[0].world, plain(asked[0].args)], [6, "MAIN", ["hi", "c1", "Message to Sam"]]);
});

test("the paste itself refuses a box that is another conversation's by then, or that has words in it (a2831)", () => {
  const noop = () => undefined;
  const paste = (at, box) => {
    const worker = loadMessagesWorker([], {});
    const pasted = [];
    const el = box && { textContent: box.words, getAttribute: () => box.label, focus: noop, dispatchEvent: (e) => pasted.push(e.clipboardData.words) };
    Object.assign(worker, {
      location: { pathname: at }, document: { querySelector: () => el },
      getSelection: () => ({ selectAllChildren: noop, collapseToEnd: noop }), window: worker,
      DataTransfer: class { setData(_type, words) { this.words = words; } },
      ClipboardEvent: class { constructor(_type, init) { Object.assign(this, init); } },
    });
    return [worker.pasteIntoMessagesBox("hi", "c1", "Message to Sam"), pasted];
  };
  const sam = { words: "", label: "Message to Sam" };
  assert.deepEqual(paste("/web/conversations/c1", sam), [true, ["hi"]]);
  assert.deepEqual(paste("/web/conversations/c2", sam), [false, []], "the address moved on");
  assert.deepEqual(paste("/web/conversations/c1", { ...sam, label: "Message to Alex" }), [false, []], "the box is someone else's");
  assert.deepEqual(paste("/web/conversations/c1", { ...sam, words: "his own" }), [false, []]);
  assert.deepEqual(paste("/web/conversations/c1", null), [false, []]);
});

// --- sendSlackDraft: the whole trip through the Slack tab ------------------------------------------------
//
// A worker with one or more Slack tabs. ``answer(message, reply)`` plays the content script. Navigation
// commits at once unless ``o.stuck``. The worker's waits take no time, but end in the order they are due.
function slackSendWorker(o) {
  const worker = loadWorker([], {});
  const log = { navs: [], sent: [], cancels: [], injected: 0, diags: [] };
  const tabs = o.tabs || [{ id: 7, url: "https://app.slack.com/client/E0GRID01/C0ELSEWHERE" }];
  const updated = new Set();
  Object.assign(worker, inOrder());
  worker.workerDiag = (type, fields) => log.diags.push(Object.assign({ type }, fields));
  Object.assign(worker.chrome.tabs, {
    query: (_filter, cb) => cb(tabs),
    get: (id, cb) => cb(tabs.find((t) => t.id === id)),
    onUpdated: { addListener: (fn) => updated.add(fn), removeListener: (fn) => updated.delete(fn) },
    update: (id, change, cb) => {
      log.navs.push(change.url);
      cb();
      if (o.stuck) return;
      tabs.find((t) => t.id === id).url = change.url;
      [...updated].forEach((fn) => fn(id, { status: "complete" }));
    },
    sendMessage: (id, message, cb) => {
      if (message.type === "BENTO_CANCEL_SLACK") log.cancels.push(message.id);
      if (message.type === "BENTO_SEND_SLACK") {
        log.sent.push(id);
        if (o.absent && log.sent.length <= o.absent) {
          worker.chrome.runtime.lastError = { message: "Could not establish connection. Receiving end does not exist." };
          cb();
          worker.chrome.runtime.lastError = undefined;
          return;
        }
      }
      o.answer(message, cb, worker, id);
    },
  });
  worker.chrome.scripting = { executeScript: (_opts, cb) => { log.injected += 1; cb(); } };
  log.stored = {};
  worker.chrome.storage.local = { get: async (key) => ({ [key]: log.stored[key] }), set: async (items) => Object.assign(log.stored, plain(items)) };
  return { worker, log, updated };
}
const SLACK_THREAD = { id: 3, account: "E0GRID01", thread_id: "slack:1735241234.001200", slack_conv_id: "C0CHAN99", slack_channel: "1735241234.001200" };
const SLACK_DM = { id: 4, account: "E0GRID01", thread_id: "slack:D0ABC123", slack_conv_id: "D0ABC123", slack_channel: "D0ABC123" };
const sendOk = (m, reply) => { if (m.type === "BENTO_SEND_SLACK") reply({ ok: true, diag: { composerCleared: 1 } }); };
const settle = () => new Promise((r) => setTimeout(r, 30));
const notedSends = (log) => Object.entries(log.stored).filter(([key]) => key.startsWith("bentoSlackSent:")).map(([, sent]) => sent);
const LOOK = { open: false, unread: null, busy: false, sized: true }; // an idle tab, somewhere else

test("sendSlackDraft: opens the thread, sends once, then puts the tab back", async () => {
  const { worker, log, updated } = slackSendWorker({ answer: sendOk });
  assert.equal((await worker.sendSlackDraft(SLACK_THREAD)).ok, true);
  await settle();
  assert.deepEqual(log.navs, [
    "https://app.slack.com/client/E0GRID01/C0CHAN99/thread/C0CHAN99-1735241234.001200",
    "https://app.slack.com/client/E0GRID01/C0ELSEWHERE"]);
  assert.deepEqual(log.sent, [7]);
  assert.equal(updated.size, 0); // no navigation listener left behind
  const diag = log.diags[0];
  assert.deepEqual([diag.type, diag.navIssued, diag.urlAfterNavOk, diag.composerCleared], ["slack-send", 1, 1, 1]);
});

// As the server hands over a draft to someone picked from Slack's people search.
const SLACK_NEW = { id: 9, account: "E0GRID01", thread_id: "slack:new:U0DEE", slack_conv_id: "", slack_channel: "new:U0DEE", to: "Dee Dunn", body: "hi" };

test("sendSlackDraft: to someone he never wrote to, the DM with them is opened first and the message goes into it (a2941)", async () => {
  const asked = [];
  const typed = [];
  const { worker, log } = slackSendWorker({ answer: (m, reply) => {
    if (m.type === "BENTO_SLACK_LOOK") reply(LOOK);
    if (m.type === "BENTO_SLACK_DM") { asked.push([m.account, m.user]); reply({ ok: true, error: "", cid: "D0NEW01" }); }
    if (m.type === "BENTO_SEND_SLACK") typed.push([m.draft.id, m.draft.slack_channel, m.draft.body]);
    sendOk(m, reply);
  } });
  assert.equal((await worker.sendSlackDraft(SLACK_NEW)).ok, true);
  await settle();
  assert.deepEqual(asked, [["E0GRID01", "U0DEE"]]);
  assert.deepEqual(typed, [[9, "D0NEW01", "hi"]]);
  assert.deepEqual(log.navs, []); // the page opens it as it stands (a2964)
  assert.deepEqual(notedSends(log).map(({ cid, root, dm }) => [cid, root, dm]), [["D0NEW01", "", true]]); // so it shows in Bento
});

test("sendSlackDraft: with no DM to put it in, a message to someone new is never typed anywhere (a2941)", async () => {
  const outcome = async (said, o = {}) => {
    const { worker, log } = slackSendWorker({ ...o, answer: (m, reply) => {
      if (m.type === "BENTO_SLACK_LOOK") reply(o.quiet ? null : LOOK);
      if (m.type === "BENTO_SLACK_DM") reply(said);
      sendOk(m, reply);
    } });
    const sent = await worker.sendSlackDraft({ ...SLACK_NEW, ...o.draft });
    await settle();
    assert.deepEqual([sent.ok, log.sent, log.navs], [false, [], []]);
    return sent.error;
  };
  assert.equal(await outcome({ ok: false, error: "Slack conversations.open: user_disabled" }), "Slack conversations.open: user_disabled; nothing was sent");
  assert.equal(await outcome({ ok: true, error: "" }), "Slack didn't open the conversation; nothing was sent");
  assert.equal(await outcome(null), "Slack went quiet; nothing was sent");
  assert.equal(await outcome(null, { quiet: true }), "no answer from the Slack tab; nothing was sent");
  assert.equal(await outcome(null, { tabs: [] }), "no open Slack tab; nothing was sent");
  assert.match(await outcome(null, { draft: { thread_id: "slack:new:U0DEE,U0BOB" } }), /can't tell who this is for/);
});

test("drainPeople: a name typed for a Slack message is looked up in that workspace, and answered either way (a2941)", async () => {
  const people = [{ id: "U0DEE", name: "Dee Dunn", headline: "Baker", connected: true }];
  const look = async (o) => {
    const asked = [];
    const reports = [];
    const { worker } = slackSendWorker({ ...o, answer: (m, reply) => {
      if (m.type === "BENTO_SLACK_LOOK") reply(LOOK);
      if (m.type === "BENTO_SLACK_PEOPLE") { asked.push([m.account, m.name]); reply({ ok: true, error: "", people }); }
    } });
    worker.bentoFetch = async () => ({ ok: true, json: async () => ({ searches: [{ account: "E0GRID01", name: "Dee" }] }) });
    worker.postBestEffort = async (_path, body) => { reports.push(plain(body)); };
    await worker.drainPeople();
    return [asked, reports];
  };
  assert.deepEqual(await look({}), [[["E0GRID01", "Dee"]], [{ account: "E0GRID01", name: "Dee", people, error: "" }]]);
  assert.deepEqual(await look({ tabs: [] }), [[], [{ account: "E0GRID01", name: "Dee", people: [], error: "no open Slack tab" }]]);
});

test("a sent Slack message is read back once the tab is back where it was; one that wasn't sent is not (a2805)", async () => {
  const asked = [];
  const { worker, log } = slackSendWorker({ answer: (m, reply) => {
    sendOk(m, reply);
    if (m.type === "BENTO_SLACK_LOOK") reply(LOOK);
    if (m.type === "BENTO_SLACK_LIGHT") { asked.push([log.navs.length, notedSends(log).length]); reply({ ok: true }); }
  } });
  await worker.sendSlackDraft(SLACK_THREAD);
  await worker.sendSlackDraft(SLACK_DM);
  await settle();
  assert.deepEqual(notedSends(log).map(({ at, ...sent }) => sent), [
    { account: "E0GRID01", cid: "C0CHAN99", root: "1735241234.001200", dm: false }, { account: "E0GRID01", cid: "D0ABC123", root: "", dm: true }]);
  assert.ok(asked.length >= 1 && asked.every(([navs]) => navs % 2 === 0), "asked while the tab was away: " + JSON.stringify(asked));
  assert.equal(asked.at(-1)[1], 2);
  worker.chrome.storage.local.set = async () => { throw new Error("storage is full"); };
  assert.equal((await worker.sendSlackDraft(SLACK_DM)).ok, true); // it did go out, so it must not be sent again
  const failed = slackSendWorker({ answer: (m, reply) => {
    assert.notEqual(m.type, "BENTO_SLACK_LIGHT");
    if (m.type === "BENTO_SEND_SLACK") reply({ ok: false, error: "nothing was sent" });
  } });
  await failed.worker.sendSlackDraft(SLACK_DM);
  await settle();
  assert.deepEqual(notedSends(failed.log), []);
});

test("sendSlackDraft: a reply on one message of a group DM opens that thread, and is read back as the group DM's (a2910)", async () => {
  const { worker, log } = slackSendWorker({ answer: sendOk });
  const sent = await worker.sendSlackDraft({ id: 5, account: "E0GRID01", thread_id: "slack:C0GROUP1", slack_conv_id: "C0GROUP1", slack_channel: "1735241234.001200" });
  await settle();
  assert.equal(sent.ok, true);
  assert.equal(log.navs[0], "https://app.slack.com/client/E0GRID01/C0GROUP1/thread/C0GROUP1-1735241234.001200");
  assert.deepEqual(notedSends(log).map(({ cid, root, dm }) => [cid, root, dm]), [["C0GROUP1", "1735241234.001200", true]]);
});

test("every alarm asks Slack for the light read, and for the full one when it is due (a2805)", async () => {
  const slackSent = [];
  const worker = loadSweepWorker(slackSent);
  await worker.maybeSlackBackfillOnAlarm();
  await settle();
  assert.deepEqual(slackSent.sort(), ["BENTO_SLACK_BACKFILL", "BENTO_SLACK_LIGHT"]);
  worker.chrome.storage.session.get = async () => ({ bentoLastSlackBackfill: Date.now() });
  await worker.maybeSlackBackfillOnAlarm();
  await settle();
  assert.deepEqual(slackSent.filter((type) => type === "BENTO_SLACK_LIGHT").length, 2);
  assert.equal(slackSent.length, 3);
});

// A page that can't open a thread as it stands, and sends once its address has been loaded. ``asks`` notes each request.
const needsLoading = (look, asks) => (m, reply) => {
  if (m.type === "BENTO_SLACK_LOOK") reply({ ...LOOK, ...look });
  if (m.type !== "BENTO_SEND_SLACK") return;
  asks.push(m.inPage);
  reply(m.inPage ? { ok: false, unopened: true, error: "nothing was sent" } : { ok: true });
};

test("sendSlackDraft: a thread reply doesn't load Slack again when the page can open the thread (a2955)", async () => {
  const asks = [];
  const { worker, log } = slackSendWorker({ answer: (m, reply) => {
    if (m.type === "BENTO_SLACK_LOOK") reply(LOOK);
    if (m.type === "BENTO_SEND_SLACK") { asks.push(m.inPage); reply({ ok: true, diag: { openedInPage: 1 } }); }
  } });
  assert.equal((await worker.sendSlackDraft(SLACK_THREAD)).ok, true);
  await settle();
  assert.deepEqual([asks, log.navs], [[true], []]);
  assert.deepEqual([log.diags[0].openedInPage, log.diags[0].navIssued], [1, 0]);
});

test("sendSlackDraft: the next send waits for the page to go back from a thread it opened (a2955)", async () => {
  // Opening the thread moved the tab to its channel, and the page takes a moment to leave it again.
  const tabs = [{ id: 7, url: "https://app.slack.com/client/E0GRID01/C0ELSEWHERE" }];
  const from = [];
  const { worker } = slackSendWorker({ tabs, answer: (m, reply, w) => {
    if (m.type === "BENTO_SLACK_LOOK") reply(LOOK);
    if (m.type === "BENTO_SLACK_LIGHT") reply({ ok: true }); // the read between the two takes no time
    if (m.type !== "BENTO_SEND_SLACK") return;
    from.push(tabs[0].url.replace(/.*E0GRID01\//, ""));
    if (m.draft.id === SLACK_THREAD.id) {
      tabs[0].url = "https://app.slack.com/client/E0GRID01/C0CHAN99";
      w.setTimeout(() => { tabs[0].url = "https://app.slack.com/client/E0GRID01/C0ELSEWHERE"; }, 100);
    }
    reply({ ok: true });
  } });
  await worker.sendSlackDraft(SLACK_THREAD);
  await worker.sendSlackDraft({ id: 6, account: "E0GRID01", thread_id: "slack:C0CHAN99", slack_conv_id: "C0CHAN99", slack_channel: "C0CHAN99" });
  assert.deepEqual(from, ["C0ELSEWHERE", "C0ELSEWHERE"]);
});

test("sendSlackDraft: a plain message too is opened by the page where it can be, with nothing loaded (a2964)", async () => {
  const { worker, log } = slackSendWorker({ answer: (m, reply) => {
    if (m.type === "BENTO_SLACK_LOOK") reply({ ...LOOK, reading: true });
    sendOk(m, reply);
  } });
  assert.equal((await worker.sendSlackDraft(SLACK_DM)).ok, true);
  await settle();
  assert.deepEqual([log.sent.length, log.navs], [1, []]);
});

test("sendSlackDraft: a thread the page can't open is loaded, even during a read, sent once, and the tab put back (a2955)", async () => {
  const asks = [];
  const { worker, log } = slackSendWorker({ answer: needsLoading({ reading: true }, asks) });
  const sent = await worker.sendSlackDraft(SLACK_THREAD);
  await settle();
  assert.deepEqual([sent.ok, sent.retry, asks], [true, false, [true, false]]);
  assert.deepEqual(log.navs.map((u) => u.replace(/.*E0GRID01\//, "")), ["C0CHAN99/thread/C0CHAN99-1735241234.001200", "C0ELSEWHERE"]);
});

test("sendSlackDraft: a page that failed to send in a thread for any other reason is not asked again (a2955)", async () => {
  for (const said of [{ ok: false, error: "unsent text" }, { ok: false, maybe_sent: true, error: "check Slack" }, { ok: false, retry: true, error: "Slack is in use" }]) {
    const { worker, log } = slackSendWorker({ answer: (m, reply) => {
      if (m.type === "BENTO_SLACK_LOOK") reply(LOOK);
      if (m.type === "BENTO_SEND_SLACK") reply(said);
    } });
    worker.drainSends = () => undefined;
    assert.equal((await worker.sendSlackDraft(SLACK_THREAD)).error, said.error);
    assert.deepEqual([log.sent.length, log.navs], [1, []]);
  }
});

test("sendSlackDraft: a DM already open is not reloaded; a thread is, by a tab that doesn't say what it shows", async () => {
  const at = (conv) => [{ id: 7, url: "https://app.slack.com/client/E0GRID01/" + conv }];
  const dm = slackSendWorker({ answer: sendOk, tabs: at("D0ABC123") });
  await dm.worker.sendSlackDraft(SLACK_DM);
  assert.deepEqual(dm.log.navs, []);
  // The address never says whether a thread is open, so its channel being open is not enough.
  const thread = slackSendWorker({ answer: sendOk, tabs: at("C0CHAN99") });
  await thread.worker.sendSlackDraft(SLACK_THREAD);
  assert.match(thread.log.navs[0], /\/thread\//);
});

test("sendSlackDraft: a send that never confirms is called off in the tab and says which stage it reached", async () => {
  let answerSend;
  const { worker, log } = slackSendWorker({ answer: (m, reply) => {
    if (m.type === "BENTO_SEND_SLACK") answerSend = reply;
    if (m.type === "BENTO_CANCEL_SLACK") answerSend({ ok: false, error: "nothing was sent", diag: { editorFound: 1 } });
  } });
  const r = await worker.sendSlackDraft(SLACK_DM);
  assert.deepEqual([r.ok, r.error], [false, "nothing was sent"]);
  assert.deepEqual(log.cancels, [4]);
  assert.equal(log.diags[0].editorFound, 1);
});

test("sendSlackDraft: a tab that never answers, even to the cancel, still fails back to a draft", async () => {
  const { worker } = slackSendWorker({ answer: () => undefined });
  const r = await worker.sendSlackDraft(SLACK_DM);
  assert.equal(r.ok, false);
  assert.match(r.error, /check Slack before retrying/);
});

test("sendSlackDraft: a page that never loads is never handed the draft", async () => {
  const { worker, log } = slackSendWorker({ answer: sendOk, stuck: true });
  const r = await worker.sendSlackDraft(SLACK_DM);
  assert.match(r.error, /nothing was sent/);
  await settle();
  assert.deepEqual(log.sent, []);
});

test("sendSlackDraft: injects and asks again only when no script was there to take the draft", async () => {
  const missing = slackSendWorker({ answer: sendOk, absent: 1 });
  assert.equal((await missing.worker.sendSlackDraft(SLACK_DM)).ok, true);
  assert.deepEqual([missing.log.injected, missing.log.sent.length], [1, 2]);
  // The tab took the draft and then died: it may have sent, so it is never handed over twice.
  const died = slackSendWorker({ answer: (m, reply, worker) => {
    worker.chrome.runtime.lastError = { message: "The message channel closed before a response was received." };
    reply();
    worker.chrome.runtime.lastError = undefined;
  } });
  const r = await died.worker.sendSlackDraft(SLACK_DM);
  assert.match(r.error, /check Slack before retrying/);
  assert.deepEqual([died.log.injected, died.log.sent.length], [0, 1]);
});

test("sendSlackDraft: the tab in the draft's workspace is used, never a discarded one", async () => {
  const { worker, log } = slackSendWorker({ answer: sendOk, tabs: [
    { id: 1, url: "https://app.slack.com/client/E0GRID01/D0ABC123", discarded: true },
    { id: 2, url: "https://app.slack.com/client/T0OTHER1/C0AAA" },
    { id: 3, url: "https://app.slack.com/client/E0GRID01/D0ABC123" }] });
  await worker.sendSlackDraft(SLACK_DM);
  assert.deepEqual(log.sent, [3]);
  const none = slackSendWorker({ answer: sendOk, tabs: [] });
  assert.equal((await none.worker.sendSlackDraft(SLACK_DM)).error, "no open Slack tab");
});

test("sendSlackDraft: a second send waits until the tab is back where it was", async () => {
  const { worker, log } = slackSendWorker({ answer: sendOk });
  await worker.sendSlackDraft(SLACK_DM);
  await worker.sendSlackDraft(SLACK_THREAD);
  await settle();
  assert.deepEqual(log.navs.map((u) => u.replace(/.*E0GRID01\//, "")), [
    "D0ABC123", "C0ELSEWHERE", "C0CHAN99/thread/C0CHAN99-1735241234.001200", "C0ELSEWHERE"]);
});

test("sendSlackDraft: a tab Scott has since moved himself is left where he put it", async () => {
  const tabs = [{ id: 7, url: "https://app.slack.com/client/E0GRID01/C0ELSEWHERE" }];
  const { worker, log } = slackSendWorker({ tabs, answer: (m, reply) => {
    if (m.inPage) { reply({ ok: false, unopened: true, error: "nothing was sent" }); return; }
    tabs[0].url = "https://app.slack.com/client/E0GRID01/C0HISPICK";
    reply({ ok: true });
  } });
  await worker.sendSlackDraft(SLACK_DM);
  await settle();
  assert.equal(log.navs.length, 1);
});

// performSourceControl (a2881): the worker acts on a web-UI source control a content script relayed. A fake
// chrome records the tabs created/removed, scripts injected, tabs poked and the outcome toasts. chrome.tabs.query
// answers per driver match (MV3 promise form, as performSourceControl awaits it) and returns [] for anything else.
function loadControlWorker(tabsForMatch) {
  const noop = () => undefined;
  const listener = { addListener: noop };
  const rec = { created: [], removed: [], injected: [], notes: [], poked: [] };
  const chrome = {
    runtime: { onMessage: listener, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { get: noop, create: noop, onAlarm: listener },
    action: { onClicked: listener },
    notifications: { create: (what) => rec.notes.push(what.message) },
    windows: { update: noop },
    scripting: { executeScript: ({ target, files }, cb) => { rec.injected.push({ tabId: target.tabId, files }); if (cb) cb(); } },
    storage: { local: { get: noop, set: () => Promise.resolve() },
      session: { get: () => Promise.resolve({}), set: () => Promise.resolve() } },
    tabs: {
      query: (filter, cb) => {
        const tabs = (tabsForMatch && tabsForMatch[filter.url]) || [];
        return cb ? cb(tabs) : Promise.resolve(tabs);
      },
      create: (opts, cb) => { rec.created.push(opts); if (cb) cb({ id: 999 }); },
      remove: (id, cb) => { rec.removed.push(id); if (cb) cb(); },
      update: (id, what, cb) => { if (cb) cb({ windowId: 1 }); },
      sendMessage: (id, message, cb) => { rec.poked.push({ id: id, type: message.type, manual: message.manual }); if (cb) cb(); },
      reload: noop,
    },
  };
  const fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
  const context = vm.createContext({ chrome, console, setTimeout: workerTimeout, clearTimeout, URL, TextEncoder, fetch });
  context.importScripts = (name) => vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  context.__rec = rec;
  return context;
}

test("performSourceControl: open_tab is refused for Google Messages — no tab created, a toast says so (a2881)", async () => {
  const worker = loadControlWorker({ "https://messages.google.com/*": [] });
  await worker.performSourceControl({ driver: "messages", url_key: "", action: "open_tab" });
  assert.deepEqual(worker.__rec.created, []); // #46: Bento never opens a Messages tab
  assert.equal(worker.__rec.notes.length, 1);
  assert.match(worker.__rec.notes[0], /never opened/);
});

test("performSourceControl: open_tab for Messenger with no tab opens a background tab (a2881)", async () => {
  const worker = loadControlWorker({ "https://www.messenger.com/*": [] });
  await worker.performSourceControl({ driver: "messenger", url_key: "", action: "open_tab" });
  assert.equal(worker.__rec.created.length, 1);
  assert.equal(worker.__rec.created[0].active, false); // opened in the background
  assert.equal(worker.__rec.created[0].url, "https://www.messenger.com/"); // accountUrlOf("") fallback
  assert.match(worker.__rec.notes[0], /Opened Messenger/);
});

test("performSourceControl: open_tab brings an already-open tab forward rather than opening another (a2881)", async () => {
  const worker = loadControlWorker({ "https://www.messenger.com/*": [{ id: 5 }] });
  await worker.performSourceControl({ driver: "messenger", url_key: "", action: "open_tab" });
  assert.deepEqual(worker.__rec.created, []);
  assert.match(worker.__rec.notes[0], /Brought the Messenger tab forward/);
});

test("performSourceControl: close_duplicates keeps the one tab Bento uses and removes the rest (a2881)", async () => {
  const tabs = [{ id: 1 }, { id: 2, autoDiscardable: false }, { id: 3 }];
  const worker = loadControlWorker({ "https://mail.google.com/*": tabs });
  await worker.performSourceControl({ driver: "gmail", action: "close_duplicates" });
  assert.deepEqual(worker.__rec.removed.sort((a, b) => a - b), [1, 3]); // the kept tab 2 survives
  assert.match(worker.__rec.notes[0], /Closed 2 extra Gmail tabs/);
});

test("performSourceControl: close_duplicates with one tab closes nothing (a2881)", async () => {
  const worker = loadControlWorker({ "https://mail.google.com/*": [{ id: 1 }] });
  await worker.performSourceControl({ driver: "gmail", action: "close_duplicates" });
  assert.deepEqual(worker.__rec.removed, []);
  assert.match(worker.__rec.notes[0], /No extra Gmail tabs/);
});

test("performSourceControl: wake runs the keep-awake pass for the driver and toasts (a2881)", async () => {
  const worker = loadControlWorker({});
  const waked = [];
  worker.tendTabs = async (platform, wake) => { waked.push([platform, wake]); };
  await worker.performSourceControl({ driver: "slack", action: "wake" });
  assert.deepEqual(waked, [["slack", true]]);
  assert.match(worker.__rec.notes[0], /Waking the Slack tab/);
});

test("performSourceControl: read_now pokes awake tabs to scrape, skipping asleep ones (a2881)", async () => {
  const tabs = [{ id: 1 }, { id: 2, discarded: true }];
  const worker = loadControlWorker({ "https://mail.google.com/*": tabs });
  await worker.performSourceControl({ driver: "gmail", action: "read_now" });
  assert.deepEqual(worker.__rec.poked, [{ id: 1, type: "BENTO_SCRAPE_NOW", manual: true }]); // tab 2 is discarded
  assert.match(worker.__rec.notes[0], /Reading Gmail now/);
});

test("performSourceControl: reattach re-injects the driver's scripts and never reloads (a2881)", async () => {
  const worker = loadControlWorker({ "https://www.linkedin.com/messaging/*": [{ id: 7 }] });
  await worker.performSourceControl({ driver: "linkedin", action: "reattach" });
  assert.deepEqual(plain(worker.__rec.injected), [{ tabId: 7, files: BENTO_DRIVERS.linkedin.scripts }]);
  assert.match(worker.__rec.notes[0], /Re-attached to the LinkedIn tab/);
});

test("performSourceControl: an unknown driver or action does nothing (a2881)", async () => {
  const worker = loadControlWorker({});
  await worker.performSourceControl({ driver: "nope", action: "wake" });
  await worker.performSourceControl({ driver: "gmail", action: "fly" });
  assert.deepEqual([worker.__rec.created, worker.__rec.removed, worker.__rec.injected, worker.__rec.notes], [[], [], [], []]);
});

// --- BENTO_LOOPBACK: the worker proxies the content scripts' loopback sync fetches (a2894) ------------
// A content script on a public site can't reach 127.0.0.1 (Chrome's Local Network Access block), so it asks
// the worker. The worker may fetch ONLY the two sync paths on the loopback origin and relays {status, body};
// anything else is refused without a fetch, so the relay never becomes an open proxy from page script.
const WAIT = "http://127.0.0.1:8765/api/sync/wait?v=1";
const HANDLED = "http://127.0.0.1:8765/api/sync/handled?v=1";

test("BENTO_LOOPBACK: relays the sync/wait body and status from the worker's own fetch", async () => {
  const worker = loadWorker([], {});
  const calls = [];
  worker.fetch = async (url, opts) => { calls.push({ url, method: opts.method }); return { status: 200, text: async () => '{"sync":true}' }; };
  const reply = await sendToWorker(worker, { type: "BENTO_LOOPBACK", url: WAIT, method: "GET" });
  assert.equal(reply.status, 200);
  assert.equal(reply.body, '{"sync":true}');
  assert.deepEqual(calls, [{ url: WAIT, method: "GET" }]); // fetched the url as given, ?v= and all
});

test("BENTO_LOOPBACK: POSTs the sync/handled ack", async () => {
  const worker = loadWorker([], {});
  let seen;
  worker.fetch = async (url, opts) => { seen = { url, method: opts.method }; return { status: 204, text: async () => "" }; };
  const reply = await sendToWorker(worker, { type: "BENTO_LOOPBACK", url: HANDLED, method: "POST" });
  assert.equal(reply.status, 204);
  assert.equal(reply.body, "");
  assert.deepEqual(seen, { url: HANDLED, method: "POST" });
});

test("BENTO_LOOPBACK: a 426 rides back as a status, not a throw -- the content script stops the poll itself", async () => {
  const worker = loadWorker([], {});
  worker.fetch = async () => ({ status: 426, text: async () => "" });
  const reply = await sendToWorker(worker, { type: "BENTO_LOOPBACK", url: WAIT, method: "GET" });
  assert.equal(reply.status, 426);
  assert.equal(reply.body, "");
});

test("BENTO_LOOPBACK: a path off the allow-list is refused without any fetch", async () => {
  const worker = loadWorker([], {});
  let fetched = false;
  worker.fetch = async () => { fetched = true; return { status: 200, text: async () => "" }; };
  for (const bad of [
    "http://127.0.0.1:8765/api/ingest?v=1", // a real Bento path, but not a sync one
    "http://127.0.0.1:8765/api/accounts",
    "http://127.0.0.1:8765/",
  ]) {
    const reply = await sendToWorker(worker, { type: "BENTO_LOOPBACK", url: bad, method: "GET" });
    assert.match(reply.error, /not allowed/, bad);
  }
  assert.equal(fetched, false, "a refused path never reaches fetch");
});

test("BENTO_LOOPBACK: a non-loopback origin is refused even on an allowed path (no open proxy)", async () => {
  const worker = loadWorker([], {});
  let fetched = false;
  worker.fetch = async () => { fetched = true; return { status: 200, text: async () => "" }; };
  for (const bad of [
    "http://evil.example.com/api/sync/wait",  // off host
    "http://127.0.0.1:9999/api/sync/wait",    // loopback, wrong port
    "https://127.0.0.1:8765/api/sync/wait",   // loopback, wrong scheme
  ]) {
    const reply = await sendToWorker(worker, { type: "BENTO_LOOPBACK", url: bad, method: "GET" });
    assert.match(reply.error, /not allowed/, bad);
  }
  assert.equal(fetched, false);
});

test("BENTO_LOOPBACK: an unparseable url is refused", async () => {
  const worker = loadWorker([], {});
  const reply = await sendToWorker(worker, { type: "BENTO_LOOPBACK", url: "not a url", method: "GET" });
  assert.match(reply.error, /invalid/);
});

test("BENTO_LOOPBACK: a worker-side fetch failure relays as {error} so the poll backs off", async () => {
  const worker = loadWorker([], {});
  worker.fetch = async () => { throw new TypeError("Failed to fetch"); };
  const reply = await sendToWorker(worker, { type: "BENTO_LOOPBACK", url: WAIT, method: "GET" });
  assert.match(reply.error, /Failed to fetch/);
});

test("sendSlackDraft: words unsent in ANY Slack tab stop the send, whichever tab would have done it (a2904)", async () => {
  // As it happened: one tab had the conversation open and empty, the other held what Scott had typed.
  const tabs = [1, 2].map((id) => ({ id, url: "https://app.slack.com/client/E0GRID01/D0ABC123" }));
  const looks = { 1: { ...LOOK, open: true, unsent: false }, 2: { ...LOOK, open: true, unsent: true } };
  const wants = [];
  const answer = (m, reply, _w, id) => {
    if (m.type === "BENTO_SLACK_LOOK") { wants.push(m.want); reply(looks[id]); } else sendOk(m, reply);
  };
  const { worker, log } = slackSendWorker({ tabs, answer });
  const r = await worker.sendSlackDraft(SLACK_DM);
  assert.deepEqual([r.ok, r.retry, !!r.maybe_sent, log.sent, log.navs], [false, false, false, [], []]);
  assert.match(r.error, /unsent text/);
  assert.deepEqual(wants, ["D0ABC123", "D0ABC123"]);
  looks[2].unsent = false;
  assert.equal((await worker.sendSlackDraft(SLACK_DM)).ok, true);
  assert.equal(log.sent.length, 1);
});

// --- Files on Slack messages (a2903) ---------------------------------------------------------------------

// A worker told of one batch, with ``answer(url)`` for Slack's file server. Resolves what went to Bento and was asked.
async function slackFilesWorker(files, wanted, answer) {
  const worker = loadWorker([], {});
  const log = { posts: [], asked: [], diags: [] };
  Object.assign(worker, { AbortSignal, btoa, workerDiag: (type, fields) => log.diags.push({ type, ...plain(fields) }),
    fetch: async (url, opts) => { log.asked.push([url, opts.credentials]); return answer(url); },
    bentoFetch: async (path, opts) => { log.posts.push([path, JSON.parse(opts.body)]); return { ok: true, json: async () => ({ stored: true }) }; } });
  log.again = () => worker.fetchFiles("slack", [{ source_message_id: "1.2", files }, { source_message_id: "1.3" }], wanted, 7);
  await log.again();
  return log;
}
const FILE_URL = "https://files.slack.com/files-pri/T0-F0A/notes.txt";
const slackFile = (bytes, type, url = FILE_URL) => ({ ok: true, url, headers: { get: () => type },
  arrayBuffer: async () => new Uint8Array(bytes).buffer });

test("Slack files: only what Bento asked for is fetched, as him, and handed over with its message", async () => {
  const files = [{ id: "F0A", url: FILE_URL, mime: "text/plain" }, { id: "F0B", url: FILE_URL }, { id: "F0C", url: "" }];
  const log = await slackFilesWorker(files, ["F0A", "F0C"], () => slackFile([104, 105, 255], "text/plain"));
  assert.deepEqual(log.asked, [[FILE_URL, "include"]]);
  assert.deepEqual(log.posts, [["/api/slack-files", { source: "slack", message: "1.2", id: "F0A", data: Buffer.from([104, 105, 255]).toString("base64") }]]);
  assert.deepEqual(log.diags, [{ type: "slack-files", asked: 1, stored: 1 }]);
});

test("Slack files: a sign-in page, another site or a refusal is never stored, and is given up after three tries", async () => {
  const file = { id: "F0A", url: FILE_URL, mime: "text/plain" };
  for (const answer of [() => slackFile([60], "text/html; charset=utf-8"), () => slackFile([1], "text/plain", "https://example.slack.com/signin"),
    () => ({ ok: false, status: 403 })]) {
    const log = await slackFilesWorker([file], ["F0A"], answer);
    for (let n = 0; n < 4; n++) await log.again();
    assert.deepEqual([log.posts, log.asked.length], [[], 3]);
  }
  const elsewhere = await slackFilesWorker([{ ...file, url: "https://files.slack.com.example.net/x" }], ["F0A"], () => slackFile([1], "text/plain"));
  assert.deepEqual([elsewhere.asked, elsewhere.posts], [[], []]);
});

test("Slack files: one of exactly 25 MB is handed over, and one a byte bigger is not (a3046)", async () => {
  const file = { id: "F0A", url: FILE_URL, mime: "text/plain" };
  const sized = async (size) => (await slackFilesWorker([file], ["F0A"], () => ({ ...slackFile([], "text/plain"), arrayBuffer: async () => new ArrayBuffer(size) }))).posts;
  const [[, post]] = await sized(25 * 1024 * 1024);
  assert.equal(Buffer.from(post.data, "base64").length, 25 * 1024 * 1024);
  assert.deepEqual(await sized(25 * 1024 * 1024 + 1), []);
});

test("LinkedIn files: the tab the batch came from fetches them, and one it can't is not stored (a2924)", async () => {
  const worker = loadWorker([], {});
  const asked = [], posts = [], diags = [];
  const answers = { "/a": { data: "aGk=" }, "/b": { error: "LinkedIn answered with a page" }, "/c": undefined };
  Object.assign(worker, { workerDiag: (type, fields) => diags.push({ type, ...plain(fields) }),
    fetch: () => assert.fail("the worker itself asks LinkedIn for nothing"),
    bentoFetch: async (path, opts) => { posts.push([path, JSON.parse(opts.body)]); return { ok: true, json: async () => ({ stored: true }) }; } });
  worker.chrome.tabs.sendMessage = (tabId, message, reply) => { asked.push([tabId, plain(message)]); reply(answers[message.file.url]); };
  const files = ["a", "b", "c", "d"].map((x) => ({ id: "M2-x_" + x, url: "/" + x, mime: "application/pdf" }));
  await worker.fetchFiles("linkedin", [{ source_message_id: "M2-x", files }], ["M2-x_a", "M2-x_b", "M2-x_c"], 7);
  assert.deepEqual(asked[0], [7, { type: "BENTO_LI_FILE", file: { url: "/a", mime: "application/pdf" } }]);
  assert.equal(asked.length, 3);
  assert.deepEqual(posts, [["/api/slack-files", { source: "linkedin", message: "M2-x", id: "M2-x_a", data: "aGk=" }]]);
  assert.deepEqual(diags, [{ type: "linkedin-files", asked: 3, stored: 1 }]);
});

// A LinkedIn tab whose file fetch gives ``answers`` in turn, the last for good. Resolves what was asked and stored after
// the batch named the file and ``alarms`` five-minute alarms went by.
async function lostLinkedinFile(answers, alarms, tabs = [{ id: 7, on: "linkedin" }]) {
  const { worker, alarm } = tabWorker(tabs);
  const log = { asked: [], stored: [] };
  const tell = worker.chrome.tabs.sendMessage;
  worker.chrome.tabs.sendMessage = (id, message, cb) => {
    if (message.type !== "BENTO_LI_FILE") return tell(id, message, cb);
    log.asked.push([id, plain(message.file)]);
    return cb(answers[Math.min(log.asked.length, answers.length) - 1]);
  };
  const fetchNow = worker.bentoFetch;
  worker.bentoFetch = async (path, opts) => {
    if (path !== "/api/slack-files") return fetchNow(path, opts);
    log.stored.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ stored: true }) };
  };
  const files = [{ id: "M2-x_0", name: "plan.pdf", url: "/plan", mime: "application/pdf" }];
  await worker.fetchFiles("linkedin", [{ source_message_id: "M2-x", files }], ["M2-x_0"], 7);
  for (let n = 0; n < alarms; n++) {
    alarm();
    await settle();
  }
  return log;
}

test("LinkedIn files: one that couldn't be fetched is asked for again by itself until Bento has it (a2926)", async () => {
  const lost = { error: "Failed to fetch" };
  const log = await lostLinkedinFile([lost, { data: "aGk=" }], 3);
  assert.deepEqual(log.asked, Array(2).fill([7, { url: "/plan", mime: "application/pdf" }])); // and then no more
  assert.deepEqual(log.stored, [{ source: "linkedin", message: "M2-x", id: "M2-x_0", data: "aGk=" }]);
  const never = await lostLinkedinFile([lost], 5);
  assert.deepEqual([never.asked.length, never.stored], [3, []]); // it is given up on as before
  const closed = await lostLinkedinFile([lost], 2, [{ id: 1, on: "gmail" }]);
  assert.equal(closed.asked.length, 1); // no LinkedIn tab to ask: it waits
});

test("Messenger files: only the tab that holds one is asked, and asked again when Bento didn't get it (a2936)", async () => {
  const { worker, alarm } = tabWorker([{ id: 4, on: "messenger" }, { id: 7, on: "messenger" }]);
  const asked = [], stored = [];
  const tell = worker.chrome.tabs.sendMessage;
  worker.chrome.tabs.sendMessage = (id, message, cb) => {
    if (message.type !== "BENTO_MSGR_FILE") return tell(id, message, cb);
    asked.push([id, plain(message.file)]);
    return cb({ data: "aGk=" });
  };
  const fetchNow = worker.bentoFetch;
  worker.bentoFetch = async (path, opts) => {
    if (path !== "/api/slack-files") return fetchNow(path, opts);
    if (asked.length === 1) throw new Error("Bento is restarting");
    stored.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ stored: true }) };
  };
  const files = [{ id: "M42_a_0", name: "plan.txt", url: "blob:a", mime: "text/plain" }];
  await worker.fetchFiles("messenger", [{ source_message_id: "M42_a", files }], ["M42_a_0"], 7);
  for (let n = 0; n < 3; n++) { alarm(); await settle(); }
  assert.deepEqual(asked, Array(2).fill([7, { url: "blob:a", mime: "text/plain" }]));
  assert.deepEqual(stored, [{ source: "messenger", message: "M42_a", id: "M42_a_0", data: "aGk=" }]);
});

// A Google Messages conversation with one file, as the live page had it on 2027-01-01 (a2993), with a made-up name and
// contents: pressing the file's button has the page post it to the hidden frame that saves it, in this message's shape.
const TEXTED_FILE = `<mws-message-wrapper msg-id="m-1" is-outgoing="false"><mws-file-message-part><mws-file-download data-e2e-file="">
<div class="file-info"><div class="filename">plan, v2.txt</div><div class="file-size">9 B</div></div>
<button mat-icon-button="" class="mdc-icon-button mat-mdc-icon-button download-button" aria-label="Download file attachment"></button>`;
const handOver = (name, words, type = "application/txt") => ({ code: "(the frame's own)", paramNames: ["blob", "filename"], values: [new Blob([words], { type }), name] });
function textedFilePage() {
  const worker = loadWorker([], {});
  const page = { worker, presses: 0, saved: [], timers: [], clicks: [] };
  class MessagePort { postMessage(message) { page.saved.push(message.values ? message.values[1] : message); } }
  page.untouched = MessagePort.prototype.postMessage;
  page.port = new MessagePort();
  const has = (part) => assert.ok(TEXTED_FILE.includes(part), part);
  const pick = (found) => (sel) => { assert.ok(sel in found, sel); return found[sel]; };
  ["<mws-message-wrapper", '<mws-file-download data-e2e-file=""', "<button", 'download-button"', 'class="filename"'].forEach(has);
  // As in a browser, pressing a button that is greyed out does nothing.
  page.button = { disabled: false, click: () => { if (page.button.disabled) return; page.presses += 1; if (page.onPress) page.onPress(); } };
  const named = (name) => ({ querySelector: (sel) => pick({ "button.download-button": page.button, ".filename": { textContent: name } })(sel) });
  page.files = [named(TEXTED_FILE.match(/class="filename">([^<]*)</)[1])];
  page.add = (name) => page.files.push(named(name));
  const bubble = { getAttribute: (n) => (n === "msg-id" ? TEXTED_FILE.match(/msg-id="([^"]*)"/)[1] : null), querySelectorAll: pick({ "mws-file-download[data-e2e-file]": page.files }) };
  Object.assign(worker, { MessagePort, Blob, window: worker, document: { querySelectorAll: pick({ "mws-message-wrapper": [bubble] }) },
    FileReader: class { readAsDataURL(blob) { blob.arrayBuffer().then((b) => { this.result = "data:" + blob.type + ";base64," + Buffer.from(b).toString("base64"); this.onload(); }); } },
    addEventListener: (_type, fn) => page.clicks.push(fn), removeEventListener: (_type, fn) => { page.clicks = page.clicks.filter((f) => f !== fn); },
    setTimeout: (fn, ms) => { page.timers.push({ fn, ms }); return page.timers.at(-1); }, clearTimeout: (timer) => { page.timers = page.timers.filter((t) => t !== timer); } });
  page.pressesHimself = () => page.clicks.forEach((fn) => fn({ isTrusted: true }));
  page.waitOver = () => page.timers.shift().fn();
  page.take = async (address = "m-1#0", most = 100) => plain(await worker.takeMessagesFile(address, 20000, most));
  page.clean = () => MessagePort.prototype.postMessage === page.untouched && !page.clicks.length && !page.timers.length;
  return page;
}

test("Google Messages files: the file is taken as the page hands it over, and the browser never gets it (a2993)", async () => {
  const page = textedFilePage();
  page.onPress = () => { page.port.postMessage("something else"); page.port.postMessage(handOver("plan, v2.txt", "Line one\n")); };
  assert.deepEqual(await page.take(), { data: Buffer.from("Line one\n").toString("base64") });
  assert.deepEqual([page.presses, page.saved, page.clean()], [1, ["something else"], true]);
  page.port.postMessage(handOver("plan, v2.txt", "Line one\n")); // his own press afterwards saves it as ever
  assert.deepEqual(page.saved, ["something else", "plan, v2.txt"]);
  assert.deepEqual([await page.take("m-1#0", 3), page.clean()], [{ why: "too big" }, true]);
  for (const gone of ["m-2#0", "m-1#1", "m-1"]) assert.deepEqual(await page.take(gone), { why: "not drawn", unpressed: true });
  assert.equal(page.presses, 2);
});

test("Google Messages files: a download of his own, while Bento waits for its file, goes through (a2993)", async () => {
  const page = textedFilePage();
  const taken = page.take();
  page.pressesHimself();
  page.port.postMessage(handOver("holiday.pdf", "his"));
  page.port.postMessage(handOver("plan, v2.txt", "mine"));
  assert.deepEqual([await taken, page.saved, page.clean()], [{ data: Buffer.from("mine").toString("base64") }, ["holiday.pdf"], true]);
});

// Seen live on 2027-01-01: for 0.4 s after a PDF got its id its button was disabled, and a press then gave nothing.
test("Google Messages files: a button that is greyed out is waited for, and never pressed (a3022)", async () => {
  const page = textedFilePage();
  page.onPress = () => page.port.postMessage(handOver("plan, v2.txt", "pdf", "application/pdf"));
  page.button.disabled = true;
  const taken = page.take();
  for (let n = 0; n < 2; n++) { page.waitOver(); await settle(); }
  assert.deepEqual([page.presses, page.timers.length], [0, 1]); // still waiting
  page.button = { ...page.button, disabled: false }; // the page drew it again
  page.waitOver();
  assert.deepEqual([await taken, page.presses, page.clean()], [{ data: Buffer.from("pdf").toString("base64") }, 1, true]);
  page.button.disabled = true;
  const never = page.take();
  let waits = 0;
  for (; page.timers.length; waits += 1) { page.waitOver(); await settle(); }
  assert.deepEqual([await never, waits * 250], [{ why: "Google Messages wasn't ready to hand it over", unpressed: true }, 5000]);
  assert.deepEqual([page.presses, page.clean()], [1, true]);
  page.button.disabled = false;
  assert.deepEqual(await page.take(), { data: Buffer.from("pdf").toString("base64") }); // and nothing was held against it
});

test("Google Messages files: one that didn't come holds up no other, and is asked for again after a while (a3022)", async () => {
  const page = textedFilePage();
  page.add("holiday.pdf");
  page.add("plan, v2.txt");
  const first = page.take();
  page.waitOver();
  assert.deepEqual(await first, { why: "the page handed over nothing" });
  // Another file is taken, and the first one turning up just then is not mistaken for it.
  const second = page.take("m-1#1");
  page.port.postMessage(handOver("plan, v2.txt", "late"));
  page.port.postMessage(handOver("holiday.pdf", "other"));
  assert.deepEqual([await second, page.saved], [{ data: Buffer.from("other").toString("base64") }, []]);
  page.port.postMessage(handOver("plan, v2.txt", "his")); // nothing is awaited any more: this is his own download
  assert.deepEqual([page.saved, page.clicks, page.timers], [["plan, v2.txt"], [], []]);
  // Missed again: it and its namesake wait, but not for good.
  const again = page.take();
  page.waitOver();
  await again;
  assert.deepEqual(await page.take(), { why: "it didn't come when last asked for", unpressed: true });
  assert.deepEqual(await page.take("m-1#2"), { why: "another file of its name didn't come", unpressed: true });
  assert.equal(page.timers[0].ms, 120000);
  page.waitOver();
  page.onPress = () => page.port.postMessage(handOver("plan, v2.txt", "here"));
  for (const address of ["m-1#0", "m-1#2"]) assert.deepEqual(await page.take(address), { data: Buffer.from("here").toString("base64") });
});

test("Google Messages files: after a press that gave nothing that file isn't pressed again, and a late one is still kept back (a2993)", async () => {
  for (const himself of [false, true]) {
    const page = textedFilePage();
    const taken = page.take();
    page.waitOver();
    assert.deepEqual(await taken, { why: "the page handed over nothing" });
    assert.deepEqual([await page.take(), page.presses], [{ why: "it didn't come when last asked for", unpressed: true }, 1]);
    if (himself) page.pressesHimself();
    page.port.postMessage(handOver("plan, v2.txt", "late"));
    assert.deepEqual([page.saved, page.clean()], [himself ? ["plan, v2.txt"] : [], true]);
  }
});

// A worker with a Google Messages tab whose page answers the taking of a file with ``answers`` in turn, the last for good.
function textedFilesWorker(answers) {
  const { worker, alarm, hear } = tabWorker([{ id: 5, on: "messages" }]);
  const log = { worker, alarm, hear, asked: [], stored: [] };
  const script = worker.chrome.scripting.executeScript;
  worker.chrome.scripting.executeScript = (what, cb) => {
    if (what.func !== worker.takeMessagesFile) return script(what, cb);
    log.asked.push([what.target.tabId, what.world, what.args[0]]);
    log.most = what.args[2];
    return Promise.resolve(answers[Math.min(log.asked.length, answers.length) - 1]).then((result) => cb([{ result }]));
  };
  const fetchNow = worker.bentoFetch;
  worker.bentoFetch = async (path, opts) => {
    if (path === "/api/ingest") return { status: 200, ok: true, json: async () => ({ stored: 1, new: 0, files_wanted: ["Ma_1_0"] }) };
    if (path !== "/api/slack-files") return fetchNow(path, opts);
    log.stored.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ stored: true }) };
  };
  return log;
}
const TEXTED = [{ source_message_id: "Ma_1", files: [{ id: "Ma_1_0", name: "plan, v2.txt", mime: "", size: 9, url: "m-1#0" }] }];
const TEXTED_STORED = [{ source: "messages", message: "Ma_1", id: "Ma_1_0", data: "aGk=" }];

test("Google Messages files: one that isn't on screen waits for its conversation, and a failing one is given up on (a2993)", async () => {
  const away = { why: "not drawn", unpressed: true };
  const log = textedFilesWorker([away, away, away, away, { data: "aGk=" }]);
  await log.worker.fetchFiles("messages", TEXTED, ["Ma_1_0"], 5);
  for (let n = 0; n < 6; n++) { log.alarm(); await settle(); }
  assert.deepEqual(log.asked, Array(5).fill([5, "MAIN", "m-1#0"])); // and no more once Bento has it
  assert.deepEqual(log.stored, TEXTED_STORED);
  assert.equal(log.most, 25 * 1024 * 1024); // the largest it may take (a3046)
  const never = textedFilesWorker([{ why: "unreadable" }]);
  await never.worker.fetchFiles("messages", TEXTED, ["Ma_1_0"], 5);
  for (let n = 0; n < 5; n++) { never.alarm(); await settle(); }
  assert.deepEqual([never.asked.length, never.stored], [3, []]);
});

test("Google Messages files: its tab is answered once its files are in, so the walk stays till then (a2993)", async () => {
  let give;
  const log = textedFilesWorker([new Promise((resolve) => { give = resolve; })]);
  const replies = [];
  log.hear({ type: "BENTO_BATCH", source: "messages", account: "messages", messages: TEXTED }, { tab: { id: 5 } }, (r) => replies.push([plain(r), log.stored.length]));
  await settle();
  assert.deepEqual([log.asked.length, replies], [1, []]);
  give({ data: "aGk=" });
  await settle();
  assert.deepEqual([replies, log.stored], [[[{ ok: true, stored: 1 }, 1]], TEXTED_STORED]);
});

test("a search that can't reach a live tab says why, never that it isn't open, and wakes only a reloadable one (a2943, a2981)", async () => {
  const reasonFor = async (account, tabs, { fails = false } = {}) => {
    const worker = loadWorker([], {});
    const reports = [];
    const reloaded = []; // tab ids the worker reloaded to try to wake a reloadable source (a2981)
    const updated = []; // chrome.tabs.onUpdated listeners, driven to "complete" when a reload finishes
    worker.chrome.tabs.query = (_filter, cb) => {
      worker.chrome.runtime.lastError = fails ? { message: "no" } : undefined;
      cb(fails ? undefined : tabs); // the reload never revives it here, so a woken tab is still asleep on retry
      worker.chrome.runtime.lastError = undefined;
    };
    worker.chrome.tabs.sendMessage = () => assert.fail("a tab with no live page must not be messaged");
    worker.chrome.tabs.create = () => assert.fail("no tab may be opened");
    worker.chrome.tabs.onUpdated = { addListener: (fn) => updated.push(fn),
      removeListener: (fn) => { const at = updated.indexOf(fn); if (at >= 0) updated.splice(at, 1); } };
    worker.chrome.tabs.update = (_id, _props, cb) => { if (cb) cb(); };
    worker.chrome.tabs.reload = (id, cb) => { reloaded.push(id); if (cb) cb(); updated.slice().forEach((fn) => fn(id, { status: "complete" })); };
    worker.bentoFetch = async (path, opts) => {
      if (path.startsWith("/api/search/pending-accounts")) return { ok: true, json: async () => ({ accounts: [account] }) };
      if (path.startsWith("/api/search/pending")) return { ok: true, json: async () => ({ searches: [{ query: "dinner plans" }] }) };
      if (path.startsWith("/api/search/report")) reports.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({}) };
    };
    await worker.drainSearches();
    await drainedReports(reports, 1);
    assert.deepEqual([reports.length, reports[0].asked, reports[0].found], [1, false, 0]);
    return { reason: reports[0].reason, reloaded: reloaded };
  };
  // Messenger stands in for a searchable fixed-account service with one paired tab (Google Messages itself is no
  // longer searched on the web, a2943). Its sleeping tab is now woken in place and retried (a2981); if the reload
  // doesn't bring it back, the reason is still "asleep" (click it), never "no_tab" -- and Messages is never reloaded.
  const url = "https://www.messenger.com/t/1";
  assert.deepEqual(await reasonFor("messenger", [{ id: 1, url, discarded: true }]), { reason: "asleep", reloaded: [1] });
  assert.deepEqual(await reasonFor("messenger", [{ id: 1, url, status: "unloaded" }]), { reason: "asleep", reloaded: [1] }); // restored asleep after a restart
  assert.deepEqual(await reasonFor("messenger", []), { reason: "no_tab", reloaded: [] });
  assert.deepEqual(await reasonFor("messenger", [], { fails: true }), { reason: "failed", reloaded: [] }); // Chrome didn't say: no claim that there is none
  // An address-account service (Gmail) is never woken: with several accounts the sleeping tab may be another's,
  // so it proves nothing about this one and must not be reloaded.
  assert.deepEqual(await reasonFor("scott@example.com", [{ id: 1, url: "https://mail.google.com/mail/u/0/", discarded: true }]), { reason: "no_tab", reloaded: [] });
});

test("Google Messages is not searched on the web: a parked search never asks its tab (a2943)", async () => {
  // Its web app has no message search (Dolza 2 probe), so even if a search were parked for it the worker
  // must never drive the page -- no message, no open, no reload -- and simply reports it un-run.
  const worker = loadWorker([], {});
  const reports = [];
  worker.chrome.tabs.sendMessage = () => assert.fail("Google Messages has no web search: its tab must not be messaged");
  worker.chrome.tabs.create = () => assert.fail("no tab may be opened");
  worker.chrome.tabs.reload = () => assert.fail("no tab may be reloaded");
  worker.bentoFetch = async (path, opts) => {
    if (path.startsWith("/api/search/pending-accounts")) return { ok: true, json: async () => ({ accounts: ["messages"] }) };
    if (path.startsWith("/api/search/pending")) return { ok: true, json: async () => ({ searches: [{ query: "dinner plans" }] }) };
    if (path.startsWith("/api/search/report")) reports.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({}) };
  };
  await worker.drainSearches();
  await drainedReports(reports, 1);
  assert.deepEqual([reports.length, reports[0].asked, reports[0].found], [1, false, 0]);
});

test("BENTO_LOOPBACK: the worker relays an allow-listed sync url and refuses anything else (a2894, pre-review item 1)", async () => {
  // The single loopback handler (common.js syncFetch is its only caller) fetches only the two sync endpoints on
  // the loopback origin -- the allow-list is the security boundary, never an open proxy.
  const worker = loadWorker([], {});
  let fetched = null;
  worker.fetch = async (url, opts) => { fetched = { url, method: opts && opts.method }; return { status: 200, text: async () => '{"ok":true}' }; };

  const wait = "http://127.0.0.1:8765/api/sync/wait?v=1";
  const ok = await sendToWorker(worker, { type: "BENTO_LOOPBACK", url: wait, method: "POST" });
  assert.deepEqual([ok.status, ok.body], [200, '{"ok":true}']);
  assert.deepEqual([fetched.url, fetched.method], [wait, "POST"]);

  // A path not on the allow-list is refused without ever fetching, even on the loopback origin.
  fetched = null;
  const bad = await sendToWorker(worker, { type: "BENTO_LOOPBACK", url: "http://127.0.0.1:8765/api/accounts", method: "GET" });
  assert.match(bad.error, /not allowed/);
  assert.equal(fetched, null);

  // A different origin is refused too: a traversal or off-host url never relays.
  const off = await sendToWorker(worker, { type: "BENTO_LOOPBACK", url: "https://evil.example/api/sync/wait", method: "GET" });
  assert.match(off.error, /not allowed/);
  assert.equal(fetched, null);
});

test("postRows builds the ingest payload: defaults, truth/drafts/search flags, observedAt, and chunking (r5121333193)", async () => {
  const calls = [];
  const ctx = loadWorkerRecording(calls);
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ source_message_id: "m" + i }));
  const lastBody = () => calls[calls.length - 1].body;

  // Defaults: a plain inbox read passes only account + rows + labelTruth; the rest take their defaults.
  calls.length = 0;
  await ctx.postRows("a@example.com", rows(1), { labelTruth: false });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].path.endsWith("/api/ingest"));
  assert.equal(calls[0].method, "POST");
  let b = lastBody();
  assert.equal(b.account, "a@example.com");
  assert.equal(b.source, "gmail");
  assert.equal(b.view, "");
  assert.equal(b.drafts, false);
  assert.equal(b.search_query, "");
  assert.equal(b.gmail_label_truth, false);
  assert.equal(b.messages.length, 1);
  assert.ok(b.sent_at, "sent_at is always stamped");
  assert.ok(!("observed_at" in b), "no observedAt -> no observed_at");

  // A full inbox read marks the labels as truth, and a read's observed_at (an ISO stamp) rides through.
  calls.length = 0;
  await ctx.postRows("a@example.com", rows(1), { labelTruth: true, observedAt: "2027-01-02T03:04:05.000Z" });
  b = lastBody();
  assert.equal(b.gmail_label_truth, true);
  assert.equal(b.observed_at, "2027-01-02T03:04:05.000Z");

  // A drafts read files in Drafts, not Sent.
  calls.length = 0;
  await ctx.postRows("a@example.com", rows(1), { labelTruth: false, drafts: true });
  assert.equal(lastBody().drafts, true);

  // A search read carries its own source, view "search", and the phrase.
  calls.length = 0;
  await ctx.postRows("a@example.com", rows(1), { source: "slack", view: "search", searchQuery: "phrase" });
  b = lastBody();
  assert.equal(b.source, "slack");
  assert.equal(b.view, "search");
  assert.equal(b.search_query, "phrase");

  // More rows than INGEST_CHUNK (200) split into several posts, each a slice of the read.
  calls.length = 0;
  await ctx.postRows("a@example.com", rows(450), {});
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((c) => c.body.messages.length), [200, 200, 50]);
  assert.equal(calls[0].body.messages[0].source_message_id, "m0");
  assert.equal(calls[2].body.messages[49].source_message_id, "m449");
});
