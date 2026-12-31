// DOM-level tests for the Settings source-health panel and the per-driver mirror toggle (a2849 S9a).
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

// el(), matching web/static/app-helpers.js, over the stub document.
global.el = function (tag, className, text) {
  const node = makeNode(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
};
// The pure helpers the panel reads, from the real app.js. The per-account health block (a2863) reads the
// capability + open-state helpers by their bento* names — the ones that actually resolve in the browser's
// shared script scope — so bind THOSE, not the bare aliases the old standalone panel used.
const app = require("../../web/static/app.js");
global.bentoSourceControlReason = app.sourceControlReason;
global.bentoOpenStateLabel = app.openStateLabel;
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

// The per-account health block (a2863) folded the old Source-health card into each account's row and
// dialog. It takes this account's health row + its /api/sources descriptor directly, and the account's own
// id for the control POST (no address→id mapping: the row IS the account).
const GMAIL_DESC = DESCRIPTORS.find((d) => d.id === "gmail");
const MESSAGES_DESC = DESCRIPTORS.find((d) => d.id === "messages");

test("account health block shows the acceptance fields in plain words", () => {
  recordingFetch();
  const account = { id: 11, address: "you@example.com", kind: "gmail" };
  const health = {
    driver: "gmail", account: "you@example.com", url_key: "https://mail.google.com/mail/u/0/",
    tab_state: "asleep", signed_in: "yes", last_read_at: "", last_stored_at: "",
    open_state: "waiting", open_attempts: 2, last_error: "the tab stopped answering",
    quiet: true, queued: 3, held: 1, failed: 0,
  };
  const block = accountHealthBlock(account, health, GMAIL_DESC, { compact: false });
  const text = allText(block);
  assert.match(text, /asleep/);          // tab state, never the raw code
  assert.match(text, /Signed in: yes/);
  assert.match(text, /Last synced never/); // empty time -> "never"
  assert.match(text, /3 queued/);        // work waiting (the dialog's non-compact detail)
  assert.match(text, /No sync in a while/); // quiet marker
  assert.match(text, /waiting to open \(attempt 2 of 5\)/); // open state, attempt N of M from open_cap
  assert.match(text, /the tab stopped answering/); // last error shown when non-empty
});

test("account health block reads signed_in 'other' as 'another account' (a2848)", () => {
  recordingFetch();
  const account = { id: 11, address: "you@example.com", kind: "gmail" };
  const health = {
    driver: "gmail", account: "you@example.com", url_key: "https://mail.google.com/mail/u/0/",
    tab_state: "awake", signed_in: "other", last_read_at: "", last_stored_at: "",
    open_state: "idle", open_attempts: 0, last_error: "", quiet: false, queued: 0, held: 0, failed: 0,
  };
  const block = accountHealthBlock(account, health, GMAIL_DESC, { compact: false });
  assert.match(allText(block), /Signed in: another account/); // the wrong-account tab is called out, not "unknown"
});

test("the compact (row) health block drops the waiting detail but keeps status + warnings", () => {
  recordingFetch();
  const account = { id: 11, address: "you@example.com", kind: "gmail" };
  const health = {
    driver: "gmail", account: "you@example.com", url_key: "https://mail.google.com/mail/u/0/",
    tab_state: "asleep", signed_in: "yes", last_read_at: "", last_stored_at: "",
    open_state: "idle", open_attempts: 0, last_error: "", quiet: true, queued: 3, held: 1, failed: 0,
  };
  const text = allText(accountHealthBlock(account, health, GMAIL_DESC, { compact: true }));
  assert.match(text, /Signed in: yes/);
  assert.match(text, /No sync in a while/);
  assert.ok(!text.includes("queued"), "the compact row omits the queued/held/failed counts");
});

test("Google Messages: open_tab/wake/close_duplicates greyed with a reason and NOT posted; read_now/reattach post", async () => {
  const calls = recordingFetch();
  const account = { id: 22, address: "msgs@example.com", kind: "messages" };
  const health = {
    driver: "messages", account: "msgs@example.com", url_key: "https://messages.google.com/web/",
    tab_state: "awake", signed_in: "yes", last_read_at: "2026-12-31T00:00:00Z", last_stored_at: "",
    open_state: "idle", open_attempts: 0, last_error: "", quiet: false, queued: 0, held: 0, failed: 0,
  };
  const block = accountHealthBlock(account, health, MESSAGES_DESC, { compact: false });
  const button = {};
  flatten(block).filter(function (n) { return n.tagName === "button"; }).forEach(function (b) {
    const span = (b.children || []).find(function (c) { return c.textContent; });
    button[span ? span.textContent : ""] = b;
  });
  for (const label of ["Open a tab", "Wake", "Close duplicates"]) {
    assert.equal(button[label].disabled, true, label + " must be disabled");
    assert.ok(button[label].title, label + " must carry a reason");
    button[label].click(); // a forbidden control is never POSTed
  }
  assert.equal(calls.length, 0, "no forbidden control reached the server");
  for (const label of ["Read now", "Re-attach"]) {
    assert.equal(button[label].disabled, false, label + " stays enabled");
  }
  button["Read now"].click();
  await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/sources/22/control"); // the account's own id, no address mapping needed
  assert.deepEqual(JSON.parse(calls[0].opts.body), { action: "read_now" });
});

test("an account with no health row yet shows a one-line hint and no controls", () => {
  recordingFetch();
  const block = accountHealthBlock({ id: 33, address: "new@example.com", kind: "gmail" }, null, GMAIL_DESC, {});
  assert.match(allText(block), /No status yet/);
  assert.equal(flatten(block).filter((n) => n.tagName === "button").length, 0);
});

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
