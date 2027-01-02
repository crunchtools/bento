"use strict";

// The de-dup cache of the real common.js: which scraped rows go to Bento again, and which never do (a2819).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const COMMON = fs.readFileSync(path.join(__dirname, "../../extension/chrome/common.js"), "utf8");

// Runs one pass per entry of `passes`, each the rows drawn at that moment; returns what each pass sent.
// `again` names the rows Bento sets aside on a pass, by its number from 0; `apart` is the minutes between passes;
// `acts` is the passes that come just after Bento handed the tab something to do.
function sentBy(source, passes, again = {}, apart = 0, acts = []) {
  const listeners = [];
  const clock = { now: Date.now() };
  const sent = [];
  let drawn = [];
  const noop = () => undefined;
  const context = vm.createContext({
    console, URL, clock, location: { hostname: "example.com" }, document: { documentElement: {} },
    setTimeout: noop, clearTimeout: noop, fetch: () => new Promise(noop),
    MutationObserver: function () { this.observe = noop; this.disconnect = noop; },
    chrome: { runtime: { id: "bento", getManifest: () => ({ version: "1" }), onMessage: { addListener: (heard) => listeners.push(heard) },
      sendMessage: (m, reply) => {
        if (m.type !== "BENTO_BATCH") return;
        sent[sent.length - 1].push(...m.messages);
        reply({ ok: true, stored: m.messages.length, again: again[sent.length - 2] });
      } } },
  });
  context.window = context;
  vm.runInContext("Date.now = () => clock.now", context);
  vm.runInContext(COMMON, context, { filename: "common.js" });
  sent.push([]);
  context.Bento.start(source, () => ({ account: "a", messages: drawn }));
  return passes.map((rows, pass) => {
    drawn = rows;
    if (acts.includes(pass)) listeners.forEach((heard) => heard({ type: source === "linkedin" ? "BENTO_LI_RUN" : "BENTO_APPLY_ACTIONS" }, {}, noop));
    sent.push([]);
    clock.now += apart * 60_000;
    context.Bento.syncNow();
    return sent[sent.length - 1];
  });
}
const counts = (source, passes, again) => sentBy(source, passes, again).map((rows) => rows.length);

test("a chat read, unread, then read again is sent at each change, and never while nothing changes", () => {
  for (const source of ["messages", "messenger", "linkedin"]) {
    const row = (unread) => [{ source_message_id: "Lc_1", source_thread_id: "c", snippet: "hi", unread }];
    assert.deepEqual(counts(source, [row(false), row(false), row(true), row(true), row(false), row(false)]), [1, 0, 1, 0, 1, 0], source);
  }
});

test("a list line Bento set aside goes again on the next pass, though nothing changed (a2985)", () => {
  for (const source of ["messages", "messenger", "linkedin"]) {
    const rows = ["c", "d"].map((cid) => ({ source_message_id: "L" + cid + "_1", source_thread_id: cid, snippet: "hi", unread: true }));
    const [, second, third, fourth] = sentBy(source, [rows, rows, rows, rows], { 0: ["Lc_1"], 1: ["Lc_1"] });
    assert.deepEqual([second, third, fourth].map((sent) => sent.map((r) => r.source_message_id)), [["Lc_1"], ["Lc_1"], []], source);
  }
});

test("a list line goes again every ten minutes, though nothing changed, and a message never does (a2985)", () => {
  for (const source of ["messages", "messenger", "linkedin"]) {
    const line = { source_message_id: "Lc_1", source_thread_id: "c", snippet: "hi", unread: true };
    const pass = [line, { ...line, source_message_id: "m1" }];
    const sent = sentBy(source, [pass, pass, pass, pass, pass], {}, 4).map((rows) => rows.map((row) => row.source_message_id));
    assert.deepEqual(sent, [["Lc_1", "m1"], [], [], ["Lc_1"], []], source);
  }
});

test("a list line goes again once Bento had the tab do something, though nothing changed (a3009)", () => {
  for (const source of ["messages", "messenger", "linkedin"]) {
    const line = { source_message_id: "Lc_1", source_thread_id: "c", snippet: "hi", unread: false };
    const pass = [line, { ...line, source_message_id: "m1" }];
    const sent = sentBy(source, [pass, pass, pass, pass, pass], { 2: ["Lc_1"] }, 0, [2]).map((rows) => rows.map((row) => row.source_message_id));
    assert.deepEqual(sent, [["Lc_1", "m1"], [], ["Lc_1"], ["Lc_1"], []], source);
  }
});

test("a LinkedIn chat whose newest line is taken back shows the line before it again", () => {
  const line = (id) => [{ source_message_id: "Lc_" + id, source_thread_id: "c", snippet: id }];
  assert.deepEqual(counts("linkedin", [line("one"), line("two"), line("one"), line("one")]), [1, 1, 1, 0]);
});

test("a chat drawn in two states at once is sent once for each, not on every pass", () => {
  const row = (snippet) => ({ source_message_id: "Lc_1", source_thread_id: "c", snippet });
  const both = [row("hi"), row("Request: hi")];
  assert.deepEqual(counts("messenger", [both, both, both]), [2, 0, 0]);
});

test("a message drawn differently in two views is not sent again on every switch between them", () => {
  const drawn = { gmail: ["1a", {}], slack: ["1767000000.1", {}], messenger: ["Mc_1", { media: [{ kind: "link", url: "", title: "" }] }] };
  for (const [source, [id, other]] of Object.entries(drawn)) {
    const one = [{ source_message_id: id, source_thread_id: "t", snippet: "hi", date: "10:17 PM" }];
    const two = [{ ...one[0], date: "Today at 10:17 PM", ...other }];
    assert.deepEqual(counts(source, [one, two, one, two, one]), [1, 1, 0, 0, 0], source);
  }
});
