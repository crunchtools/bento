"use strict";

// The real Messenger content script on a simulated page, for the platform phrase-search handler (a2865 S19, a2965).
// BENTO_SEARCH drives Messenger's OWN search, READ-ONLY, and hands the matching conversations back as ingest rows.
//
// This harness models Messenger's LIVE search, which the first cut guessed wrong (a2965): typing into the field only
// draws a typeahead (people and recent chats); the older-history matches B9 needs appear only once the phrase is
// SUBMITTED -- Enter (which the page acts on at keyUP, the LinkedIn twin a2968) or the typeahead's "Search messages
// for '<phrase>'" entry -- on a results page that does NOT carry an "aria-label=Search results" container. Each hit is
// one conversation row reading "N matched messages" (a COUNT, not the matched text); a phrase with no match draws a
// "No results" notice. The DOM engine mirrors tests/js/messenger-page.test.js.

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

// ``corpus`` is Messenger's own message history as search can reach it: [{cid, name, text, when, e2ee}]. A submitted
// phrase search draws ONE results row per conversation holding a message whose text contains the phrase (case-
// insensitively), its preview the COUNT "N matched messages" -- never the matched text (that is a2967's whole point).
// Typing alone draws only a typeahead with a "Search messages for '<phrase>'" entry; the message hits appear only
// after Enter (keyup) or a click on that entry. ``fieldMissing`` leaves the field out (the failure path). ``neverRuns``
// makes a submit draw nothing at all -- no rows, no "No results" notice -- the live bug a2965 fixes: a search that never
// actually ran. ``noSearchEntry`` drops the typeahead entry, so only Enter can submit. ``decoys`` adds a composer and a
// Send button a read-only search must never touch.
function openSearchPage({ corpus = [], fieldMissing = false, neverRuns = false, noSearchEntry = false, decoys = true } = {}) {
  const page = { now: 1e12, timers: [], listeners: [], diags: [], typed: [], clickedResults: [], touched: [], submits: 0 };
  const later = (ms, fn) => page.timers.push({ at: page.now + (ms || 0), fn });
  const body = new Node("body");
  page.body = body;
  // An (empty) Chats list, as the live column holds before a search.
  body.add(new Node("div", { role: "grid", "aria-label": "Chats" }));

  // The typeahead the field draws while typing: recent-chat suggestions, NO message hits. It carries the
  // "Search messages for '<phrase>'" entry that opens the full message search.
  const typeahead = body.add(new Node("div", { role: "listbox", "aria-label": "Search suggestions" }));
  // The results page: drawn only on submit, in a plain grid with NO "Search results" aria-label (the live page draws
  // none -- reading hits from that guessed container was the a2965 bug).
  const results = body.add(new Node("div", { role: "grid" }));
  page.results = results;

  const clearResults = () => { results.kids = []; };
  const renderTypeahead = (value) => {
    typeahead.kids = [];
    if (!value) return;
    // A couple of people suggestions (conversation links), and the "Search messages for" entry. None is a message hit.
    typeahead.add(new Node("div", { role: "option" }, [new Node("a", { href: "/t/sugg1", "aria-label": "Suggested Person" }, ["Suggested Person"])]));
    if (!noSearchEntry) {
      typeahead.add(new Node("div", { role: "option" }, ["Search messages for \"" + value + "\""], () => submit(value)));
    }
  };
  const submit = (value) => {
    page.submits++;
    const needle = (value || "").toLowerCase();
    clearResults();
    if (neverRuns || !needle) return; // the live failure a2965 fixes: the search never actually drew anything
    const counts = new Map();
    corpus.forEach((m) => { if (m.text.toLowerCase().includes(needle)) counts.set(m.cid, counts.get(m.cid) || m); });
    if (!counts.size) { results.add(new Node("div", { role: "status" }, ["No results"])); return; }
    for (const [cid, m] of counts) {
      const n = corpus.filter((x) => x.cid === cid && x.text.toLowerCase().includes(needle)).length;
      const href = (m.e2ee ? "/e2ee/t/" : "/t/") + cid;
      const link = new Node("a", { href, "aria-label": m.name }, [m.name], () => page.clickedResults.push(cid));
      const count = new Node("span", { dir: "auto" }, [n + " matched message" + (n === 1 ? "" : "s")]);
      const when = new Node("abbr", {}, [m.when || "3:04 PM"]);
      const cell = new Node("div", { role: "gridcell" }, [link, count, when]);
      results.add(new Node("div", { role: "row" }, [cell]));
    }
  };

  if (!fieldMissing) {
    const field = new Node("input", { role: "combobox", type: "search", "aria-label": "Search Messenger" });
    field.value = "";
    field.focus = () => { page.touched.push("field-focus"); };
    field.blur = () => { page.blurred = true; };
    field.dispatchEvent = (e) => {
      field.heard = (field.heard || []).concat(e.type);
      if (e.type === "input") { page.typed.push(field.value); if (field.value === "") clearResults(); else renderTypeahead(field.value); return; }
      // Messenger submits on the key coming back UP, ignoring a lone keydown/keypress (a2968's twin).
      if (e.type === "keyup" && e.key === "Enter" && field.value) submit(field.value);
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
  page.resultCids = () => results.querySelectorAll('a[href^="/t/"], a[href*="/e2ee/t/"]')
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
  assert.equal(page.submits, 0);
});

test("a matching phrase is SUBMITTED and returns the matching conversations as ingest rows (a2865 S19, a2965)", async () => {
  const page = openSearchPage({ corpus: CORPUS });
  const { reply } = await page.search("old plan");
  assert.ok(page.submits >= 1, "the phrase was submitted, not just typed"); // fails on 7a643b8: only "input" was fired
  // Only the two conversations whose message matched come back, each the content script's own list-row shape.
  assert.deepEqual(reply.rows.map((r) => r.source_thread_id), ["100", "300"]);
  assert.ok(reply.rows.every((r) => r.source === "messenger"));
  assert.ok(reply.rows.every((r) => /^L/.test(r.source_message_id))); // the normal list-row id
  assert.equal(reply.error, "");
});

test("the search-hit COUNT 'N matched messages' is never stored as a message's text (a2967)", async () => {
  const page = openSearchPage({ corpus: CORPUS });
  const { reply } = await page.search("old plan");
  // The conversations surface so Scott can open and reply, but the "N matched messages" count -- the only text the
  // results row draws -- is never kept as the message body or snippet.
  assert.deepEqual(reply.rows.map((r) => r.source_thread_id), ["100", "300"]);
  assert.ok(reply.rows.every((r) => !/matched messages?/i.test(r.snippet || "")), "no count stored as snippet");
  assert.ok(reply.rows.every((r) => !/matched messages?/i.test(r.body_text || "")), "no count stored as body");
});

test("a search that never actually runs is reported as a FAILURE, never a clean zero (a2965)", async () => {
  const page = openSearchPage({ corpus: CORPUS, neverRuns: true });
  const { reply, answered } = await page.search("old plan");
  assert.equal(answered, 1); // it always answers
  assert.equal(reply.rows.length, 0);
  // The headline bug: reading nothing from a search that never drew its results must NOT look like "searched, 0 found".
  assert.ok(reply.error && reply.error.length > 0, "an unran search carries an error so the worker reports it unsearched");
  assert.ok(reply.error.indexOf("old plan") < 0); // never the phrase
});

test("a search that runs but genuinely matches nothing is a clean zero, not a failure (a2965)", async () => {
  const page = openSearchPage({ corpus: CORPUS });
  const { reply } = await page.search("a phrase nobody ever wrote");
  assert.ok(page.submits >= 1);
  assert.equal(reply.rows.length, 0);
  assert.equal(reply.error || "", ""); // the results page drew its "No results" notice: an honest 0
});

test("Enter alone submits even when the typeahead has no 'Search messages' entry (a2965)", async () => {
  const page = openSearchPage({ corpus: CORPUS, noSearchEntry: true });
  const { reply } = await page.search("old plan");
  assert.ok(page.submits >= 1, "the Enter keyup submitted on its own");
  assert.deepEqual(reply.rows.map((r) => r.source_thread_id), ["100", "300"]);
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
