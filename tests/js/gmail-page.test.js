"use strict";
// Bento's two Gmail scripts together, against a stand-in for Gmail's sync service: what they ask Gmail
// for, what they change there, and what they hand back to Bento.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXTENSION = path.join(__dirname, "../../extension/chrome");
const read = (name) => fs.readFileSync(path.join(EXTENSION, name), "utf8");
const plain = (v) => JSON.parse(JSON.stringify(v));
const dec = (hex) => BigInt("0x" + hex).toString();

// ``mail`` is [{thread, hex, labels, email, ts}] (hex ids). ``find(query, message)`` says what a search
// matches; Gmail returns every message of a matching thread. ``more`` is the flag it puts on the list.
function gmailPage({ mail, find, more = 0 }) {
  const page = { listeners: [], lists: [], changes: [], posts: [] };
  const messageRow = (m) => {
    const row = new Array(56).fill(null);
    Object.assign(row, { 0: "msg-f:" + dec(m.hex), 1: [1, m.email || "a@example.com", ""], 6: m.ts || 1, 9: "", 10: m.labels.slice(), 55: m.hex });
    return row;
  };
  const listOf = (query) => {
    const threads = [...new Set(mail.filter((m) => find(query, m)).map((m) => m.thread))];
    return threads.map((t) => {
      const node = new Array(20).fill(null);
      return Object.assign(node, { 0: "s", 1: "", 2: 1, 3: "thread-f:" + dec(t), 4: mail.filter((m) => m.thread === t).map(messageRow), 19: t });
    });
  };
  // A label change: [add, remove, [message ids]], wherever it sits in the request.
  const applyChange = (node) => {
    if (!Array.isArray(node)) return;
    const [add, remove, ids] = node;
    if (Array.isArray(ids) && ids.length && ids.every((id) => /^msg-/.test(id))) {
      const hexes = ids.map((id) => BigInt(id.slice(6)).toString(16));
      page.changes.push({ add: add || [], remove: remove || [], hexes });
      mail.filter((m) => hexes.includes(m.hex)).forEach((m) => {
        m.labels = m.labels.filter((l) => !(remove || []).includes(l)).concat((add || []).filter((l) => !m.labels.includes(l)));
      });
      return;
    }
    node.forEach(applyChange);
  };
  function XHR() { this.status = 200; }
  Object.assign(XHR.prototype, {
    open(_method, url) { this.url = url; },
    setRequestHeader() {},
    addEventListener() {},
    send(body) {
      const payload = JSON.parse(body);
      if (/\/i\/bv/.test(this.url)) {
        const [, count, , query] = payload[0];
        page.lists.push({ query, count });
        this.responseText = JSON.stringify([0, null, null, more, listOf(query)]);
      } else {
        page.posts.push(payload);
        applyChange(payload);
        this.responseText = "[]";
      }
      if (this.onload) setImmediate(() => this.onload());
    },
  });
  const heard = [];
  const document = { hidden: true, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], title: "" };
  const context = vm.createContext({
    console, URL, document, XMLHttpRequest: XHR, setTimeout, clearTimeout, BigInt, crypto,
    location: { href: "https://mail.google.com/mail/u/0/", origin: "https://mail.google.com", hash: "#inbox" },
    addEventListener: (type, fn) => { if (type === "message") heard.push(fn); },
    removeEventListener: (_type, fn) => { const at = heard.indexOf(fn); if (at >= 0) heard.splice(at, 1); },
    chrome: { runtime: { lastError: null, sendMessage() {}, onMessage: { addListener: (fn) => page.listeners.push(fn) } } },
  });
  context.window = context;
  context.postMessage = (data) => setImmediate(() => heard.slice().forEach((fn) => fn({ source: vm.runInContext("window", context), data: plain(data) })));
  context.Bento = { q: () => null, attr: () => "", text: () => "", start() {} };
  ["gmail-sync.js", "content.js"].forEach((name) => vm.runInContext(read(name), context, { filename: name }));
  // Gmail's own first request, whose session headers Bento's requests reuse.
  const own = new XHR();
  own.open("POST", "https://mail.google.com/sync/u/0/i/s?c=1");
  own.setRequestHeader("X-Framework-Xsrf-Token", "t");
  own.send("[]");
  page.ask = (message) => new Promise((resolve) => { page.listeners.forEach((fn) => fn(message, null, (r) => resolve(plain(r)))); });
  page.act = async (action) => (await page.ask({ type: "BENTO_APPLY_ACTIONS", actions: [{ id: 1, ...action }] })).results[0];
  return page;
}

const T = "1a2c43cf139689bc";
const M1 = "1a2c43cf182b3a92";
const REMINDER = "1a2c532103b864b7";
const conversation = (label) => [
  { thread: T, hex: M1, labels: label ? [label] : [], ts: 100 },
  { thread: T, hex: REMINDER, labels: ["^t_r", "^excl"].concat(label ? [label] : []), email: "(unknown sender)", ts: 200 },
];

test("an inbox read is whole only when Gmail says there is no more, and never asks past what it can tell", async () => {
  for (const [more, complete] of [[0, true], [1, false], [null, false]]) {
    const page = gmailPage({ mail: conversation("^i"), find: () => true, more });
    assert.equal((await page.ask({ type: "BENTO_READ_INBOX", cutoffMs: 0 })).complete, complete);
    assert.equal((await page.ask({ type: "BENTO_READ_DRAFTS", cutoffMs: 0 })).complete, complete);
    assert.ok(page.lists.every((l) => l.count < 250)); // at 250 Gmail says "no more" even when there is
  }
});

test("a snooze reminder is named, never handed over as mail", async () => {
  const page = gmailPage({ mail: conversation("^i"), find: () => true });
  const inbox = await page.ask({ type: "BENTO_READ_INBOX", cutoffMs: 0 });
  assert.deepEqual(inbox.rows.map((r) => r.source_message_id), [M1]);
  assert.deepEqual(inbox.reminders, [REMINDER]);
});

test("a suspected reminder is confirmed only by Gmail's reminder label", async () => {
  const find = (query, m) => (query.startsWith("label:^t_r ") ? m.labels.includes("^t_r") : !m.labels.includes("^excl"));
  const page = gmailPage({ mail: conversation(""), find });
  const found = await page.ask({ type: "BENTO_READ_MESSAGES", ids: [M1], reminders: [REMINDER, M1] });
  assert.deepEqual(found, { ok: true, folders: { [M1]: [] }, reminders: [REMINDER] });
});

test("archive takes the reminder out of Gmail's inbox too, or the conversation would stay there", async () => {
  const mail = conversation("^i");
  const page = gmailPage({ mail, find: () => true });
  assert.equal((await page.act({ action: "archive", gmail_thread_ids: [T], gmail_messages: { [T]: [M1] } })).ok, true);
  assert.ok(mail.every((m) => !m.labels.includes("^i")));
});

test("Move to Inbox puts Gmail's inbox label back on the conversation and checks that it took", async () => {
  const mail = conversation("");
  const page = gmailPage({ mail, find: () => true });
  const done = await page.act({ action: "unarchive", gmail_thread_ids: [T], gmail_messages: { [T]: [M1] } });
  assert.equal(done.ok, true);
  assert.deepEqual(page.changes.map((c) => [c.add, c.remove]), [[["^i"], []]]);
  assert.ok(mail[0].labels.includes("^i"));
});

test("a new snooze is set on the last real message, not on an old reminder", async () => {
  const mail = conversation("^i");
  const page = gmailPage({ mail, find: () => true });
  assert.equal((await page.act({ action: "snooze", gmail_thread_ids: [T], wake_ms: 4102444800000 })).ok, true);
  assert.ok(mail.every((m) => m.labels.includes("^t_z") && !m.labels.includes("^i"))); // the whole conversation goes
  const [, [, [, schedule]]] = page.posts.find((p) => p[1] && p[1][0]).at(1)[0]; // the second of its two parts
  assert.ok(JSON.stringify(schedule).includes(dec(M1)));
  assert.ok(!JSON.stringify(schedule).includes(dec(REMINDER)));
});
