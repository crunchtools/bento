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

// A worker whose Google Messages tabs answer (or do not) per tab id, so the ping-first routing and the
// transport-miss hold can be exercised. ``answers[tabId]`` is a function(message)->response for a tab
// that holds a live content script, or the string "no-listener" (also the default for an unlisted tab)
// for a stale or absent one: it sets chrome.runtime.lastError and replies undefined, exactly as
// chrome.tabs.sendMessage does when nothing receives.
function loadMessagesWorker(tabs, answers) {
  const noop = () => undefined;
  const listener = { addListener: noop };
  const chrome = {
    runtime: { onMessage: listener, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { create: noop, onAlarm: listener },
    action: { onClicked: listener },
    storage: { local: { get: noop, set: () => Promise.resolve() } },
    tabs: {
      query: (filter, callback) => {
        callback(filter.url === "https://messages.google.com/*" ? tabs : []);
      },
      sendMessage: (tabId, message, callback) => {
        const a = answers[tabId];
        if (a === undefined || a === "no-listener") {
          chrome.runtime.lastError = { message: "Could not establish connection." };
          callback(undefined);
          chrome.runtime.lastError = undefined;
          return;
        }
        callback(a(message));
      },
      reload: noop,
    },
  };
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, fetch: noop });
  context.importScripts = (name) => {
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  };
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  return context;
}

const PING = (m) => (m.type === "BENTO_PING" ? { ok: true, source: "messages" } : { results: [] });

test("findAnsweringMessagesTab: skips a stale tab that never answers and picks the live one", async () => {
  const worker = loadMessagesWorker([{ id: 1 }, { id: 2 }], { 1: "no-listener", 2: PING });
  assert.equal(await worker.findAnsweringMessagesTab(), 2);
});

test("findAnsweringMessagesTab: undefined when no Messages tab answers (all stale or closed)", async () => {
  const worker = loadMessagesWorker([{ id: 1 }], { 1: "no-listener" });
  assert.equal(await worker.findAnsweringMessagesTab(), undefined);
});

test("findAnsweringMessagesTab: a discarded tab is never pinged or used", async () => {
  const worker = loadMessagesWorker([{ id: 1, discarded: true }], {
    1: () => { throw new Error("a discarded tab must not be messaged"); },
  });
  assert.equal(await worker.findAnsweringMessagesTab(), undefined);
});

// Results objects are built in the vm realm, so bring them across before a strict structural compare.
const plain = (v) => JSON.parse(JSON.stringify(v));

test("sendApply holds (retry:true), never fails, when the Messages tab has no listener", async () => {
  const worker = loadMessagesWorker([], {});
  const results = await worker.sendApply(99, [{ id: 10 }, { id: 11 }], true);
  assert.deepEqual(plain(results), [
    { id: 10, ok: false, retry: true, error: "no response from tab" },
    { id: 11, ok: false, retry: true, error: "no response from tab" },
  ]);
});

test("sendApply still fails (no retry) for Gmail on no response, so Bento rolls back", async () => {
  const worker = loadMessagesWorker([], {});
  const results = await worker.sendApply(99, [{ id: 10 }], false);
  assert.deepEqual(plain(results), [{ id: 10, ok: false, error: "no response from tab" }]);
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
    alarms: { create: noop, onAlarm: listener },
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
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, fetch });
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
    alarms: { create: noop, onAlarm: { addListener: noop } },
    action: { onClicked: { addListener: noop } },
    storage: { local: { get: noop, set: () => Promise.resolve() } },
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
  return { listeners, dispatch: (m) => listeners.forEach((fn) => fn(m)) };
}

function slackUnreadCalls(calls) {
  return calls.filter((c) => c.path.endsWith("/api/slack-unread"));
}

test("BENTO_SLACK_UNREAD relays the sidebar read state to the server as a POST", async () => {
  const calls = [];
  const { dispatch } = loadListenerWorker(calls);
  dispatch({ type: "BENTO_SLACK_UNREAD", rows: [{ cid: "D0ABC123", unread: true }], complete: true });
  await Promise.resolve(); // let the relay's bentoFetch promise settle
  const relay = slackUnreadCalls(calls);
  assert.equal(relay.length, 1);
  assert.equal(relay[0].method, "POST");
  assert.deepEqual(relay[0].body, { rows: [{ cid: "D0ABC123", unread: true }], complete: true });
});

test("BENTO_SLACK_UNREAD forwards complete=false (missed scrape) so the server skips, never clears", async () => {
  const calls = [];
  const { dispatch } = loadListenerWorker(calls);
  // Sidebar not found: rows absent -> relayed as [], complete coerced to false.
  dispatch({ type: "BENTO_SLACK_UNREAD", complete: false });
  await Promise.resolve();
  const relay = slackUnreadCalls(calls);
  assert.equal(relay.length, 1);
  assert.deepEqual(relay[0].body, { rows: [], complete: false });
});

test("a message of another type never hits the slack-unread endpoint", async () => {
  const calls = [];
  const { dispatch } = loadListenerWorker(calls);
  dispatch({ type: "BENTO_SOMETHING_ELSE", rows: [{ cid: "D0ABC123", unread: true }] });
  await Promise.resolve();
  assert.deepEqual(slackUnreadCalls(calls), []);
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
  assert.equal(worker.slackWorkspaceOf("https://app.slack.com/client/E030G10V24F/activity-inbox"), "E030G10V24F");
  assert.equal(worker.slackWorkspaceOf("https://app.slack.com/client/T0TEAM/D0ABC123"), "T0TEAM");
  assert.equal(worker.slackWorkspaceOf("https://app.slack.com/"), "");
  assert.equal(worker.slackWorkspaceOf(""), "");
});

test("slackDeepLink: builds a target from an Enterprise Grid (E…) workspace too", () => {
  const worker = loadWorker([], {});
  const team = worker.slackWorkspaceOf("https://app.slack.com/client/E030G10V24F/activity-inbox");
  assert.equal(
    worker.slackDeepLink(team, { slack_conv_id: "D069ERURM7S", slack_channel: "D069ERURM7S" }),
    "https://app.slack.com/client/E030G10V24F/D069ERURM7S"
  );
});

test("slackDeepLinkShape: path only, every id redacted (so the send diag never logs one)", () => {
  const worker = loadWorker([], {});
  assert.equal(
    worker.slackDeepLinkShape({ slack_conv_id: "D069ERURM7S", slack_channel: "D069ERURM7S" }),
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
function loadSweepWorker(slackSent) {
  const noop = () => undefined;
  const listener = { addListener: noop };
  const SLACK_MATCH = "https://app.slack.com/*";
  const chrome = {
    runtime: { onMessage: listener, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { create: noop, onAlarm: listener },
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
        if (message && message.type) slackSent.push(message.type);
        if (cb) cb();
      },
      reload: noop,
    },
  };
  const fetch = () => Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve({}) });
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, fetch });
  context.importScripts = (name) => {
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  };
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  return context;
}

test("syncInboxes(true): a full sweep pokes the Slack web-API backfill", async () => {
  const slackSent = [];
  const worker = loadSweepWorker(slackSent);
  await worker.syncInboxes(true);
  assert.ok(slackSent.includes("BENTO_SLACK_BACKFILL"), "a full sweep must poke the Slack backfill");
});

test("syncInboxes(false): a quick sweep leaves Slack alone", async () => {
  const slackSent = [];
  const worker = loadSweepWorker(slackSent);
  await worker.syncInboxes(false);
  assert.ok(!slackSent.includes("BENTO_SLACK_BACKFILL"), "a quick sweep must not poke the Slack backfill");
});

// A worker whose send endpoints answer from `accounts` and `sendsByAccount`, records the results
// POSTed to /api/sends/report, and routes a Slack send to a fake Slack tab. Guards the drainSends
// routing: a non-Slack, non-Gmail account must fail explicitly, never fall through to the Slack
// composer (whose workspace guard rejects it with a misleading error) -- the a2807 Compose bug.
function loadSendsWorker(accounts, sendsByAccount, opts) {
  opts = opts || {};
  const noop = () => undefined;
  const listener = { addListener: noop };
  const reported = [];
  const slackSends = [];
  const chrome = {
    runtime: { onMessage: listener, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { create: noop, onAlarm: listener },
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
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, fetch });
  context.importScripts = (name) =>
    vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  context.__reported = reported;
  context.__slackSends = slackSends;
  return context;
}

test("drainSends: a Messages draft fails explicitly and is never sent through Slack", async () => {
  const worker = loadSendsWorker(["messages"], { messages: [{ id: 16, source: "messages", account: "messages" }] });
  await worker.drainSends();
  assert.deepEqual(worker.__reported, [
    { id: 16, ok: false, retry: false, error: "sending isn't supported for this account yet" },
  ]);
  assert.deepEqual(worker.__slackSends, []); // the Slack composer was never touched
});

test("drainSends: an unknown source (messenger) also fails explicitly, not through Slack", async () => {
  const worker = loadSendsWorker(["messenger"], { messenger: [{ id: 7, source: "messenger", account: "messenger" }] });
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
