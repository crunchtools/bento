"use strict";

// Unit tests for planAfterPoll (extension/chrome/common.js): the decision the content script's
// long-poll makes after each /api/sync/wait response. The browser wiring (the long-poll fetch, the
// page reload) is skipped under node; only this pure helper runs here, and it is the source of truth
// for the branch that fixes the dead-worker-after-reload bug (a2808).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const COMMON = require.resolve("../../extension/chrome/common.js");

const { rowSignature, planAfterPoll, isMessagesHost, RELOAD_SELF_DELAY_MS, bgTick, photoSrc } = require("../../extension/chrome/common.js");

test("planAfterPoll: a reload signal relays it, reloads the page, and stops polling", () => {
  // The fix: on reload we do NOT re-open the long-poll (that would orphan-die when the extension
  // restarts). We reload the page so a fresh content script re-opens the poll and wakes the worker.
  assert.deepEqual(planAfterPoll({ sync: false, reload: true }), {
    relayReload: true,
    reloadPage: true,
    repoll: false,
  });
});

test("planAfterPoll: reload wins even when a sync or sweep rides the same response", () => {
  assert.deepEqual(planAfterPoll({ sync: true, sweep: { full: true }, reload: true }), {
    relayReload: true,
    reloadPage: true,
    repoll: false,
  });
});

test("planAfterPoll: a reload signal on messages.google.com withholds the page reload (#46)", () => {
  // The Messages web client allows one active web session; a page reload can evict Scott's pairing.
  // So on messages.google.com the reload is relayed to the worker and polling stops, but the page is
  // NEVER reloaded -- the worker re-injects common.js on the next scrape poke instead (a2816).
  assert.deepEqual(planAfterPoll({ sync: false, reload: true }, "messages.google.com"), {
    relayReload: true,
    reloadPage: false,
    repoll: false,
  });
  // Even when a sync/sweep rides the same reload response, the Messages tab still does not reload.
  assert.deepEqual(
    planAfterPoll({ sync: true, sweep: { full: true }, reload: true }, "messages.google.com"),
    { relayReload: true, reloadPage: false, repoll: false }
  );
});

test("planAfterPoll: a reload signal on any other host still reloads the page", () => {
  // The #46 exception is Messages only: Gmail, Slack and Messenger must still self-reload so a fresh
  // content script re-opens the long-poll after the extension restarts.
  for (const host of ["mail.google.com", "app.slack.com", "www.messenger.com"]) {
    assert.deepEqual(planAfterPoll({ reload: true }, host), {
      relayReload: true,
      reloadPage: true,
      repoll: false,
    });
  }
});

test("isMessagesHost: true only for the Google Messages host", () => {
  assert.equal(isMessagesHost("messages.google.com"), true);
  assert.equal(isMessagesHost("mail.google.com"), false);
  assert.equal(isMessagesHost("app.slack.com"), false);
  assert.equal(isMessagesHost("www.messenger.com"), false);
  assert.equal(isMessagesHost(""), false);
  assert.equal(isMessagesHost(undefined), false);
});

test("planAfterPoll: an ordinary response just re-opens the poll, never reloads", () => {
  assert.deepEqual(planAfterPoll({ sync: true, reload: false }), {
    relayReload: false,
    reloadPage: false,
    repoll: true,
  });
  assert.deepEqual(planAfterPoll({ sync: false }), {
    relayReload: false,
    reloadPage: false,
    repoll: true,
  });
});

test("planAfterPoll: a null or empty response re-polls and never reloads", () => {
  assert.deepEqual(planAfterPoll(null), { relayReload: false, reloadPage: false, repoll: true });
  assert.deepEqual(planAfterPoll(undefined), { relayReload: false, reloadPage: false, repoll: true });
  assert.deepEqual(planAfterPoll({}), { relayReload: false, reloadPage: false, repoll: true });
});

test("planAfterPoll: the self-reload delay leaves the extension time to swap its build", () => {
  // Must be a positive wait: reloading the page before the new build is installed would load the old
  // content scripts (or none). Kept modest so recovery is prompt.
  assert.ok(RELOAD_SELF_DELAY_MS >= 1000, "delay should outlast an unpacked extension reload");
});

// bgTick: the worker-paced delay that dodges a background tab's intensive timer throttling (a2795 M22). The
// cure is that it resolves on the SERVICE WORKER's reply, NOT a page setTimeout -- so even when page timers
// are frozen (as they are in a long-hidden tab), the wait still completes.
test("bgTick: resolves on the worker's reply even when page timers never fire", async () => {
  const realSetTimeout = global.setTimeout;
  const realChrome = global.chrome;
  let sent = null;
  global.chrome = {
    runtime: {
      lastError: undefined,
      sendMessage: function (msg, cb) { sent = msg; cb(); }, // the worker replies (here, at once)
    },
  };
  global.setTimeout = function () { throw new Error("page timer must not be used when the worker replies"); };
  try {
    await bgTick(900); // would hang on a frozen page timer; resolves via the worker reply instead
    assert.deepEqual(sent, { type: "BENTO_BG_TICK", ms: 900 }); // asks the worker to pace the wait
  } finally {
    global.setTimeout = realSetTimeout;
    global.chrome = realChrome;
  }
});

test("bgTick: falls back to a page timer when there is no worker channel, so a wait never hangs", async () => {
  const realChrome = global.chrome;
  global.chrome = undefined; // orphaned/suspended: referencing chrome.runtime throws
  try {
    await bgTick(1); // must still resolve (via the page timer fallback), not reject or hang
    assert.ok(true);
  } finally {
    global.chrome = realChrome;
  }
});

test("bgTick: a worker that goes away before it answers leaves the page to time the wait itself (a2832)", async () => {
  const [realSetTimeout, realChrome] = [global.setTimeout, global.chrome];
  const waits = [];
  global.setTimeout = (fn, ms) => { waits.push(ms); fn(); };
  global.chrome = { runtime: { sendMessage: (_message, cb) => {
    global.chrome.runtime.lastError = { message: "The message port closed before a response was received." };
    cb();
  } } };
  try {
    await bgTick(900);
    assert.deepEqual(waits, [900]); // not over at once, which would judge a send before the page had shown it
  } finally {
    [global.setTimeout, global.chrome] = [realSetTimeout, realChrome];
  }
});

// A page of ``source`` showing ``rows``: ``sync`` reads it once more, and ``batches`` are what went to the worker,
// each answered with the next of ``answers`` (undefined: the worker went away). ``fetched`` are the rows enriched.
function openSource(source, rows, answers) {
  const page = { batches: [], fetched: [] };
  const noop = () => undefined;
  const runtime = { id: "bento", getManifest: () => ({ version: "1" }), onMessage: { addListener: noop }, sendMessage: (message, cb) => {
    if (message.type !== "BENTO_BATCH") return;
    page.batches.push(JSON.parse(JSON.stringify(message.messages)));
    cb(answers.shift());
  } };
  const context = vm.createContext({
    console, URL, location: { hostname: "example.com" }, document: { documentElement: {} }, chrome: { runtime },
    setTimeout: noop, clearTimeout: noop, fetch: () => new Promise(noop),
    MutationObserver: function () { this.observe = noop; this.disconnect = noop; },
  });
  context.window = context;
  vm.runInContext(fs.readFileSync(COMMON, "utf8"), context);
  context.Bento.start(source, () => ({ account: "a", messages: rows.map((row) => ({ ...row, eml: "" })) }), async (fresh) => {
    fresh.forEach((row) => { page.fetched.push(row.source_message_id); row.eml = row.source_message_id === "m2" ? "" : row.source || "source"; });
  });
  page.sync = async () => { context.Bento.syncNow(); await new Promise(setImmediate); };
  return page;
}

test("rows Bento didn't store are sent again on the next pass, whatever the source, and stored ones aren't (a2832)", async () => {
  for (const source of ["gmail", "slack", "messages", "messenger"]) {
    const page = openSource(source, [{ source_message_id: "m1" }], [{ ok: false }, undefined, { ok: true, stored: 1 }]);
    for (let i = 0; i < 5; i += 1) await page.sync();
    assert.equal(page.batches.length, 3, source);
  }
});

test("sending lost Gmail rows again doesn't ask Gmail for their source again (a2832)", async () => {
  const rows = [{ source_message_id: "m1" }, { source_message_id: "m2" }]; // Gmail gives no source for the second
  const page = openSource("gmail", rows, [{ ok: false }, { ok: false }, { ok: true, stored: 3 }]);
  await page.sync();
  await page.sync();
  rows.push({ source_message_id: "m3" });
  await page.sync();
  assert.deepEqual(page.fetched, ["m1", "m2", "m3"]);
  assert.deepEqual(page.batches[2].map((row) => row.eml), ["source", "", "source"]);
});

test("while Bento stays down, a Gmail tab keeps only so much source and so many rows (a2832)", async () => {
  const big = "x".repeat(20 * 1024 * 1024);
  const rows = [{ source_message_id: "a", source: big }, { source_message_id: "b", source: big }];
  const page = openSource("gmail", rows, []);
  await page.sync();
  await page.sync();
  assert.deepEqual(page.batches[1].map((row) => row.eml.length), [big.length, 0]); // the second goes without
  assert.deepEqual(page.fetched, ["a", "b"]); // but isn't asked for again
  rows.splice(0, 2, ...Array.from({ length: 1000 }, (_, i) => ({ source_message_id: "m" + (i + 10) })));
  await page.sync();
  rows.splice(0, 1000, { source_message_id: "a" });
  await page.sync();
  assert.equal(page.fetched.filter((id) => id === "a").length, 2); // the oldest was let go
});

test("photoSrc: only a same-origin blob:/data: image is capturable; an http(s) CDN src is skipped (a2795)", () => {
  // The shared inline-media capture only ever fetches what the app already decrypted in page (blob:/data:),
  // never a cross-origin CDN URL -- so no SSRF/credentialed-fetch/tainted-canvas surface.
  assert.equal(photoSrc({ src: "blob:https://x/abc" }), "blob:https://x/abc");
  assert.equal(photoSrc({ src: "data:image/png;base64,AAAA" }), "data:image/png;base64,AAAA");
  assert.equal(photoSrc({ currentSrc: "blob:y", src: "https://cdn/z.jpg" }), "blob:y"); // currentSrc wins
  assert.equal(photoSrc({ src: "https://cdn.example/photo.jpg" }), "");
  assert.equal(photoSrc({ src: "" }), "");
});

test("rowSignature: a Messages row read elsewhere, or answered by Scott, is sent again; Gmail is unchanged", () => {
  const row = { source_message_id: "La_1", subject: "s", snippet: "s", date: "Mon", from_address: "", unread: true };
  const read = Object.assign({}, row, { unread: false });
  const mine = Object.assign({}, row, { from_address: "self" });
  assert.notEqual(rowSignature("messages", row), rowSignature("messages", read));
  assert.notEqual(rowSignature("messages", row), rowSignature("messages", mine));
  assert.equal(rowSignature("gmail", row), rowSignature("gmail", read));
});

test("rowSignature: a reaction added to or taken off an old text sends it again (a2819)", () => {
  const row = { source_message_id: "Ma_1", reactions: [] };
  assert.notEqual(rowSignature("messages", row), rowSignature("messages", { ...row, reactions: [{ emoji: "👍", count: 1 }] }));
});

test("rowSignature: a text whose place in its minute became known is sent again; a list row's drifting time isn't (a2819)", () => {
  const text = (id, ts) => ({ source_message_id: id, date: "", ts });
  assert.notEqual(rowSignature("messages", text("Mc_1", 60)), rowSignature("messages", text("Mc_1", 60.001)));
  assert.equal(rowSignature("messages", text("Lc_1", 60)), rowSignature("messages", text("Lc_1", 61)));
  assert.equal(rowSignature("messenger", text("Mc_1", 60)), rowSignature("messenger", text("Mc_1", 61)));
});

test("rowSignature: a Google Messages reply is sent again once its quote has drawn (a2945)", () => {
  const reply = { source_message_id: "Mc_1", snippet: "yes", ts: 60 };
  assert.notEqual(rowSignature("messages", reply), rowSignature("messages", { ...reply, reply_to: "lunch?" }));
});

test("rowSignature: a Messenger share is sent again once its link has drawn (a2795)", () => {
  const early = { source_message_id: "M1_a", snippet: "One rich content attachment attached", media: [{ kind: "link", url: "", title: "" }] };
  const drawn = { ...early, media: [{ kind: "link", url: "https://example.com/a", title: "A page" }] };
  assert.notEqual(rowSignature("messenger", early), rowSignature("messenger", drawn));
  assert.equal(rowSignature("messenger", drawn), rowSignature("messenger", { ...drawn }));
  assert.equal(rowSignature("slack", early), rowSignature("slack", drawn));
});

test("BENTO_KEEP_RUNNING: the page holds one Web Lock for as long as it lives, and Google Messages none (a2805)", () => {
  const locksHeldBy = (hostname) => {
    const held = [];
    const heard = [];
    const told = [];
    const noop = () => undefined;
    const context = vm.createContext({
      console, URL, location: { hostname }, document: { documentElement: {} },
      setTimeout: noop, clearTimeout: noop, fetch: () => new Promise(noop),
      MutationObserver: function () { this.observe = noop; this.disconnect = noop; },
      navigator: { locks: { request: (name, job) => { held.push([name, job()]); return held.at(-1)[1]; } } },
      chrome: { runtime: { id: "bento", getManifest: () => ({ version: "1" }), sendMessage: (m) => told.push(m.type), onMessage: { addListener: (fn) => heard.push(fn) } } },
    });
    context.window = context;
    vm.runInContext(fs.readFileSync(COMMON, "utf8"), context);
    context.Bento.start("slack", () => ({ account: "a", messages: [] }));
    assert.ok(told.includes("BENTO_PAGE_READY")); // so the worker can say it now, not at the next alarm
    for (let i = 0; i < 2; i += 1) heard.forEach((fn) => fn({ type: "BENTO_KEEP_RUNNING" }, {}, noop));
    return held;
  };
  const held = locksHeldBy("app.slack.com");
  assert.equal(held.length, 1);
  assert.match(held[0][0], /^keep-running-\w+$/);
  assert.equal(typeof held[0][1].then, "function");
  assert.equal(locksHeldBy("messages.google.com").length, 0);
});

// The content script relays each web-UI source control from a /api/sync/wait response to the worker, so a
// Settings button (Read now / Wake / Re-attach / Open tab / Close duplicates) stops being a no-op. Drive the
// REAL long-poll: a fetch answers one control response then hangs, so exactly one relay is observed (a2881).
test("longPoll relays each data.control entry to the worker as BENTO_SOURCE_CONTROL (a2881)", async () => {
  const sent = [];
  const noop = () => undefined;
  let polls = 0;
  const control = { account: "scott@example.com", driver: "gmail",
    url_key: "https://mail.google.com/mail/u/0/", action: "wake" };
  const fetchImpl = (url) => {
    if (String(url).indexOf("/api/sync/wait") >= 0 && ++polls === 1) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ control: [control] }) });
    }
    return new Promise(noop); // a later poll (or any other fetch) hangs, so the relay fires exactly once
  };
  const context = vm.createContext({
    console, URL, location: { hostname: "mail.google.com" }, document: { documentElement: {} },
    setTimeout: () => 0, clearTimeout: noop, fetch: fetchImpl,
    MutationObserver: function () { this.observe = noop; this.disconnect = noop; },
    chrome: { runtime: { id: "bento", lastError: undefined, getManifest: () => ({ version: "1" }),
      sendMessage: (m, cb) => { sent.push(m); if (cb) cb(); }, onMessage: { addListener: noop } } },
  });
  context.window = context;
  vm.runInContext(fs.readFileSync(COMMON, "utf8"), context);
  context.Bento.start("gmail", () => ({ account: "a", messages: [] }));
  for (let i = 0; i < 6; i += 1) await new Promise(setImmediate); // let the long-poll's promise chain settle
  const relayed = sent.filter((m) => m.type === "BENTO_SOURCE_CONTROL");
  assert.equal(relayed.length, 1);
  assert.deepEqual(relayed[0].control, control);
});

// A control with no action (a malformed park) is ignored, never relayed.
test("longPoll ignores a control entry with no action (a2881)", async () => {
  const sent = [];
  const noop = () => undefined;
  let polls = 0;
  const fetchImpl = (url) => {
    if (String(url).indexOf("/api/sync/wait") >= 0 && ++polls === 1) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ control: [{ driver: "gmail" }] }) });
    }
    return new Promise(noop);
  };
  const context = vm.createContext({
    console, URL, location: { hostname: "mail.google.com" }, document: { documentElement: {} },
    setTimeout: () => 0, clearTimeout: noop, fetch: fetchImpl,
    MutationObserver: function () { this.observe = noop; this.disconnect = noop; },
    chrome: { runtime: { id: "bento", lastError: undefined, getManifest: () => ({ version: "1" }),
      sendMessage: (m, cb) => { sent.push(m); if (cb) cb(); }, onMessage: { addListener: noop } } },
  });
  context.window = context;
  vm.runInContext(fs.readFileSync(COMMON, "utf8"), context);
  context.Bento.start("gmail", () => ({ account: "a", messages: [] }));
  for (let i = 0; i < 6; i += 1) await new Promise(setImmediate);
  assert.deepEqual(sent.filter((m) => m.type === "BENTO_SOURCE_CONTROL"), []);
});

// --- syncFetch / workerFetch: the loopback proxy that dodges Chrome's Local Network Access block (a2894) ---
// A content script on linkedin.com can no longer fetch 127.0.0.1 directly. syncFetch tries the page's own
// fetch once and, the first time Chrome refuses it, falls back to the service worker and sticks with it.
// The stickiness is module-scope, so every case resets it first.

const common = require("../../extension/chrome/common.js");
const { syncFetch, workerFetch, loopbackResponse } = common;

// Swap global.chrome.runtime.sendMessage for one case, restoring it after. lastError defaults to undefined.
function withChrome(sendMessage, lastError) {
  const realChrome = global.chrome;
  global.chrome = { runtime: { lastError: lastError, sendMessage: sendMessage } };
  return () => { global.chrome = realChrome; };
}
// Swap global.fetch for one case, restoring it after.
function withFetch(fn) {
  const realFetch = global.fetch;
  global.fetch = fn;
  return () => { global.fetch = realFetch; };
}

const WAIT_URL = "http://127.0.0.1:8765/api/sync/wait?v=1";

test("loopbackResponse: wraps the worker's {status, body} as a Response the long-poll can read", async () => {
  const res = loopbackResponse(200, '{"sync":true}');
  assert.equal(res.status, 200);
  assert.equal(res.ok, true);
  assert.deepEqual(await res.json(), { sync: true });
  assert.equal(await res.text(), '{"sync":true}');
  const gone = loopbackResponse(426, "");
  assert.equal(gone.ok, false);
  assert.equal(await gone.json(), null); // an empty body is null, not a JSON.parse throw
});

test("syncFetch: uses the page's own fetch while the page is allowed to reach 127.0.0.1", async () => {
  common._resetLoopback();
  const pageRes = loopbackResponse(200, '{"sync":false}');
  const restoreFetch = withFetch(async () => pageRes);
  const restoreChrome = withChrome(() => { throw new Error("worker must not be used on the happy path"); });
  try {
    const res = await syncFetch(WAIT_URL);
    assert.equal(res, pageRes);
    assert.equal(common._loopbackViaWorker(), false); // no refusal, so still page-first
  } finally { restoreFetch(); restoreChrome(); }
});

test("syncFetch: falls back to the worker on the first refusal and sticks with it after (a2894)", async () => {
  common._resetLoopback();
  let pageCalls = 0;
  const restoreFetch = withFetch(async () => { pageCalls += 1; throw new TypeError("Failed to fetch"); });
  let workerCalls = 0;
  const restoreChrome = withChrome((msg, cb) => {
    workerCalls += 1;
    assert.equal(msg.type, "BENTO_LOOPBACK");
    assert.equal(msg.url, WAIT_URL);
    cb({ status: 200, body: '{"sync":true}' });
  });
  try {
    const first = await syncFetch(WAIT_URL);
    assert.deepEqual(await first.json(), { sync: true });
    assert.equal(common._loopbackViaWorker(), true);
    const second = await syncFetch(WAIT_URL); // straight to the worker, no page retry
    assert.equal(second.status, 200);
    assert.equal(pageCalls, 1, "the page fetch is tried once, then abandoned");
    assert.equal(workerCalls, 2, "both calls reached the worker");
  } finally { restoreFetch(); restoreChrome(); }
});

test("syncFetch: an HTTP error (426) comes back as a Response and does NOT trip the worker fallback", async () => {
  common._resetLoopback();
  const res426 = loopbackResponse(426, "");
  const restoreFetch = withFetch(async () => res426); // resolves with a status, does not reject
  const restoreChrome = withChrome(() => { throw new Error("worker must not be used for an HTTP error"); });
  try {
    const res = await syncFetch(WAIT_URL);
    assert.equal(res.status, 426);
    assert.equal(common._loopbackViaWorker(), false); // a 426 is an answer, not a refusal
  } finally { restoreFetch(); restoreChrome(); }
});

test("syncFetch: an orphaned context is re-thrown, not masked by a worker retry (a2894)", async () => {
  common._resetLoopback();
  const restoreFetch = withFetch(async () => { throw new Error("Extension context invalidated."); });
  const restoreChrome = withChrome(() => { throw new Error("worker must not be used once orphaned"); });
  try {
    await assert.rejects(syncFetch(WAIT_URL), /context invalidated/i);
    assert.equal(common._loopbackViaWorker(), false); // never switched; the caller shuts the poll down instead
  } finally { restoreFetch(); restoreChrome(); }
});

test("workerFetch: a worker-side fetch failure relays as a rejection the poll can back off on", async () => {
  const restoreChrome = withChrome((msg, cb) => cb({ error: "Bento down" }));
  try {
    await assert.rejects(workerFetch(WAIT_URL), /Bento down/);
  } finally { restoreChrome(); }
});

test("workerFetch: a lost message channel rejects so the orphan path can fire", async () => {
  const restoreChrome = withChrome((msg, cb) => cb(undefined), { message: "Extension context invalidated." });
  try {
    await assert.rejects(workerFetch(WAIT_URL), /context invalidated/i);
  } finally { restoreChrome(); }
});

test("workerFetch: a thrown sendMessage (extension gone) rejects rather than hanging", async () => {
  const restoreChrome = withChrome(() => { throw new Error("Extension context invalidated."); });
  try {
    await assert.rejects(workerFetch(WAIT_URL), /context invalidated/i);
  } finally { restoreChrome(); }
});

// --- keepsLines: the a2933 guard that a drawn box keeps every line break Scott typed ------------------
test("keepsLines: true when every break is drawn, false when a newline is only held in text (a2933)", () => {
  // keepsLines lives on window.Bento (the in-page surface), so load common.js's IIFE in a vm to reach it.
  const noop = () => undefined;
  const context = vm.createContext({
    console, URL, location: { hostname: "example.com" }, document: { documentElement: {} },
    chrome: { runtime: { id: "bento", getManifest: () => ({ version: "1" }), onMessage: { addListener: noop }, sendMessage: noop } },
    setTimeout: noop, clearTimeout: noop, fetch: () => new Promise(noop),
    MutationObserver: function () { this.observe = noop; this.disconnect = noop; },
  });
  context.window = context;
  vm.runInContext(fs.readFileSync(COMMON, "utf8"), context);
  const { keepsLines } = context.Bento;
  const txt = (s) => ({ textContent: s, childNodes: [] });
  const br = { tagName: "BR", childNodes: [] };
  const div = (...kids) => ({ tagName: "DIV", childNodes: kids });
  const img = (alt) => ({ tagName: "IMG", childNodes: [], getAttribute: (n) => (n === "alt" ? alt : null) });
  const plain = (s) => s.replace(/\s+/g, " ").trim(); // a single drawn line carries no break of its own

  assert.equal(keepsLines(div(txt("just one")), ["just one"], plain), true); // one line: no break to lose
  assert.equal(keepsLines(div(txt("line1"), br, txt("line2")), ["line1", "line2"], plain), true); // a real <br>
  // The bug a2933 catches: the editor holds the newline inside the text but draws no break, so the message drops it.
  assert.equal(keepsLines(div(txt("line1\nline2")), ["line1", "line2"], plain), false);
  // An emoji drawn as an IMG contributes its alt text to the line it sits on.
  assert.equal(keepsLines(div(txt("hi "), img("🙂"), br, txt("bye")), ["hi 🙂", "bye"], plain), true);
});

// --- collect + removalFloor (the shared scrape helpers in common.js, a3073) ---------------------
// messages.test.js covers the messages-content.js copies; these cover the SHARED common.js exports
// directly, driving removalFloor with simple stubs so the floor algorithm is tested on its own.
const { collect, removalFloor } = require("../../extension/chrome/common.js");

test("collect: a row whose extract throws is counted and the rows after it still collect (a3073)", () => {
  const seen = [];
  const fails = collect(4, function (i) {
    if (i === 1) throw new Error("malformed DOM row");
    return { i: i };
  }, function (row) { seen.push(row.i); });
  assert.equal(fails, 1, "the throwing row is counted once, not fatal");
  assert.deepEqual(seen, [0, 2, 3], "every row after the throw is still collected");
});

test("collect: a falsy extract is skipped -- neither collected nor counted a failure", () => {
  const seen = [];
  const fails = collect(3, function (i) { return i === 1 ? null : { i: i }; }, function (row) { seen.push(row.i); });
  assert.equal(fails, 0, "a null row is not a failure");
  assert.deepEqual(seen, [0, 2], "only the truthy rows reach onRow");
});

const RF_NOW = new Date(2026, 11, 10, 12, 0); // Dec 10 2026, noon local
const rfTrim = (s) => String(s == null ? "" : s).trim();
// A clock "H:MM AM/PM" is minute-coarse; "Dec 3" is a day label; anything else ("bad") is unparseable.
function rfParse(t, now) {
  if (t === "2:14 PM") return Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 14, 14).getTime() / 1000);
  if (t === "2:30 PM") return Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 14, 30).getTime() / 1000);
  if (t === "Dec 3") return Math.floor(new Date(now.getFullYear(), 11, 3, 0, 0).getTime() / 1000);
  return null;
}
const rfFloor = (rows) => removalFloor(rows, RF_NOW, rfTrim, rfParse);

test("removalFloor: empty, non-array, and all-unparseable lists yield no floor", () => {
  assert.equal(rfFloor([]), null);
  assert.equal(rfFloor(undefined), null);
  assert.equal(rfFloor([{ whenText: "bad" }, { whenText: "bad" }]), null);
});

test("removalFloor: an all-pinned block has no recency row to anchor it -> null", () => {
  assert.equal(rfFloor([{ whenText: "2:30 PM", pinned: true }, { whenText: "2:14 PM", pinned: true }]), null);
});

test("removalFloor: a pinned row is EXCLUDED, not aborting -- the unpinned rows still set the floor", () => {
  assert.equal(rfFloor([{ whenText: "2:30 PM", pinned: true }, { whenText: "2:14 PM" }]), rfParse("2:14 PM", RF_NOW) + 60);
});

test("removalFloor: a clock label rounds up a minute; a day label rounds up to the next local midnight", () => {
  assert.equal(rfFloor([{ whenText: "2:14 PM" }]), rfParse("2:14 PM", RF_NOW) + 60);
  const nextMidnight = new Date(rfParse("Dec 3", RF_NOW) * 1000);
  nextMidnight.setHours(0, 0, 0, 0);
  nextMidnight.setDate(nextMidnight.getDate() + 1);
  assert.equal(rfFloor([{ whenText: "Dec 3" }]), Math.floor(nextMidnight.getTime() / 1000));
});

test("removalFloor: an unparseable row is skipped and the earliest rounded floor wins", () => {
  const rows = [{ whenText: "bad" }, { whenText: "2:30 PM" }, { whenText: "2:14 PM" }];
  assert.equal(rfFloor(rows), rfParse("2:14 PM", RF_NOW) + 60); // 2:14+60 < 2:30+60, the minimum wins
});

test("removalFloor: a day-coarse floor clears a 25-hour autumn DST day (no fixed +86400)", () => {
  const prevTz = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    const now = new Date(2026, 10, 2, 12, 0); // Nov 2 2026, noon
    const base = Math.floor(new Date(2026, 10, 1, 0, 0).getTime() / 1000); // Nov 1 local midnight
    const got = removalFloor([{ whenText: "Nov 1" }], now, rfTrim, function (t) { return t === "Nov 1" ? base : null; });
    assert.equal(got, Math.floor(new Date(2026, 10, 2, 0, 0).getTime() / 1000)); // exactly the next local midnight
    assert.equal(got - base, 90000); // 25 hours, not a flat 86400
  } finally {
    process.env.TZ = prevTz;
  }
});
