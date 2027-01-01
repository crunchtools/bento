"use strict";

// The real linkedin-content.js against a stand-in for LinkedIn messaging's own search box: what the BENTO_SEARCH
// handler types into the page, what it hands back as ingest rows, and that it only reads -- it never sends, reacts
// or changes anything. The content script's browser wiring runs here (window + a tiny DOM), so the handler, the
// marker-based parsers it feeds off, and the row-builder it reuses are all the real code.
//
// The page's own search results are fed the way the live page delivers them: a voyager "messages" response, bridged
// to the content script over window.postMessage exactly as linkedin-graphql.js does (that observer is itself covered
// by linkedin-page.test.js / linkedin-graphql.test.js, so here the message is posted directly).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = (name) => fs.readFileSync(path.join(__dirname, "../../extension/chrome", name), "utf8");
const plain = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const ME = "ACoAAself";
const ANN = "ACoAAann";
const CID = "2-ann==";
const convUrn = (cid) => `urn:li:msg_conversation:(urn:li:fsd_profile:${ME},${cid})`;

// A participant as LinkedIn sends it: the urn on the participant, the name one level down, and self marked by distance.
function person(id, name, self) {
  return {
    hostIdentityUrn: "urn:li:fsd_profile:" + id,
    entityUrn: "urn:li:msg_messagingParticipant:urn:li:fsd_profile:" + id,
    participantType: { member: { distance: self ? "SELF" : "DISTANCE_1",
      firstName: { text: name.split(" ")[0] }, lastName: { text: name.split(" ").slice(1).join(" ") } }, agent: null, custom: null, organization: null },
  };
}
function msg(id, from, body, at) {
  return { entityUrn: `urn:li:msg_message:(urn:li:fsd_profile:${ME},2-${id})`, body: { text: body }, deliveredAt: at,
    sender: { hostIdentityUrn: "urn:li:fsd_profile:" + from }, conversation: { entityUrn: convUrn(CID) } };
}
function conversation(last) {
  return { entityUrn: convUrn(CID), unreadCount: 0, read: true, groupChat: false, categories: ["INBOX", "PRIMARY_INBOX"],
    conversationParticipants: [person(ME, "Owen Keller", true), person(ANN, "Ann Archer", false)], messages: { elements: [last] } };
}

// ``hits`` are the older message nodes the page's search turns up when a non-empty phrase is typed.
// ``deaf``: LinkedIn sends no query, whatever is pressed.
function linkedinPage({ hits = [], hasSearchBox = true, deaf = false } = {}) {
  const page = { searchValues: [], hits, chromeMsgs: [], selectors: [], posted: false, queries: 0, now: 1_700_000_000_000 };
  const start = 1_700_000_000_000;
  const at = (min) => start - min * 60000;

  // As on the live page (2027-01-01): only Enter coming back up searches, or with no words ends the search, and the page
  // then draws a new box and puts the phrase in its address or takes it out. The phrase it already shows isn't asked again.
  const searchBox = (value) => ({
    value, offsetParent: {}, closest: () => null, focus() {}, blur() {},
    dispatchEvent(e) {
      page.selectors.push("event:" + e.type);
      if (e.type === "input") page.searchValues.push(this.value);
      if (e.type !== "keyup" || e.key !== "Enter" || this !== page.searchEl) return true;
      const term = this.value ? "?searchTerm=" + encodeURIComponent(this.value) : "";
      if (deaf || term === context.location.search) return true;
      context.location.search = term;
      page.searchEl = searchBox(this.value);
      if (term) runSearch();
      return true;
    },
  });
  page.searchEl = searchBox("");
  // A decoy send/react control: were the handler ever to look for one, this records it -- it must stay untouched.
  const forbidden = () => { page.posted = true; };

  function qsa(selector) {
    page.selectors.push(selector);
    if (/Search messages|msg-search/.test(selector)) return hasSearchBox ? [page.searchEl] : [];
    // Any query for a mutation control would mean the read-only contract was broken; there are none to find.
    if (/send|react|thread-actions|contenteditable|event-listitem/i.test(selector)) forbidden();
    return [];
  }

  const document = {
    hidden: true,
    querySelectorAll: qsa,
    querySelector: (s) => qsa(s)[0] || null,
    addEventListener() {},
  };

  const messageListeners = [];
  const context = vm.createContext({
    console, Map, Set, WeakSet, Array, Object, JSON, Date: { now: () => page.now }, setTimeout, clearTimeout, requestAnimationFrame: () => 1,
    Event: class { constructor(type, init) { Object.assign(this, init, { type }); } },
    KeyboardEvent: class { constructor(type, init) { Object.assign(this, init, { type }); } },
    document,
    location: { href: "https://www.linkedin.com/messaging/thread/" + CID + "/", origin: "https://www.linkedin.com", pathname: "/messaging/thread/" + CID + "/", search: "" },
    addEventListener: (type, fn) => { if (type === "message") messageListeners.push(fn); },
    chrome: { runtime: { lastError: null,
      sendMessage: (m, cb) => { page.chromeMsgs.push(m); if (cb) cb({ ok: true }); },
      onMessage: { addListener: (fn) => page.listeners.push(fn) } } },
  });
  context.window = context;
  page.listeners = [];
  // The content script's `window` is the vm's own global, not this `context` reference, so events must be sourced from
  // the vm's window or the listener's `e.source !== window` guard rejects them (as it does a foreign page's message).
  let self;
  context.postMessage = (data) => messageListeners.slice().forEach((fn) => fn({ source: self, data: JSON.parse(JSON.stringify(data)) }));
  // The page's own search results, bridged to the content script just as the voyager observer would.
  const emit = (kind, json) => context.postMessage({ bento: "bento-li-gql", kind, body: JSON.stringify(json) });
  // Each conversation comes with the one message that matched; a search that found nothing is answered too.
  function runSearch() { page.queries++; emit("conversations", { data: { messengerConversationsBySearchCriteria: { elements: page.hits.map(conversation) } } }); }

  context.Bento = {
    MAX_ROWS: 200,
    start() {},
    syncNow() {},
    searchMode: () => undefined,
    bgTick: (ms) => { page.now += ms; return new Promise((res) => setImmediate(res)); }, // the clock is the test's
  };
  vm.runInContext(read("linkedin-content.js"), context, { filename: "linkedin-content.js" });
  self = vm.runInContext("window", context);

  // What this tab has already observed before the search: one conversation with Ann, two recent messages.
  emit("conversations", { data: { elements: [conversation(msg("a2", ME, "Hi Ann", at(299)))] } });
  emit("messages", { data: { elements: [msg("a1", ANN, "Hello there", at(300)), msg("a2", ME, "Hi Ann", at(299))] } });

  page.search = async (query) => {
    let answer;
    page.listeners.forEach((fn) => fn({ type: "BENTO_SEARCH", query }, {}, (r) => { answer = r; }));
    for (let i = 0; i < 500 && !answer; i++) await new Promise((res) => setImmediate(res));
    return plain(answer);
  };
  page.at = at;
  page.address = () => context.location.search;
  return page;
}

// Two older "old thing" messages, deeper in LinkedIn's history than the two the tab already holds.
const HITS = [
  { id: "o1", from: ANN, body: "Here is the old thing we discussed", min: 5000 },
  { id: "o2", from: ME, body: "the old thing again, as promised", min: 4000 },
];
const hitsFor = (page) => HITS.map((h) => msg(h.id, h.from, h.body, page ? page.at(h.min) : 0));

test("an empty LinkedIn platform search never touches the page and answers synchronously", async () => {
  const page = linkedinPage({ hits: [] });
  let answer;
  // The reply must be synchronous: no await, and the search box is never typed into.
  page.listeners.forEach((fn) => fn({ type: "BENTO_SEARCH", query: '  ""  ' }, {}, (r) => { answer = r; }));
  assert.deepEqual(plain(answer), { rows: [], truncated: false });
  assert.deepEqual(page.searchValues, []); // nothing was typed
});

test("a LinkedIn platform search strips embedded quotes before typing the phrase", async () => {
  const page = linkedinPage({ hits: [] });
  await page.search('say "hi" now');
  assert.deepEqual(page.searchValues[0], "say hi now"); // one clean phrase, no stray quotes
});

test("a LinkedIn platform search returns the phrase's hits as ingest rows", async () => {
  const page = linkedinPage({});
  page.hits = hitsFor(page);
  const r = await page.search("old thing");
  const rows = r.rows.slice().sort((a, b) => a.body_text.localeCompare(b.body_text));
  assert.equal(rows.length, 2);
  assert.equal(r.truncated, false);
  // Shaped exactly as the normal scrape's rows: an "M" message id grouped on the conversation, the real sender and
  // counterpart, the phrase in the body -- the current "Hi Ann"/"Hello there" messages don't match and stay out.
  assert.ok(rows.every((row) => row.source === "linkedin" && row.source_thread_id === CID && row.source_message_id[0] === "M"));
  const incoming = rows.find((row) => row.body_text.startsWith("Here"));
  assert.deepEqual([incoming.from_name, incoming.from_address, incoming.to], ["Ann Archer", "", "Ann Archer"]);
  const outgoing = rows.find((row) => row.body_text.startsWith("the old"));
  assert.deepEqual([outgoing.from_name, outgoing.from_address, outgoing.to], ["me", "self", "Ann Archer"]);
  assert.ok(rows.every((row) => row.snippet && typeof row.ts === "number"));
});

test("a LinkedIn platform search caps its result and flags it truncated", async () => {
  const page = linkedinPage({});
  page.hits = Array.from({ length: 150 }, (_, i) => msg("m" + i, ANN, "the old thing number " + i, page.at(6000 + i)));
  const r = await page.search("old thing");
  assert.equal(r.rows.length, 100); // LINKEDIN_SEARCH_MAX
  assert.equal(r.truncated, true);
});

test("a LinkedIn platform search reports truncated:false at exactly the cap, true only past it (a2871 gatehouse r5111895226)", async () => {
  const exact = linkedinPage({});
  exact.hits = Array.from({ length: 100 }, (_, i) => msg("m" + i, ANN, "the old thing number " + i, exact.at(6000 + i)));
  const re = await exact.search("old thing");
  assert.equal(re.rows.length, 100); // LINKEDIN_SEARCH_MAX
  assert.equal(re.truncated, false); // exactly the cap and no more -> nothing was cut

  const over = linkedinPage({});
  over.hits = Array.from({ length: 101 }, (_, i) => msg("m" + i, ANN, "the old thing number " + i, over.at(6000 + i)));
  const ro = await over.search("old thing");
  assert.equal(ro.rows.length, 100);
  assert.equal(ro.truncated, true); // one genuine match beyond the cap
});

test("a LinkedIn platform search restores the prior view: the search is cleared, the tab left as found", async () => {
  const page = linkedinPage({});
  page.hits = hitsFor(page);
  await page.search("old thing");
  assert.equal(page.searchEl.value, ""); // the box is empty again: the one drawn now, not the one typed into
  assert.equal(page.address(), ""); // and the page shows its conversations, not the results
  assert.equal(page.searchValues.at(-1), ""); // the last thing typed was the clear
  assert.ok(page.searchValues.includes("old thing")); // and the phrase went in before it
});

test("a LinkedIn platform search is read-only: no send, react or menu control is ever touched", async () => {
  const page = linkedinPage({});
  page.hits = hitsFor(page);
  await page.search("old thing");
  assert.equal(page.posted, false); // nothing mutating was even looked for
  // The only thing told to the worker is the content-free keys diagnostic; no typing, action, or inbox-truth change.
  assert.deepEqual([...new Set(page.chromeMsgs.map((m) => m.type))], ["BENTO_DIAG"]);
  assert.ok(page.chromeMsgs.every((m) => m.type !== "BENTO_LI_TYPING" && m.type !== "BENTO_INBOX_TRUTH"));
});

test("a LinkedIn platform search with no search box answers empty with an error, never the phrase", async () => {
  const page = linkedinPage({ hasSearchBox: false });
  const r = await page.search("secret phrase");
  assert.deepEqual([r.rows.length, r.truncated], [0, false]);
  assert.ok(r.error && r.error.indexOf("secret phrase") < 0);
});

test("a LinkedIn search really asks LinkedIn, and asks again for the same phrase (a2968)", async () => {
  const page = linkedinPage({});
  page.hits = hitsFor(page);
  assert.equal((await page.search("old thing")).rows.length, 2);
  assert.equal((await page.search("old thing")).rows.length, 2);
  assert.equal(page.queries, 2);
});

test("a LinkedIn search that LinkedIn answers with nothing is a clean no-match (a2968)", async () => {
  const page = linkedinPage({ hits: [] });
  assert.deepEqual(await page.search("old thing"), { rows: [], truncated: false, error: "", unchecked: [] });
});

test("a LinkedIn search that never ran is a failure, not zero results, whatever the tab holds (a2968)", async () => {
  for (const phrase of ["old thing", "hello there"]) { // the second is in a message this tab has already handed over
    const r = await linkedinPage({ deaf: true }).search(phrase);
    assert.deepEqual([r.rows, r.truncated], [[], false]);
    assert.match(r.error, /didn't answer/);
    assert.ok(!r.error.includes(phrase));
  }
});
