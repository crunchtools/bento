"use strict";

// The real Messenger content script on a simulated page, for the platform phrase-search handler (a2865 S19, a2965).
// BENTO_SEARCH drives Messenger's OWN search, READ-ONLY, and hands the matching conversations back as ingest rows.
//
// The simulated page is the live one as measured on 2027-01-01 (a2979); see openSearchPage. The DOM engine mirrors
// tests/js/messenger-page.test.js.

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

// ``corpus`` is Messenger's own message history as search can reach it: [{cid, name, text, when, e2ee}]. The page is the
// live one as measured (a2979). Typing draws suggestions a second later, the last "Search messages for <phrase>"; Enter
// and a click on that suggestion do nothing, only a click on the link inside it searches. The results then take the
// place of the chat list AND the search box: a conversation with one match shows the message and its age, exactly as a
// chat-list row does; one with more shows "N matched messages" (twice). "Back" brings the list and the box back.
// ``fieldMissing`` leaves the box out. ``neverRuns`` makes the link do nothing. ``silent`` draws an empty results page
// with no word on it. ``unseen`` is a tab nobody looks at, where Chrome runs no animation frame, and Messenger opens its
// results in one. ``chats`` are the rows of the chat list. ``decoys`` adds a composer and a Send button.
function openSearchPage({ corpus = [], chats = [], fieldMissing = false, neverRuns = false, silent = false, unseen = false, noSearchEntry = false, decoys = true, focused = false } = {}) {
  const page = { now: 1e12, timers: [], listeners: [], diags: [], typed: [], keys: [], clickedResults: [], touched: [], posts: [], frames: 0, submits: 0 };
  const later = (ms, fn) => page.timers.push({ at: page.now + (ms || 0), fn });
  const body = new Node("body");
  page.body = body;
  const side = body.add(new Node("div"));
  const span = (words) => new Node("span", { dir: "auto" }, [words]);
  // A row as Messenger draws it in the chat list and for a single match: no label, the text and age also as one span.
  const lineRow = (m) => new Node("div", { role: "row" }, [new Node("div", { role: "gridcell" }, [
    new Node("a", { href: (m.e2ee ? "/e2ee/t/" : "/t/") + m.cid + "/", role: "link" },
      [span(m.name), new Node("span", { dir: "auto" }, [span(m.text), span("·"), new Node("abbr", {}, [m.when || "1w"])])],
      () => page.clickedResults.push(m.cid))])]);
  const countRow = (m, n) => new Node("div", { role: "row" }, [new Node("div", { role: "gridcell" }, [
    new Node("a", { href: "/t/" + m.cid + "/", role: "link" }, [span(m.name), new Node("span", { dir: "auto" }, [span(n + " matched messages")])],
      () => page.clickedResults.push(m.cid))])]);

  const field = new Node("input", { role: "combobox", type: "search", "aria-label": "Search Messenger" });
  field.focus = () => { page.touched.push("field-focus"); };
  field.blur = () => { page.blurred = true; };
  field.dispatchEvent = (e) => {
    if (e.type !== "input") { page.keys.push(e.type); return; } // Enter does nothing here
    page.typed.push(field.value);
    const value = field.value;
    page.suggestions.kids = [];
    if (value) later(1000, () => { if (field.value === value && field.isConnected) suggest(value); });
  };
  page.field = field;
  const showList = () => {
    side.kids = [];
    field.value = "";
    if (!fieldMissing) side.add(field);
    side.add(new Node("div", { role: "grid", "aria-label": "Chats" }, chats.map(lineRow)));
    page.suggestions = side.add(new Node("div", { role: "listbox" }));
  };
  const suggest = (value) => {
    page.suggestions.add(new Node("div", { role: "option" }, [new Node("a", { href: "/t/900/" }, ["Suggested Person"], () => page.clickedResults.push("900"))]));
    if (noSearchEntry) return;
    page.suggestions.add(new Node("div", { role: "option" }, [
      new Node("a", { href: "#", role: "none" }, ["Search messages for " + value], () => { if (!neverRuns) context.requestAnimationFrame(() => later(170, () => page.showResults(value))); })]));
  };
  page.showResults = (value) => {
    page.submits++;
    side.kids = [];
    side.add(new Node("div", {}, [new Node("h2", {}, ["Search"]),
      new Node("div", {}, [new Node("div", { role: "button", "aria-label": "Back" }, [], () => { page.backs = (page.backs || 0) + 1; showList(); })]),
      new Node("div", {}, [new Node("div", { role: "button", "aria-label": "Clear search" }, [], () => page.touched.push("clear"))])]));
    const hits = new Map();
    corpus.forEach((m) => { if (m.text.toLowerCase().includes(value.toLowerCase())) hits.set(m.cid, (hits.get(m.cid) || []).concat(m)); });
    const grid = side.add(new Node("div", { role: "grid" })); // no label
    for (const found of hits.values()) grid.add(found.length === 1 ? lineRow(found[0]) : countRow(found[0], found.length));
    if (!hits.size && !silent) side.add(new Node("div", { role: "status" }, ["No results"]));
  };
  showList();

  // Decoy write affordances: a read-only search must never type into the composer nor press Send.
  if (decoys) {
    const main = body.add(new Node("div", { role: "main" }));
    const box = new Node("div", { role: "textbox", contenteditable: "true" }, [""]);
    box.dispatchEvent = () => page.touched.push("composer");
    main.add(box);
    main.add(new Node("div", { role: "button", "aria-label": "Send" }, [], () => page.touched.push("send")));
  }

  const document = Object.assign(new Node("html", {}, [body]), {
    body, documentElement: body, visibilityState: unseen ? "hidden" : "visible", hidden: unseen, hasFocus: () => focused, addEventListener: () => undefined,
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
    location: { origin: "https://www.messenger.com", hostname: "www.messenger.com", host: "www.messenger.com", pathname: "/", search: "" },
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
        page.posts.push(JSON.parse(JSON.stringify(m)));
        if (reply) reply({ ok: true, stored: (m.messages || []).length });
      } } },
  });
  context.chrome.storage = { local: {
    get: () => Promise.resolve({}),
    set: () => Promise.resolve(),
  } };
  context.window = context;
  const hearing = [];
  Object.assign(context, {
    performance: { now: () => page.now }, IntersectionObserver: class {}, cancelAnimationFrame: () => undefined,
    requestAnimationFrame: (draw) => { page.frames++; if (!unseen) later(16, draw); return page.frames; },
    addEventListener: (type, fn) => { if (type === "message") hearing.push(fn); },
    postMessage: (data) => later(0, () => hearing.forEach((fn) => fn({ source: vm.runInContext("window", context), data }))),
  });
  ["search-mode.js", "common.js", "messenger-content.js"].forEach((name) => vm.runInContext(read(name), context, { filename: name }));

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
  page.onList = () => !!side.querySelector('[aria-label="Chats"]') && field.isConnected && field.value === "";
  page.askFrame = () => context.requestAnimationFrame(() => undefined);
  page.sync = () => context.Bento.syncNow({ reconcile: false });
  return page;
}

const CORPUS = [
  { cid: "100", name: "Alice", text: "the old plan we discussed", when: "38w" },
  { cid: "200", name: "Bob Jones", text: "nothing relevant in here", when: "1w" },
  { cid: "300", name: "Carol", text: "You: still the old plan after all", when: "2y" },
  { cid: "400", name: "Dana", text: "old plan one", when: "1y" },
  { cid: "400", name: "Dana", text: "old plan two", when: "1y" },
];

test("an empty phrase answers synchronously and never touches Messenger's search (a2865 S19)", async () => {
  const page = openSearchPage({ corpus: CORPUS });
  const { reply, answered } = await page.search('  ""  ');
  assert.deepEqual(reply, { rows: [], truncated: false });
  assert.equal(answered, 1);
  assert.deepEqual(page.typed, []);
});

test("the search runs from the link in the late suggestion, and a single match brings the old message back (a2979)", async () => {
  const page = openSearchPage({ corpus: CORPUS });
  const { reply } = await page.search("old plan");
  assert.equal(page.submits, 1); // a6c7d68 looked for the suggestion before it was drawn, and never searched
  assert.deepEqual(page.keys, []); // Enter does nothing there, and could one day open a person
  assert.equal(reply.error, "");
  assert.deepEqual(reply.rows.map((r) => [r.source_thread_id, r.body_text, r.from_address, r.to]), [
    ["100", "the old plan we discussed", "", "Alice"],
    ["300", "still the old plan after all", "self", "Carol"],
  ]);
  const age = (r) => Math.round((page.now / 1000 - r.ts) / 86400);
  assert.ok(age(reply.rows[0]) > 200 && age(reply.rows[1]) > 600, "each at its own old time");
});

test("a tab nobody looks at is searched too, and is in search mode no longer than that (a2979)", async () => {
  const page = openSearchPage({ corpus: CORPUS, unseen: true });
  const { reply } = await page.search("old plan");
  assert.deepEqual([reply.error, reply.rows.length], ["", 2]); // ad8e2bc clicked, and the results never opened
  assert.equal(page.frames, 0);
  assert.ok(page.onList());
  page.askFrame();
  assert.equal(page.frames, 1, "the page's frames are Chrome's again");
});

test("the log says how far a search got (a2979)", async () => {
  for (const [options, step] of [[{ fieldMissing: true }, 0], [{ noSearchEntry: true }, 1], [{ neverRuns: true }, 2],
    [{ corpus: [], silent: true }, 3], [{}, 4]]) {
    const page = openSearchPage({ corpus: CORPUS, unseen: true, ...options });
    await page.search("old plan", 60000);
    const said = page.diags.find((d) => d.type === "messenger-search");
    assert.deepEqual([said.step, said.hidden], [step, 1], JSON.stringify(options));
  }
});

test("a match Messenger hides is named as not checked, never stored as words (a2979)", async () => {
  const page = openSearchPage({ corpus: [{ cid: "600", name: "Eve", text: "Message hidden", when: "28w" }] });
  const { reply } = await page.search("message hidden");
  assert.deepEqual([reply.rows.length, reply.unchecked.map((c) => c.name)], [0, ["Eve"]]);
});

test("a hit is a message of its own, never the chat's list row (a2979)", async () => {
  const page = openSearchPage({ corpus: CORPUS });
  const { reply } = await page.search("old plan");
  assert.ok(reply.rows.every((r) => /^S/.test(r.source_message_id)));
  assert.ok(reply.rows.every((r) => !("unread" in r))); // the results say nothing about what is read
});

test("a chat with several matches is named as not checked, and its count is never text (a2967, a2979)", async () => {
  const page = openSearchPage({ corpus: CORPUS });
  const { reply } = await page.search("old plan");
  assert.deepEqual(reply.unchecked, [{ name: "Dana", url: "https://www.messenger.com/t/400/", unread: false }]);
  assert.doesNotMatch(JSON.stringify(reply), /matched message/);
});

test("the chat list is back after every search, by Back from the results (a2979)", async () => {
  for (const options of [{}, { neverRuns: true }, { noSearchEntry: true }, { silent: true }]) {
    const page = openSearchPage({ corpus: options.silent ? [] : CORPUS, ...options });
    await page.search("old plan", 60000);
    assert.ok(page.onList(), JSON.stringify(options));
  }
});

test("search results on the page are never read as the chat list (a2979)", async () => {
  const chats = [{ cid: "100", name: "Alice", text: "see you at 8", when: "5m" }];
  const page = openSearchPage({ corpus: CORPUS, chats });
  await page.run(5000);
  const listed = () => page.posts.flatMap((m) => m.messages || []).map((r) => r.body_text);
  assert.ok(listed().includes("see you at 8")); // the list itself is read
  page.posts.length = 0;
  page.showResults("old plan"); // Scott's own search, or one left open
  page.sync();
  await page.run(5000);
  assert.deepEqual(listed(), []); // a6c7d68 filed each old match as the chat's latest line
  assert.ok(!page.posts.some((m) => (m.ids || m.message_ids || []).length), "and put those chats in the inbox");
});

test("results someone is looking at are left alone, and left-over ones are not (a2979)", async () => {
  const watched = openSearchPage({ corpus: CORPUS, focused: true });
  watched.showResults("relevant");
  assert.equal((await watched.search("old plan")).reply.error, "busy");
  assert.equal(watched.backs, undefined);
  const left = openSearchPage({ corpus: CORPUS });
  left.showResults("relevant");
  assert.equal((await left.search("old plan")).reply.rows.length, 2);
});

test("a search that never ran, or an empty page that doesn't say so, is a FAILURE, never a clean zero (a2965)", async () => {
  for (const options of [{ neverRuns: true }, { noSearchEntry: true }, { corpus: [], silent: true }]) {
    const { reply, answered } = await openSearchPage({ corpus: CORPUS, ...options }).search("old plan", 60000);
    assert.equal(answered, 1);
    assert.equal(reply.rows.length, 0);
    assert.ok(reply.error && reply.error.indexOf("old plan") < 0, JSON.stringify(options)); // never the phrase
  }
});

test("a search that runs but genuinely matches nothing is a clean zero, not a failure (a2965)", async () => {
  const page = openSearchPage({ corpus: CORPUS });
  const { reply } = await page.search("a phrase nobody ever wrote");
  assert.equal(page.submits, 1);
  assert.deepEqual([reply.rows.length, reply.unchecked.length, reply.error], [0, 0, ""]);
});

test("embedded quotes are stripped before the phrase reaches Messenger's search (a2865 S19)", async () => {
  const page = openSearchPage({ corpus: [{ cid: "500", name: "Dave", text: "please say hi now ok", when: "1y" }] });
  const { reply } = await page.search('say "hi" now');
  assert.deepEqual(page.typed.filter(Boolean), ["say hi now"]);
  assert.deepEqual(reply.rows.map((r) => r.source_thread_id), ["500"]);
});

test("a search that fills to the cap flags its result as truncated (a2865 S19)", async () => {
  const many = Array.from({ length: 51 }, (_, i) => ({ cid: String(1000 + i), name: "Chat " + i, text: "a common thing", when: "1y" }));
  const { reply } = await openSearchPage({ corpus: many }).search("common");
  assert.equal(reply.rows.length, 50);
  assert.equal(reply.truncated, true);
});

test("the search is READ-ONLY: it touches no send, react or conversation affordance (a2865 S19)", async () => {
  const page = openSearchPage({ corpus: CORPUS });
  await page.search("old plan");
  assert.deepEqual(page.clickedResults, []); // no conversation was opened (that would mark it read)
  assert.ok(page.touched.indexOf("composer") < 0 && page.touched.indexOf("send") < 0); // nothing was typed or sent
});

test("a search with no box answers empty WITH an error, never the phrase, not a hang (a2865 S19)", async () => {
  const { reply, answered } = await openSearchPage({ corpus: CORPUS, fieldMissing: true }).search("old plan");
  assert.equal(answered, 1);
  assert.deepEqual([reply.rows.length, reply.truncated], [0, false]);
  assert.ok(reply.error && reply.error.indexOf("old plan") < 0);
});
