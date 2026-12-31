"use strict";

// The real Messenger content script on a simulated page, for the platform phrase-search handler (a2865 S19).
// BENTO_SEARCH drives Messenger's OWN chat search field, lets the results render, and hands the matches back
// as ingest rows -- READ-ONLY (only type into search and read results, then clear). The DOM engine mirrors
// tests/js/messenger-page.test.js (the same Node + selector machinery messenger-content.js is proven against);
// a dedicated harness here keeps the search UI (field + results region) separate from the row-menu one.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = (name) => fs.readFileSync(path.join(__dirname, "../../extension/chrome", name), "utf8");

// --- a small DOM: elements, and the selectors the script uses (tag, [attr op "value" i], descendants, commas)
const PART = /\[([\w-]+)(?:([*^$]?=)["']?([^"'\]]*)["']?\s*(i)?)?\]/g;
function fits(el, compound) {
  const tag = /^[\w*]+/.exec(compound);
  if (tag && tag[0] !== "*" && tag[0] !== el.tag) return false;
  return [...compound.matchAll(PART)].every(([, name, op, want, loose]) => {
    let have = el.getAttribute(name);
    if (have === null || !op) return have !== null;
    let value = want;
    if (loose) { have = have.toLowerCase(); value = want.toLowerCase(); }
    return { "=": have === value, "*=": have.includes(value), "^=": have.startsWith(value), "$=": have.endsWith(value) }[op];
  });
}
function matches(el, selector) {
  return selector.split(",").some((one) => {
    const chain = one.trim().match(/(?:\[[^\]]*\]|[^\s[])+/g);
    if (!fits(el, chain.pop())) return false;
    let up = el.parentElement;
    for (; chain.length && up; up = up.parentElement) if (fits(up, chain[chain.length - 1])) chain.pop();
    return !chain.length;
  });
}
class Node {
  constructor(tag, attrs = {}, kids = [], press = null) {
    Object.assign(this, { tag, attrs, press, tagName: tag.toUpperCase(), kids: [], parentElement: null, heard: [],
      scrollTop: 0, scrollHeight: 0, clientHeight: 0 });
    kids.forEach((kid) => (typeof kid === "string" ? (this.words = kid) : this.add(kid)));
  }
  add(kid) { kid.parentElement = this; this.kids.push(kid); return kid; }
  remove() { this.parentElement.kids = this.parentElement.kids.filter((k) => k !== this); this.parentElement = null; }
  get children() { return this.kids; }
  get isConnected() { return this.tag === "html" || (!!this.parentElement && this.parentElement.kids.includes(this) && this.parentElement.isConnected); }
  get childNodes() { return this.words ? [{ textContent: this.words }, ...this.kids] : this.kids; }
  get textContent() { return (this.words || "") + this.kids.map((k) => k.textContent).join(""); }
  get all() { return this.kids.flatMap((k) => [k, ...k.all]); }
  getAttribute(name) { return this.attrs[name] ?? null; }
  hasAttribute(name) { return name in this.attrs; }
  querySelectorAll(selector) { return this.all.filter((el) => matches(el, selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) { return matches(this, selector) ? this : this.parentElement && this.parentElement.closest(selector); }
  getClientRects() { return this.hidden ? [] : [{}]; }
  getBoundingClientRect() { return { width: this.wide || 0 }; }
  click() { this.dispatchEvent({ type: "click" }); }
  dispatchEvent(event) {
    this.heard.push(event.type);
    if (event.type !== "click" || !this.press || this.attrs["aria-disabled"] === "true") return;
    this.heard = [];
    this.press();
  }
}

// ``corpus`` is Messenger's own message history as search can reach it: [{cid, name, text, when}]. A phrase
// search renders a result row for each message whose text contains the phrase (case-insensitive), in the one
// "Search results" region -- the same row shape scrapeList reads (an anchor to /t/<cid>, a dir="auto" text
// span, and an <abbr> time). ``fieldMissing`` leaves the search field out (the failure path); ``decoys`` adds
// a composer and a Send button in the pane that a read-only search must never touch.
function openSearchPage({ corpus = [], fieldMissing = false, decoys = true } = {}) {
  const page = { now: 1e12, timers: [], listeners: [], diags: [], typed: [], clickedResults: [], touched: [] };
  const later = (ms, fn) => page.timers.push({ at: page.now + (ms || 0), fn });
  const body = new Node("body");
  page.body = body;
  // An (empty) Chats list, as the live column holds before a search.
  body.add(new Node("div", { role: "grid", "aria-label": "Chats" }));

  const region = body.add(new Node("div", { "aria-label": "Search results" }));
  page.region = region;
  const renderResults = (value) => {
    region.kids = [];
    const needle = (value || "").toLowerCase();
    if (!needle) return;
    corpus.filter((m) => m.text.toLowerCase().includes(needle)).forEach((m) => {
      const href = (m.e2ee ? "/e2ee/t/" : "/t/") + m.cid;
      const link = new Node("a", { href, "aria-label": m.name }, [m.name], () => page.clickedResults.push(m.cid));
      const textSpan = new Node("span", { dir: "auto" }, [m.text]);
      const when = new Node("abbr", {}, [m.when || "3:04 PM"]);
      const cell = new Node("div", { role: "gridcell" }, [link, textSpan, when]);
      region.add(new Node("div", { role: "row" }, [cell]));
    });
  };

  if (!fieldMissing) {
    const field = new Node("input", { role: "combobox", type: "search", "aria-label": "Search Messenger" });
    field.value = "";
    field.focus = () => { page.touched.push("field-focus"); };
    field.blur = () => { page.blurred = true; };
    field.dispatchEvent = (e) => {
      if (e.type !== "input") return;
      page.typed.push(field.value);
      renderResults(field.value);
    };
    body.add(field);
    page.field = field;
  }

  // Decoy write affordances: a read-only search must never type into the composer nor press Send.
  if (decoys) {
    const main = body.add(new Node("div", { role: "main" }));
    const box = new Node("div", { role: "textbox", contenteditable: "true" }, [""]);
    box.dispatchEvent = () => page.touched.push("composer");
    main.add(box);
    main.add(new Node("div", { role: "button", "aria-label": "Send" }, [], () => page.touched.push("send")));
  }

  const document = Object.assign(new Node("html", {}, [body]), {
    body, documentElement: body, visibilityState: "visible", hasFocus: () => true, addEventListener: () => undefined,
    getElementById: () => null, dispatchEvent: () => undefined,
    createElement: (tag) => { const el = new Node(tag, {}, []); el.style = {}; return el; },
    createRange: () => ({ selectNodeContents: () => undefined }),
    execCommand: () => undefined,
  });
  body.appendChild = (el) => body.add(el);
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [page.now])); }
    static now() { return page.now; }
  }
  class FakeEvent { constructor(type, init) { Object.assign(this, init, { type }); } }
  const storage = (kept) => ({ getItem: (k) => kept[k] ?? null, setItem: (k, v) => { kept[k] = String(v); }, removeItem: (k) => { delete kept[k]; } });
  const context = vm.createContext({
    console, URL, document, Date: FakeDate, Event: FakeEvent, MouseEvent: FakeEvent, PointerEvent: FakeEvent, KeyboardEvent: FakeEvent,
    location: { hostname: "www.messenger.com", host: "www.messenger.com", pathname: "/", search: "" },
    localStorage: storage({}), sessionStorage: storage({}),
    setTimeout: (fn, ms) => later(ms, fn), clearTimeout: () => undefined, setInterval: () => 0,
    fetch: () => new Promise(() => undefined), // the server's long poll never answers
    FileReader: class { readAsDataURL() { this.result = ""; this.onload(); } },
    getSelection: () => ({ removeAllRanges: () => undefined, addRange: () => undefined }),
    MutationObserver: function () { this.observe = this.disconnect = () => undefined; },
    chrome: { runtime: { id: "bento", getManifest: () => ({ version: "1" }), onMessage: { addListener: (fn) => page.listeners.push(fn) },
      sendMessage: (m, reply) => {
        if (m.type === "BENTO_BG_TICK") { later(m.ms, () => reply({ ok: true })); return; }
        if (m.type === "BENTO_MSGR_BACKFILL_CLAIM") { reply({ granted: false }); return; }
        if (m.diag) page.diags.push(m.diag);
        if (reply) reply({ ok: true, stored: (m.messages || []).length });
      } } },
  });
  context.chrome.storage = { local: {
    get: () => Promise.resolve({}),
    set: () => Promise.resolve(),
  } };
  context.window = context;
  ["common.js", "messenger-content.js"].forEach((name) => vm.runInContext(read(name), context, { filename: name }));

  page.run = async (ms) => {
    const end = page.now + ms;
    for (;;) {
      await new Promise(setImmediate);
      page.timers.sort((a, b) => a.at - b.at);
      if (!page.timers.length || page.timers[0].at > end) break;
      const next = page.timers.shift();
      page.now = Math.max(page.now, next.at);
      next.fn();
    }
    page.now = end;
  };
  page.search = async (query, ms = 20000) => {
    let reply;
    let answered = 0;
    // Clone across the vm realm boundary so the reply's arrays/objects carry this realm's prototypes (else
    // assert.deepEqual sees "same structure but not reference-equal"), as the Gmail harness does with plain().
    page.listeners.forEach((fn) => fn({ type: "BENTO_SEARCH", query }, null, (r) => { reply = JSON.parse(JSON.stringify(r)); answered++; }));
    await page.run(ms);
    return { reply: reply || null, answered };
  };
  page.resultCids = () => region.querySelectorAll('a[href^="/t/"], a[href*="/e2ee/t/"]')
    .map((a) => a.getAttribute("href").match(/\/t\/([^/?#]+)/)[1]);
  return page;
}

const CORPUS = [
  { cid: "100", name: "Alice", text: "the old plan we discussed", when: "3:04 PM" },
  { cid: "200", name: "Bob Jones", text: "nothing relevant in here", when: "1w" },
  { cid: "300", name: "Carol", text: "still the old plan after all", when: "Mon 9:00 AM" },
];

test("an empty phrase answers synchronously and never touches Messenger's search (a2865 S19)", async () => {
  const page = openSearchPage({ corpus: CORPUS });
  // The handler strips the quotes, is left with nothing, and replies the empty shape before any async work --
  // Messenger's own search field is never typed into.
  const { reply, answered } = await page.search('  ""  ');
  assert.deepEqual(reply, { rows: [], truncated: false });
  assert.equal(answered, 1);
  assert.deepEqual(page.typed, []); // nothing was entered
});

test("a matching phrase returns the hits as ingest rows, shaped as the scrape produces (a2865 S19)", async () => {
  const page = openSearchPage({ corpus: CORPUS });
  const { reply } = await page.search("old plan");
  // Only the two conversations whose message matched come back, each the content script's own list-row shape.
  assert.deepEqual(reply.rows.map((r) => r.source_thread_id), ["100", "300"]);
  assert.ok(reply.rows.every((r) => r.source === "messenger"));
  assert.ok(reply.rows.every((r) => /^L/.test(r.source_message_id))); // the normal list-row id
  assert.deepEqual(reply.rows.map((r) => r.snippet), ["the old plan we discussed", "still the old plan after all"]);
  assert.equal(reply.truncated, false); // two hits, well under the cap
  assert.equal(reply.error, "");
});

test("embedded quotes are stripped before the phrase reaches Messenger's search (a2865 S19)", async () => {
  const page = openSearchPage({ corpus: [{ cid: "500", name: "Dave", text: "please say hi now ok", when: "2:00 PM" }] });
  const { reply } = await page.search('say "hi" now');
  assert.deepEqual(page.typed.filter(Boolean), ["say hi now"]); // one clean phrase, no quotes, reached the field
  assert.ok(page.typed.every((t) => t.indexOf('"') < 0));
  assert.deepEqual(reply.rows.map((r) => r.source_thread_id), ["500"]);
});

test("a search that fills to the cap flags its result as truncated (a2865 S19)", async () => {
  const many = Array.from({ length: 51 }, (_, i) => ({ cid: String(1000 + i), name: "Chat " + i, text: "a common thing", when: "1d" }));
  const page = openSearchPage({ corpus: many });
  const { reply } = await page.search("common");
  assert.equal(reply.rows.length, 50);
  assert.equal(reply.truncated, true);
});

test("after the search the field is cleared and the results are gone -- the Chats list view is restored (a2865 S19)", async () => {
  const page = openSearchPage({ corpus: CORPUS });
  await page.search("old plan");
  assert.equal(page.field.value, ""); // the box is emptied, so Messenger drops the results
  assert.equal(page.typed.at(-1), ""); // the clear fired "input" on the empty value
  assert.deepEqual(page.resultCids(), []); // no results left rendered
});

test("the search is READ-ONLY: it touches no send, react or conversation affordance (a2865 S19)", async () => {
  const page = openSearchPage({ corpus: CORPUS });
  await page.search("old plan");
  assert.deepEqual(page.clickedResults, []); // no conversation was opened (that would mark it read)
  assert.ok(page.touched.indexOf("composer") < 0 && page.touched.indexOf("send") < 0); // nothing was typed or sent
});

test("a search with no field answers empty WITH an error, never the phrase, not a hang (a2865 S19)", async () => {
  const page = openSearchPage({ corpus: CORPUS, fieldMissing: true });
  const { reply, answered } = await page.search("old plan");
  assert.equal(answered, 1); // it always answers, so the worker never waits out its timeout
  assert.deepEqual([reply.rows.length, reply.truncated], [0, false]);
  assert.ok(reply.error && reply.error.indexOf("old plan") < 0); // a diagnostic, never the phrase
});
