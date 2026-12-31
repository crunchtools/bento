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
global.bentoAccountStatus = app.accountStatus;
global.bentoSyncedLabel = app.syncedLabel;
global.formatDetailDate = function (v) { return String(v); };
global.postJSON = function () { return Promise.resolve({}); };

const { populateAccounts, renderAccountsList } = require("../../web/static/app-settings.js");

// The text of the one account row whose title matches `title`, so a join test can assert each account got
// ITS OWN health, not a neighbour's. Rows are the .bento-account-row divs renderAccountsList appends.
function rowText(container, title) {
  const rows = flatten(container).filter((n) => n.className === "bento-account-row");
  const match = rows.find((r) => flatten(r).some((n) => n.className === "bento-account-row__title" && n.textContent === title));
  return match ? allText(match) : "";
}
function rowButtons(container, title) {
  const rows = flatten(container).filter((n) => n.className === "bento-account-row");
  const match = rows.find((r) => flatten(r).some((n) => n.className === "bento-account-row__title" && n.textContent === title));
  if (!match) return {};
  // Only the nudge controls, not the row's own open-button/chevron: scope to the health controls bar.
  const controls = flatten(match).find((n) => n.className === "bento-account-health__controls");
  if (!controls) return {};
  const out = {};
  flatten(controls).filter((n) => n.tagName === "button").forEach((b) => {
    const span = (b.children || []).find((c) => c.textContent);
    if (span) out[span.textContent] = b;
  });
  return out;
}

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

// Focused coverage for renderAccountsList's joins (gatehouse tests, #161): multiple accounts each get
// their OWN health row (by address) and control capabilities (by the health row's driver, else the
// account's driver/kind), an account with no health row shows the no-status hint and no controls.
const GMAIL_DESC = { id: "gmail", label: "Gmail", recovery: { wake_tries: 1, reattach_only: false, open_tab: true, open_cap: 5 } };
const MESSAGES_DESC = { id: "messages", label: "Messages", recovery: { wake_tries: 0, reattach_only: true, open_tab: false, open_cap: 0 } };

test("renderAccountsList joins each account to its own health row and descriptor (a2863)", () => {
  const container = makeNode("div");
  const accounts = [
    { id: 11, address: "g@example.com", kind: "gmail", driver: "gmail", display_name: "Gmail", enabled: true },
    { id: 22, address: "m@example.com", kind: "messages", driver: "messages", display_name: "Messages", enabled: true },
    { id: 33, address: "n@example.com", kind: "slack", display_name: "New", enabled: true },
  ];
  const health = [
    { account: "g@example.com", driver: "gmail", url_key: "https://mail.google.com/mail/u/0/",
      tab_state: "absent", signed_in: "yes", last_read_at: "2026-12-31T00:00:00Z", last_stored_at: "",
      open_state: "idle", open_attempts: 0, last_error: "", quiet: false, queued: 0, held: 0, failed: 0 },
    // No driver on this row, so the descriptor join must fall back to the account's driver/kind ("messages").
    { account: "m@example.com", driver: "", url_key: "https://messages.google.com/web/",
      tab_state: "asleep", signed_in: "yes", last_read_at: "", last_stored_at: "",
      open_state: "idle", open_attempts: 0, last_error: "", quiet: true, queued: 0, held: 0, failed: 0 },
    // n@example.com has NO health row at all.
  ];
  renderAccountsList(container, accounts, [], null, health, [GMAIL_DESC, MESSAGES_DESC]);

  // Each account shows ITS OWN status, never a neighbour's.
  assert.match(rowText(container, "Gmail"), /No tab open/);  // its own absent tab
  assert.match(rowText(container, "Messages"), /Tab asleep/); // its own asleep tab
  assert.ok(!rowText(container, "Gmail").includes("Tab asleep"), "the Gmail row didn't inherit Messages' status");

  // The account with no health row shows the idle no-tab line and offers only the quiet Sync now.
  assert.match(rowText(container, "New"), /No tab open/);
  assert.deepEqual(Object.keys(rowButtons(container, "New")), ["Sync now"]);

  // Capabilities follow the joined descriptor: Gmail allows "Open Gmail" (open_tab + a learned url_key);
  const gmailBtns = rowButtons(container, "Gmail");
  assert.ok(gmailBtns["Open Gmail"], "Gmail offers the open-tab fix");
  assert.equal(gmailBtns["Open Gmail"].disabled, false);
  // Messages — reached via the driver/kind fallback since its health row had no driver — forbids wake
  // (wake_tries 0), so the asleep fix falls back to reattach but still reads "Wake the tab".
  assert.ok(rowButtons(container, "Messages")["Wake the tab"], "Messages gets the reattach-fallback wake fix");
});

// A transient /api/sources(/health) failure must NOT wipe the cached health/descriptors (gatehouse bugs,
// #161): losing descriptors would also disable the nudge controls until a later good refresh. A failed
// best-effort request keeps the prior cache; only a success replaces it.
test("a failed source/health refresh keeps the prior cached health and descriptors (a2863)", async () => {
  global.uiState = {
    accounts: { accounts: [{ id: 1, address: "a@x", kind: "gmail" }], pending: [] },
    sourceHealth: {
      health: [{ account: "a@x", driver: "gmail", url_key: "https://mail.google.com/mail/u/0/",
        tab_state: "absent", signed_in: "yes", last_read_at: "2026-12-31T00:00:00Z", last_stored_at: "",
        open_state: "idle", open_attempts: 0, last_error: "", quiet: false, queued: 0, held: 0, failed: 0 }],
      descriptors: [{ id: "gmail", label: "Gmail", recovery: { wake_tries: 1, reattach_only: false, open_tab: true, open_cap: 5 } }],
    },
  };
  global.persistUiState = function () {};
  const acct = { accounts: [{ id: 1, address: "a@x", kind: "gmail" }], pending: [] };
  global.fetch = function () { return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(acct) }); };
  // accounts + extension-info succeed; /api/sources and /api/sources/health both FAIL.
  global.getJSON = function (url) {
    return url === "/api/extension-info" ? Promise.resolve(null) : Promise.reject(new Error("offline"));
  };
  const container = makeNode("div");
  await populateAccounts(container);

  // The failed refresh left the cache intact, not wiped to empty.
  assert.equal(global.uiState.sourceHealth.descriptors.length, 1);
  assert.equal(global.uiState.sourceHealth.health.length, 1);
  // So the row still shows the prior status and keeps its controls.
  assert.match(rowText(container, "a@x"), /No tab open/);
  assert.equal(rowButtons(container, "a@x")["Open Gmail"].disabled, false);
});
