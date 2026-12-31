// DOM-level tests for the Settings per-account health block (a2881) and the per-driver mirror toggle.
// The web app's render helpers use bare globals (el, getJSON, fetch, appSettings, patchSettings, …) that
// resolve against `global` under node, so we stub the minimum here BEFORE calling them -- the same
// pattern as tests/js/app-helpers.test.js. Fetch is mocked so we can assert what is (and isn't) POSTed.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

// A tiny DOM node: enough for el()'s contract (className/textContent) plus the attrs/handlers the panel
// sets. `click()` / `change()` fire the stored handler so we can drive a control exactly as a user would.
function makeNode(tag) {
  return {
    tagName: String(tag), className: "", textContent: "", id: "", type: "", title: "",
    value: "", disabled: false, children: [], _handlers: {},
    appendChild(c) { this.children.push(c); return c; },
    addEventListener(ev, fn) { this._handlers[ev] = fn; },
    setAttribute(k, v) { if (k === "title") this.title = v; },
    click() { if (this._handlers.click) this._handlers.click(); },
    change() { if (this._handlers.change) this._handlers.change(); },
  };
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
// Collect a block's buttons keyed by their __text span's text (as the forbidden-control test used to).
function buttonsByLabel(block) {
  const out = {};
  flatten(block).filter(function (n) { return n.tagName === "button"; }).forEach(function (b) {
    const span = (b.children || []).find(function (c) { return c.textContent; });
    out[span ? span.textContent : ""] = b;
  });
  return out;
}
function hasDotTone(block, tone) {
  return flatten(block).some(function (n) { return (n.className || "").includes("bento-status-dot--" + tone); });
}

// el(), matching web/static/app-helpers.js, over the stub document.
global.el = function (tag, className, text) {
  const node = makeNode(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
};
// The pure helpers the panel reads, from the real app.js. The per-account health block (a2881) reads the
// status mapping + capability helpers by their bento* names — the ones that actually resolve in the
// browser's shared script scope — so bind THOSE, not the bare aliases.
const app = require("../../web/static/app.js");
global.bentoSourceControlReason = app.sourceControlReason;
global.bentoOpenStateLabel = app.openStateLabel;
global.bentoAccountStatus = app.accountStatus;
global.bentoSyncedLabel = app.syncedLabel;
global.bentoAccountKindLabel = app.accountKindLabel;
global.bentoMirrorToggleSetting = app.mirrorToggleSetting;
global.bentoMirrorSelection = app.mirrorSelection;
global.bentoMirrorTristate = app.mirrorTristate;
global.buildAlert = function () { return makeNode("div"); }; // app-settings.js's own showSettingsStatus uses it

const { accountHealthBlock } = require("../../web/static/app-settings.js");
const { renderMirrorToggle } = require("../../web/static/app-settings-detail.js");

const DESCRIPTORS = [
  { id: "gmail", label: "Gmail", recovery: { wake_tries: 1, reattach_only: false, open_tab: true, open_cap: 5 }, mirror_setting: "gmail_label_mirror", mirror_actions: [] },
  { id: "messages", label: "Messages", recovery: { wake_tries: 0, reattach_only: true, open_tab: false, open_cap: 0 }, mirror_setting: "messages_mirror", mirror_actions: ["archive", "read"] },
  { id: "messenger", label: "Messenger", recovery: { wake_tries: 3, reattach_only: false, open_tab: true, open_cap: 5 }, mirror_setting: "messenger_mirror", mirror_actions: ["archive", "read"] },
];
function recordingFetch() {
  const calls = [];
  global.fetch = function (url, opts) {
    calls.push({ url: url, opts: opts });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
  };
  return calls;
}
// A default postJSON stub so renders that never click "Sync now" still have the global bound.
global.postJSON = function () { return Promise.resolve({}); };

const GMAIL_URL = "https://mail.google.com/mail/u/0/";
const MESSAGES_URL = "https://messages.google.com/web/";
const GMAIL_DESC = DESCRIPTORS.find((d) => d.id === "gmail");
const MESSAGES_DESC = DESCRIPTORS.find((d) => d.id === "messages");

function health(over) {
  return Object.assign({
    driver: "gmail", account: "you@example.com", url_key: GMAIL_URL,
    tab_state: "awake", signed_in: "yes", last_read_at: "", last_stored_at: "",
    open_state: "idle", open_attempts: 0, last_error: "", quiet: false,
    queued: 0, held: 0, failed: 0, duplicates: 0,
  }, over || {});
}

test("a healthy awake tab shows 'Working, last synced …', an ok dot, no fix button, and Sync now", () => {
  recordingFetch();
  const account = { id: 11, address: "you@example.com", kind: "gmail" };
  const block = accountHealthBlock(account, health({ last_read_at: "2026-12-31T13:47:00Z" }), GMAIL_DESC, { compact: false });
  assert.match(allText(block), /Working, last synced/);
  assert.ok(hasDotTone(block, "ok"), "ok dot present");
  const buttons = buttonsByLabel(block);
  assert.ok(buttons["Sync now"], "Sync now button exists");
  // Only the Sync now button — no contextual fix.
  assert.equal(Object.keys(buttons).length, 1, "no contextual fix button when healthy");
});

test("an asleep tab reads 'Tab asleep' and offers a 'Wake the tab' button that POSTs wake", async () => {
  const calls = recordingFetch();
  const account = { id: 11, address: "you@example.com", kind: "gmail" };
  const block = accountHealthBlock(account, health({ tab_state: "asleep" }), GMAIL_DESC, {});
  assert.match(allText(block), /Tab asleep/);
  assert.ok(hasDotTone(block, "warn"));
  const btn = buttonsByLabel(block)["Wake the tab"];
  assert.ok(btn, "a Wake the tab button renders");
  btn.click();
  await Promise.resolve();
  assert.equal(calls[0].url, "/api/sources/11/control");
  assert.deepEqual(JSON.parse(calls[0].opts.body), { action: "wake" });
});

test("a signed-out tab reads 'Signed out' and offers a 'Sign in' button that POSTs open_tab", async () => {
  const calls = recordingFetch();
  const block = accountHealthBlock({ id: 12, address: "you@example.com", kind: "gmail" }, health({ signed_in: "no" }), GMAIL_DESC, {});
  assert.match(allText(block), /Signed out/);
  assert.ok(hasDotTone(block, "error"));
  const btn = buttonsByLabel(block)["Sign in"];
  assert.ok(btn, "a Sign in button renders");
  btn.click();
  await Promise.resolve();
  assert.equal(calls[0].url, "/api/sources/12/control");
  assert.deepEqual(JSON.parse(calls[0].opts.body), { action: "open_tab" });
});

test("a wrong-account tab reads 'Signed in as another account' and offers 'Switch account' (open_tab)", async () => {
  const calls = recordingFetch();
  const block = accountHealthBlock({ id: 13, address: "you@example.com", kind: "gmail" }, health({ signed_in: "other" }), GMAIL_DESC, {});
  assert.match(allText(block), /Signed in as another account/);
  const btn = buttonsByLabel(block)["Switch account"];
  assert.ok(btn, "a Switch account button renders");
  btn.click();
  await Promise.resolve();
  assert.deepEqual(JSON.parse(calls[0].opts.body), { action: "open_tab" });
});

test("no tab reads 'No tab open' and offers an 'Open Gmail' button that POSTs open_tab", async () => {
  const calls = recordingFetch();
  const block = accountHealthBlock({ id: 14, address: "you@example.com", kind: "gmail" }, health({ tab_state: "absent" }), GMAIL_DESC, {});
  assert.match(allText(block), /No tab open/);
  const btn = buttonsByLabel(block)["Open Gmail"];
  assert.ok(btn, "an Open Gmail button renders");
  btn.click();
  await Promise.resolve();
  assert.deepEqual(JSON.parse(calls[0].opts.body), { action: "open_tab" });
});

test("duplicate tabs read 'Working' and offer 'Close the extra tab' (close_duplicates)", async () => {
  const calls = recordingFetch();
  const block = accountHealthBlock({ id: 15, address: "you@example.com", kind: "gmail" }, health({ duplicates: 2 }), GMAIL_DESC, {});
  assert.match(allText(block), /Working/);
  const btn = buttonsByLabel(block)["Close the extra tab"];
  assert.ok(btn, "a Close the extra tab button renders");
  btn.click();
  await Promise.resolve();
  assert.deepEqual(JSON.parse(calls[0].opts.body), { action: "close_duplicates" });
});

test("Google Messages: asleep falls back to reattach; absent hides the (forbidden) open_tab fix", async () => {
  const calls = recordingFetch();
  const msgHealth = { driver: "messages", account: "msgs@example.com", url_key: MESSAGES_URL,
    tab_state: "asleep", signed_in: "yes", last_read_at: "", last_stored_at: "",
    open_state: "idle", open_attempts: 0, last_error: "", quiet: false, queued: 0, held: 0, failed: 0, duplicates: 0 };
  const block = accountHealthBlock({ id: 22, address: "msgs@example.com", kind: "messages" }, msgHealth, MESSAGES_DESC, {});
  const btn = buttonsByLabel(block)["Wake the tab"];
  assert.ok(btn, "the Wake the tab button still renders for Messages");
  btn.click();
  await Promise.resolve();
  assert.deepEqual(JSON.parse(calls[0].opts.body), { action: "reattach" }, "wake is forbidden, reattach is the fallback");

  // absent: open_tab is forbidden for Messages, so no fix button at all (only Sync now).
  const absent = accountHealthBlock({ id: 23, address: "msgs@example.com", kind: "messages" },
    Object.assign({}, msgHealth, { tab_state: "absent" }), MESSAGES_DESC, {});
  assert.match(allText(absent), /No tab open/);
  const absentButtons = buttonsByLabel(absent);
  assert.ok(absentButtons["Sync now"]);
  assert.equal(Object.keys(absentButtons).length, 1, "the forbidden open_tab fix is hidden");
});

test("'Sync now' POSTs a full sweep to /api/sweep with the account address", async () => {
  recordingFetch();
  const posts = [];
  global.postJSON = function (url, body) { posts.push({ url: url, body: body }); return Promise.resolve({}); };
  const block = accountHealthBlock({ id: 11, address: "you@example.com", kind: "gmail" }, health(), GMAIL_DESC, {});
  buttonsByLabel(block)["Sync now"].click();
  await Promise.resolve();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "/api/sweep");
  assert.deepEqual(posts[0].body, { account: "you@example.com", full: true });
});

test("a null health row renders one plain line + idle dot and makes no /control POST", () => {
  const calls = recordingFetch();
  const block = accountHealthBlock({ id: 33, address: "new@example.com", kind: "gmail" }, null, GMAIL_DESC, {});
  assert.match(allText(block), /No tab open/);
  assert.ok(hasDotTone(block, "idle"), "idle dot for a never-reported account");
  assert.equal(calls.length, 0, "rendering posts nothing");
});

// --- Direct unit tests of the pure status helper (DOM-free). ---------------------------------------
test("bentoAccountStatus maps a healthy awake tab to ok + 'Working' + no fix", () => {
  const s = app.accountStatus({ kind: "gmail" }, health({ last_read_at: "2026-12-31T13:47:00Z" }), GMAIL_DESC);
  assert.equal(s.tone, "ok");
  assert.match(s.line, /^Working, last synced/);
  assert.equal(s.fix, null);
});

test("bentoAccountStatus maps asleep to warn + 'Tab asleep' + wake fix (reattach when wake forbidden)", () => {
  const gmail = app.accountStatus({ kind: "gmail" }, health({ tab_state: "asleep" }), GMAIL_DESC);
  assert.equal(gmail.tone, "warn");
  assert.equal(gmail.line, "Tab asleep");
  assert.deepEqual(gmail.fix, { action: "wake", label: "Wake the tab" });
  const messages = app.accountStatus({ kind: "messages" },
    { tab_state: "asleep", signed_in: "yes", url_key: MESSAGES_URL }, MESSAGES_DESC);
  assert.deepEqual(messages.fix, { action: "reattach", label: "Wake the tab" });
});

test("bentoSyncedLabel returns '' for empty/unparseable input", () => {
  assert.equal(app.syncedLabel(""), "");
  assert.equal(app.syncedLabel("not-a-date"), "");
});

// --- Per-driver mirror toggle (unchanged behaviour, kept intact). ---------------------------------
test("per-driver mirror toggle renders for a Messenger account and writes messenger_mirror", () => {
  recordingFetch();
  global.appSettings = { messenger_mirror: { enabled: false, dry_run: true } };
  const writes = [];
  global.patchSettings = function (body) { writes.push(body); };
  const anchor = makeNode("div");
  const descriptor = DESCRIPTORS.find((d) => d.id === "messenger");
  renderMirrorToggle(anchor, descriptor, { address: "fb@example.com", driver: "messenger" }, makeNode("div"));
  const select = flatten(anchor).find((n) => n.tagName === "select");
  assert.ok(select, "a mode select renders");
  assert.equal(select.value, "off"); // mirrors the stored {enabled:false}
  // The legend names the platform from the descriptor label, not a source literal.
  assert.match(allText(anchor), /Mirror archive & read to Messenger/);
  select.value = "on";
  select.change();
  assert.deepEqual(writes, [{ messenger_mirror: { enabled: true, dry_run: false } }]);
});

test("mirror toggle does NOT render for Slack (no mirror_setting) or Gmail (no mirror_actions)", () => {
  recordingFetch();
  global.appSettings = {};
  global.patchSettings = function () {};
  const slackAnchor = makeNode("div");
  renderMirrorToggle(slackAnchor, { id: "slack", label: "Slack", mirror_setting: null, mirror_actions: [] }, { address: "s@example.com" }, makeNode("div"));
  assert.equal(slackAnchor.children.length, 0);
  const gmailAnchor = makeNode("div");
  renderMirrorToggle(gmailAnchor, DESCRIPTORS.find((d) => d.id === "gmail"), { address: "g@example.com" }, makeNode("div"));
  assert.equal(gmailAnchor.children.length, 0);
});
