// Settings → Accounts is instant from the per-device cache, then fetches /api/accounts and
// /api/extension-info in PARALLEL and repaints when they land (a2857). The web app's render helpers
// resolve bare globals (el, fetch, getJSON, uiState, …) against `global` under node, so we stub the
// minimum here and drive populateAccounts directly -- the same pattern as tests/js/settings.test.js.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

function makeNode(tag) {
  const node = {
    tagName: String(tag), className: "", id: "", type: "", title: "",
    value: "", disabled: false, checked: false, style: {}, children: [], _handlers: {}, _text: "",
    appendChild(c) { this.children.push(c); return c; },
    addEventListener(ev, fn) { this._handlers[ev] = fn; },
    setAttribute() {},
    click() { if (this._handlers.click) this._handlers.click(); },
  };
  // Mirror the DOM: assigning textContent (as renderAccountsList does to clear) replaces the children.
  Object.defineProperty(node, "textContent", {
    get() { return this._text; },
    set(v) { this._text = v; if (v === "") this.children = []; },
  });
  return node;
}
function flatten(node, out) {
  out = out || [];
  if (!node || !node.children) return out;
  for (const c of node.children) { out.push(c); flatten(c, out); }
  return out;
}
function allText(node) {
  return flatten(node).map(function (n) { return n.textContent || ""; }).join(" | ");
}

global.el = function (tag, className, text) {
  const node = makeNode(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
};
const app = require("../../web/static/app.js");
global.bentoAccountKindLabel = app.accountKindLabel;
// The folded-in per-account health reads these by their browser-resolvable bento* names (a2863).
global.bentoSourceControlReason = app.sourceControlReason;
global.bentoOpenStateLabel = app.openStateLabel;
global.formatDetailDate = function (v) { return String(v); };

const { populateAccounts } = require("../../web/static/app-settings.js");

// A promise we resolve/reject by hand, so we can inspect the page BETWEEN the call and the answers landing.
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise(function (res, rej) { resolve = res; reject = rej; });
  return { promise: promise, resolve: resolve, reject: reject };
}

// Stub fetch (/api/accounts) and getJSON (/api/extension-info) with controllable deferreds, recording URLs.
function harness(listing, ext) {
  const fetchCalls = [];
  const getJSONCalls = [];
  const acct = deferred();
  const extD = deferred();
  const persist = { count: 0 };
  global.persistUiState = function () { persist.count += 1; };
  global.fetch = function (url) { fetchCalls.push(url); return acct.promise; };
  // extension-info is the one under test here; /api/sources and /api/sources/health (the folded-in health,
  // a2863) are best-effort and resolve to empty so populateAccounts can settle without a per-URL deferred.
  global.getJSON = function (url) {
    getJSONCalls.push(url);
    return url === "/api/extension-info" ? extD.promise : Promise.resolve(null);
  };
  return {
    fetchCalls: fetchCalls,
    getJSONCalls: getJSONCalls,
    persist: persist,
    answerAccounts() { acct.resolve({ ok: true, status: 200, json: () => Promise.resolve(listing) }); },
    failAccounts(err) { acct.reject(err); },
    answerExt() { extD.resolve(ext); },
  };
}

test("Settings → Accounts paints the cache at once and fetches both endpoints in parallel, then repaints (a2857)", async () => {
  global.uiState = { accounts: { accounts: [{ id: 1, address: "cached@example.com", kind: "gmail" }], pending: [] } };
  const container = makeNode("div");
  const h = harness({ accounts: [{ id: 3, address: "fresh@example.com", kind: "slack" }], pending: [] }, null);

  const done = populateAccounts(container);

  // The cached list is on screen synchronously, before either request answers.
  assert.match(allText(container), /cached@example.com/);
  assert.ok(!allText(container).includes("fresh@example.com"), "fresh list not painted until it lands");
  // All endpoints were hit in parallel: extension-info, source descriptors and source health all fired
  // without waiting for /api/accounts to resolve (a2857 instant paint, a2863 folded-in health).
  assert.deepEqual(h.fetchCalls, ["/api/accounts"]);
  assert.deepEqual(h.getJSONCalls, ["/api/extension-info", "/api/sources", "/api/sources/health"]);

  h.answerAccounts();
  h.answerExt();
  await done;

  // Repainted with the fresh list, and the cache is updated for the next open.
  assert.match(allText(container), /fresh@example.com/);
  assert.ok(!allText(container).includes("cached@example.com"), "stale cached row replaced");
  assert.deepEqual(global.uiState.accounts, { accounts: [{ id: 3, address: "fresh@example.com", kind: "slack" }], pending: [] });
  assert.ok(h.persist.count >= 1, "the fresh list is written back to the per-device cache");
});

test("a failed /api/accounts keeps the cached list up rather than wiping it to an error (a2857)", async () => {
  global.uiState = { accounts: { accounts: [{ id: 1, address: "cached@example.com", kind: "gmail" }], pending: [] } };
  const container = makeNode("div");
  const h = harness(null, null);

  const done = populateAccounts(container);
  h.failAccounts(new Error("offline"));
  h.answerExt();
  await done;

  assert.match(allText(container), /cached@example.com/);
  assert.ok(!allText(container).includes("Couldn't load"), "a warm cache never shows the cold-load error");
});

test("with no cache, a failed load shows the one-line error (a2857)", async () => {
  global.uiState = {};
  const container = makeNode("div");
  const h = harness(null, null);

  const done = populateAccounts(container);
  h.failAccounts(new Error("offline"));
  h.answerExt();
  await done;

  assert.match(allText(container), /Couldn't load accounts/);
});
