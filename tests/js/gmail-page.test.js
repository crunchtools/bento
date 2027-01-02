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
// ``drafts`` is Gmail's own [{id, hex, ts}], in the conversation T; ``deaf`` makes Gmail accept a change and
// do nothing, and ``status`` is how it answers one (0: it can't be reached). Gmail refuses every list request after
// ``readsUntil``, and answers its first ones with ``listStatuses`` (0: it can't be reached). ``refreshDrawnAt``: the page
// has sent Gmail nothing yet, and draws the Refresh that makes it do so once it has been looked for that many times.
// ``catalog`` is its answer to a request for the label list. ``told`` is what the worker heard.
function gmailPage({ mail, find, more = 0, drafts = [], deaf = false, status = 200, catalog = "[]", readsUntil = Infinity, reactable = [], postThrows = "", to = [["me@example.com", "Me"]], cc = [], fdStatus = 200, account = "", listStatuses = [], refreshDrawnAt = 0 }) {
  const page = { mail, listeners: [], lists: [], changes: [], posts: [], drafts, touched: 0, told: [], pressed: 0 };
  // Mail Scott wrote has an id of its own kind (``native``), which only a list tells.
  const nativeMessage = (m) => m.native || "msg-f:" + dec(m.hex);
  const nativeThread = (t) => (mail.find((m) => m.thread === t && m.nativeThread) || {}).nativeThread || "thread-f:" + dec(t);
  const messageRow = (m) => {
    const row = new Array(56).fill(null);
    Object.assign(row, { 0: nativeMessage(m), 1: [1, m.email || "a@example.com", ""], 6: m.ts || 1, 9: "", 10: m.labels.slice(), 55: m.hex });
    return row;
  };
  const listOf = (query) => {
    const threads = [...new Set(mail.filter((m) => find(query, m)).map((m) => m.thread))];
    return threads.map((t) => {
      const node = new Array(20).fill(null);
      return Object.assign(node, { 0: "s", 1: "", 2: 1, 3: nativeThread(t), 4: mail.filter((m) => m.thread === t).map(messageRow), 19: t });
    });
  };
  const draftNodes = () => drafts.map((d) => {
    const row = Object.assign(new Array(56).fill(null), { 0: d.id, 1: [1, "me@example.com", ""], 6: d.ts, 9: "", 10: ["^r"], 55: d.hex });
    return Object.assign(new Array(20).fill(null), { 0: "s", 1: "", 2: 1, 3: "thread-f:" + dec(T), 4: [row], 19: T });
  });
  // A draft request: slot 1 makes one, 13 edits it, 9 takes it out.
  const applyDraft = (slots) => {
    if (slots[9]) drafts.splice(0, drafts.length, ...drafts.filter((d) => !slots[9].includes(d.id)));
    const written = slots[1] || slots[13];
    if (!written) return;
    const [message, parent] = written;
    const at = drafts.findIndex((d) => d.id === message[0]);
    const draft = { id: message[0], hex: "1a2c5466" + String(page.posts.length).padStart(8, "0"), ts: message[6], message, parent };
    if (at >= 0) drafts[at] = draft; else drafts.push(draft);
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
    addEventListener(_type, fn) { this.loaded = fn; },
    send(body) {
      const payload = JSON.parse(body);
      if (/\/i\/bv/.test(this.url)) {
        const [, count, , query] = payload[0];
        page.lists.push({ query, count });
        if (page.lists.length > readsUntil) this.status = 500;
        if (page.lists.length <= listStatuses.length) this.status = listStatuses[page.lists.length - 1];
        this.responseText = JSON.stringify([0, null, null, more, query === "in:draft" ? draftNodes() : listOf(query)]);
      } else if (/\/i\/fd/.test(this.url)) {
        // One whole conversation: a row per message, then [id, body] for each (recorded live, a2942).
        const [[thread]] = payload[0];
        const held = mail.filter((m) => nativeThread(m.thread) === thread);
        const rowOf = (m) => Object.assign(new Array(57).fill(null), { 0: nativeMessage(m), 1: [1, m.email || "a@example.com", "Ann <A>"], 27: m.hex, 39: "<" + m.hex + "@mail>" });
        const people = (list) => (list.length ? list.map(([address, name]) => [1, address, name]) : null);
        this.status = fdStatus;
        this.responseText = JSON.stringify([0, [[thread, [[thread, "s"], held.map(rowOf)], held.map((m) => [nativeMessage(m), [people(to), people(cc), null, null, "Lunch?"]])]]]);
      } else {
        page.posts.push(payload);
        this.status = status;
        const slots = payload[1] && payload[1][0] && payload[1][0][0][1][1];
        if (deaf || status !== 200) { /* nothing happens */ } else if (slots && (slots[1] || slots[13] || slots[9])) applyDraft(slots);
        else applyChange(payload);
        this.responseText = catalog;
      }
      if (this.onload) setImmediate(() => (this.status ? this.onload() : this.onerror()));
    },
  });
  const heard = [];
  // Nothing Bento does here may look for a control on the page, least of all Send; ``touched`` counts it.
  const look = (none) => (selector) => { if (/Send|button|Message Body|editable/.test(selector)) page.touched += 1; return none; };
  const document = { hidden: true, addEventListener() {}, querySelector: look(null), querySelectorAll: look([]), title: "" };
  const context = vm.createContext({
    console, URL, document, XMLHttpRequest: XHR, clearTimeout, BigInt, crypto, MouseEvent: function (type) { this.type = type; },
    // gm()'s 30 s fallback timer is cleared on reply; unref it so a test that rejects gm (and never replies)
    // doesn't keep the runner alive for 30 s on a dangling handle.
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); if (ms >= 10000) t.unref(); return t; },
    location: { href: "https://mail.google.com/mail/u/0/", origin: "https://mail.google.com", pathname: "/mail/u/0/", hash: "#inbox" },
    addEventListener: (type, fn) => { if (type === "message") heard.push(fn); },
    removeEventListener: (_type, fn) => { const at = heard.indexOf(fn); if (at >= 0) heard.splice(at, 1); },
    chrome: { runtime: { lastError: null, sendMessage: (message, reply) => { page.told.push(plain(message)); if (message.type === "BENTO_GET_IK") reply({}); }, onMessage: { addListener: (fn) => page.listeners.push(fn) } } },
  });
  context.window = context;
  context.postMessage = (data) => {
    // Simulate a window.postMessage failure for one gm-req kind, so gm()'s executor throws and its promise
    // rejects -- the only way to exercise a rejected gm() request (gatehouse #135).
    if (postThrows && data && data.bento === "gm-req" && data.kind === postThrows) throw new Error("postMessage failed");
    setImmediate(() => heard.slice().forEach((fn) => fn({ source: vm.runInContext("window", context), data: plain(data) })));
  };
  // ``rows`` is the drawn list, [{hex, thread, subject, unread, chips}]; page.scrape() reads it as Bento does.
  const rowNode = (r) => ({
    subject: r.subject,
    classList: { contains: (name) => name === "zE" && !!r.unread },
    getAttribute: (name) => ({ "data-legacy-last-message-id": r.hex, "data-legacy-thread-id": r.thread })[name] || null,
    querySelector: () => null,
    querySelectorAll: (selector) => (/div\.at/.test(selector) ? (r.chips || []).map((title) => ({ getAttribute: () => title })) : []),
  });
  page.rows = [];
  let looks = 0;
  const refresh = { getClientRects: () => [1], dispatchEvent: (e) => { if (e.type === "click") { page.pressed += 1; gmailAsks(); } } };
  document.querySelectorAll = (selector) => {
    if (selector === '[act="20"]' && refreshDrawnAt) return ++looks >= refreshDrawnAt ? [refresh] : [];
    return selector === "tr.zA" ? page.rows.map(rowNode) : look([])(selector);
  };
  // A per-message Add-reaction affordance: only the message whose legacy hex is in ``reactable`` carries the
  // button, so the dry-run's target-scoped lookup can be told apart from a whole-document one (gatehouse #135).
  const reactableSet = new Set(reactable);
  document.querySelector = (selector) => {
    const m = /^\[data-legacy-message-id="([0-9a-f]+)"\]$/i.exec(selector);
    if (m) return { querySelector: (sel) => (/Add reaction/.test(sel) && reactableSet.has(m[1]) ? {} : null) };
    return look(null)(selector);
  };
  const accountButton = { getAttribute: (name) => (name === "aria-label" ? "Google Account: Me (" + account + ")" : null) };
  context.Bento = {
    bgTick: () => new Promise((resolve) => setTimeout(resolve, 1)),
    MAX_ROWS: 200, observedAt: (ms) => new Date(typeof ms === "number" ? ms : Date.now()).toISOString(),
    attr: (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "", text: (el) => (el && el.words) || "",
    q: (root, selector) => (selector === ".y6 span.bog" && root.subject ? { words: root.subject }
      : account && root === document && /Google Account/.test(selector) ? accountButton : null),
    start(_source, scrape, enrich) { page.scrape = () => plain(scrape().messages); page.enrich = async (rows) => { await enrich(rows); return rows; }; },
  };
  ["gmail-sync.js", "content.js"].forEach((name) => vm.runInContext(read(name), context, { filename: name }));
  // Gmail's own first request, whose session headers Bento's requests reuse.
  function gmailAsks() {
    const own = new XHR();
    own.open("POST", "https://mail.google.com/sync/u/0/i/s?c=1");
    own.setRequestHeader("X-Framework-Xsrf-Token", "t");
    own.send("[]");
  }
  if (!refreshDrawnAt) gmailAsks();
  page.posts.length = 0; // from here on, only what Bento sends
  // Gmail gets an answer to a request of its own.
  page.gmailHears = (text) => {
    const xhr = new XHR();
    xhr.open("POST", "https://mail.google.com/sync/u/0/i/s?c=2");
    xhr.send("[]");
    page.posts.pop(); // that one was Gmail's, not Bento's
    xhr.responseText = text;
    xhr.loaded();
  };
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

test("a drawn row is marked as inbox mail only when Gmail labels its conversation so, whatever the address says (a2904)", async () => {
  // Sent's rows still on the page under #inbox, as on the night two archived conversations came back.
  const kept = { thread: "1a2c700000000001", hex: "1a2c700000000011", labels: ["^i"], ts: 50 };
  const archived = { thread: "1a2c700000000002", hex: "1a2c700000000012", labels: ["^f"], ts: 60 };
  const page = gmailPage({ mail: [kept, archived], find: () => true });
  page.rows = [kept, archived].map((m) => ({ hex: m.hex, thread: m.thread, subject: "s" }));
  const marks = async () => (await page.enrich(page.scrape())).map((r) => r.gmail_inbox === true);
  assert.deepEqual(await marks(), [false, false]); // Gmail has said nothing yet
  await page.ask({ type: "BENTO_READ_SENT", cutoffMs: 0 });
  assert.deepEqual(await marks(), [true, false]);
});

test("new inbox mail Gmail's page hears of is passed on once, with nothing of it drawn (a2938)", async () => {
  const page = gmailPage({ mail: [], find: () => false });
  const filed = (minutes) => (BigInt(Date.now() - minutes * 60000) << 20n).toString(16);
  const answer = (hex, labels) => {
    const message = Object.assign(new Array(56).fill(null), { 0: "msg-f:" + dec(hex), 1: [1, "a@example.com", ""], 6: 1, 9: "", 10: labels });
    return [Object.assign(new Array(20).fill(null), { 0: "s", 1: "", 2: 1, 3: "thread-f:" + dec(hex), 4: [message] })];
  };
  const [fresh, sent, old] = [filed(0), filed(1), filed(60)];
  const text = JSON.stringify([answer(fresh, ["^i", "^u"]), answer(sent, ["^f"]), answer(old, ["^i"])]);
  page.gmailHears(text);
  page.gmailHears(text);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(page.told.filter((m) => m.type === "BENTO_NEW_MAIL"), [{ type: "BENTO_NEW_MAIL", ids: [fresh] }]);
  assert.equal(page.lists.length, 0, "the page itself asks Gmail nothing");
});

test("a snooze reminder is named, never handed over as mail", async () => {
  const page = gmailPage({ mail: conversation("^i"), find: () => true });
  const inbox = await page.ask({ type: "BENTO_READ_INBOX", cutoffMs: 0 });
  assert.deepEqual(inbox.rows.map((r) => r.source_message_id), [M1]);
  assert.deepEqual(inbox.reminders, [REMINDER]);
});

test("a Gmail platform search returns the phrase's hits as ingest rows (a2850 S19)", async () => {
  // BENTO_SEARCH runs Gmail's own list query for the EXACT phrase (quoted) and replies { rows }. Only the
  // thread Gmail matches comes back; the query is the quoted phrase, not an in:folder read.
  const hit = { thread: "1a2c700000000001", hex: "1a2c700000000011", labels: [], ts: 50 };
  const miss = { thread: "1a2c700000000002", hex: "1a2c700000000012", labels: [], ts: 60 };
  const page = gmailPage({ mail: [hit, miss], find: (q, m) => q.includes("old thing") && m.thread === hit.thread });
  const r = await page.ask({ type: "BENTO_SEARCH", query: "old thing" });
  assert.deepEqual(r.rows.map((row) => row.source_message_id), [hit.hex]);
  assert.equal(r.truncated, false); // one hit, well under the cap: the result set is complete
  // The exact phrase, quoted, reached Gmail, and the read is capped well below a full inbox so a common
  // phrase can't pull a large slice of the account (gatehouse #142).
  assert.ok(page.lists.some((l) => l.query === '"old thing"' && l.count === 50));
});

test("a Gmail platform search strips embedded quotes before quoting the phrase (a2850 S19)", async () => {
  // A phrase that itself contains quotes must not break out of the quoted query: the handler strips the
  // embedded quotes, then wraps the result once (gatehouse #142). So `say "hi" now` reaches Gmail as the
  // single quoted phrase "say hi now", never as a query with stray quotes in it.
  const hit = { thread: "1a2c700000000003", hex: "1a2c700000000013", labels: [], ts: 70 };
  const page = gmailPage({ mail: [hit], find: (q, m) => q === '"say hi now"' && m.thread === hit.thread });
  const r = await page.ask({ type: "BENTO_SEARCH", query: 'say "hi" now' });
  assert.deepEqual(r.rows.map((row) => row.source_message_id), [hit.hex]);
  assert.ok(page.lists.some((l) => l.query === '"say hi now"')); // one clean pair of quotes, none embedded
});

test("a Gmail platform search that fills to the cap flags its result as truncated (a2850 S19)", async () => {
  // When the read returns GMAIL_SEARCH_MAX rows the matches may be only a slice, so "truncated" rides back
  // and the worker can tell Scott the results are capped, not all of them (gatehouse #142). Fifty matching
  // single-message threads fill the cap exactly.
  const many = Array.from({ length: 50 }, (_, i) => {
    const n = (i + 1).toString(16).padStart(4, "0");
    return { thread: "1a2c7000000" + n + "1", hex: "1a2c7000000" + n + "2", labels: [], ts: 50 + i };
  });
  const page = gmailPage({ mail: many, find: () => true });
  const r = await page.ask({ type: "BENTO_SEARCH", query: "common" });
  assert.equal(r.rows.length, 50);
  assert.equal(r.truncated, true);
});

test("a Gmail platform search whose request rejects answers empty WITH an error, not a hang (a2850 S19)", async () => {
  // gm() rejects only if its executor throws (here postMessage fails for the list kind). The search handler's
  // rejection path must still answer -- empty, with a diagnostic and never the phrase -- rather than leave the
  // worker waiting out its timeout (gatehouse #142, matching the react rejection path #135).
  const page = gmailPage({ mail: conversation("^i"), find: () => true, postThrows: "list" });
  const r = await page.ask({ type: "BENTO_SEARCH", query: "needle" });
  assert.deepEqual([r.rows.length, r.truncated], [0, false]);
  assert.ok(r.error && r.error.indexOf("needle") < 0);
  assert.equal(page.lists.length, 0); // nothing reached Gmail
});

test("a Gmail platform search with an empty phrase never touches Gmail (a2850 S19)", async () => {
  const page = gmailPage({ mail: conversation("^i"), find: () => true });
  const r = await page.ask({ type: "BENTO_SEARCH", query: '  ""  ' });
  assert.deepEqual([r.rows.length, page.lists.length], [0, 0]);
});

test("a Gmail platform search that Gmail fails answers empty WITH an error, not a silent no-match (a2850 S19)", async () => {
  // readsUntil 0 makes the list request answer 500, so the search fails: it must return [] and a non-empty
  // error so a failure is told apart from a genuine no-match (gatehouse #142). The phrase is never in it.
  const page = gmailPage({ mail: conversation("^i"), find: () => true, readsUntil: 0 });
  const r = await page.ask({ type: "BENTO_SEARCH", query: "needle" });
  assert.equal(r.rows.length, 0);
  assert.ok(r.error && r.error.indexOf("needle") < 0);
});

const needle = { thread: "1a2c700000000005", hex: "1a2c700000000015", labels: [], ts: 80 };
const searchDiags = (page) => page.told.filter((m) => m.type === "BENTO_DIAG" && "search_tries" in m.diag).map((m) => m.diag);

test("two Gmail searches in a row both find their mail when Gmail doesn't answer the second at first (a2986)", async () => {
  for (const hiccup of [0, 500, 403]) {
    const page = gmailPage({ mail: [needle], find: () => true, listStatuses: [200, hiccup] });
    for (const query of ["first phrase", "second phrase"]) {
      const r = await page.ask({ type: "BENTO_SEARCH", query });
      assert.deepEqual([r.rows.map((row) => row.source_message_id), r.error], [[needle.hex], ""], query + " after " + hiccup);
    }
    assert.deepEqual(page.lists.map((l) => l.query), ['"first phrase"', '"second phrase"', '"second phrase"']);
    // Logged as numbers, since the log keeps only the length of a text; the phrase is never in it.
    assert.deepEqual(searchDiags(page), [{ search_ok: 1, search_tries: 2, last_status: hiccup, no_session: 0, type: "gmail-action" }]);
  }
});

test("a Gmail search is tried three times at most, and only once when Gmail says it is asked too often (a2986)", async () => {
  for (const [status, tries] of [[500, 3], [429, 1]]) {
    const page = gmailPage({ mail: [needle], find: () => true, listStatuses: [status, status, status, status] });
    const r = await page.ask({ type: "BENTO_SEARCH", query: "needle" });
    assert.equal(r.rows.length, 0);
    assert.ok(r.error);
    assert.equal(page.lists.length, tries);
    assert.deepEqual(searchDiags(page), [{ search_ok: 0, search_tries: tries, last_status: status, no_session: 0, type: "gmail-action" }]);
  }
});

test("a Gmail search in a page still loading presses Refresh once it is drawn (a2986)", async () => {
  const page = gmailPage({ mail: [needle], find: () => true, refreshDrawnAt: 3 });
  const r = await page.ask({ type: "BENTO_SEARCH", query: "needle" });
  assert.deepEqual(r.rows.map((row) => row.source_message_id), [needle.hex]);
  assert.equal(page.pressed, 1);
  assert.deepEqual(searchDiags(page), []); // it worked the first time
});

test("a suspected reminder is confirmed only by Gmail's reminder label", async () => {
  const find = (query, m) => (query.startsWith("label:^t_r ") ? m.labels.includes("^t_r") : !m.labels.includes("^excl"));
  const page = gmailPage({ mail: conversation(""), find });
  const found = await page.ask({ type: "BENTO_READ_MESSAGES", ids: [M1], reminders: [REMINDER, M1] });
  // The walk carries its own start as observed_at (a2985); check it is a stamp, then drop it for the rest.
  assert.match(found.observed_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  delete found.observed_at;
  assert.deepEqual(found, { ok: true, folders: { [M1]: [] }, reminders: [REMINDER] });
});

// The copy of a reply Bento saved in Gmail and later threw away, and the reply that went out (seen live).
const GHOST = "1a2c5e7c2576c7cc";
const REPLY = "1a2c5e9550df7f8f";
const filedAt = (hex) => Number(BigInt("0x" + hex) >> 20n);
const byMinute = (query, m) => {
  const span = /after:(\d+) before:(\d+)/.exec(query);
  return !!span && filedAt(m.hex) >= span[1] * 1000 && filedAt(m.hex) < span[2] * 1000;
};
const filed = (hex, ...labels) => ({ thread: T, hex, labels, ts: filedAt(hex) });
const findGone = async (gmail, draft = false) => {
  const page = gmailPage({ find: byMinute, ...gmail });
  const r = await page.ask({ type: "BENTO_FIND_GONE", suspects: [{ id: GHOST, thread: T, draft }] });
  // The walk stamps its start as observed_at (a2985); these cases assert the gone/here outcome, so drop it.
  delete r.observed_at;
  return r;
};

test("a message is gone only when Gmail shows its conversation without it", async () => {
  const rest = [filed(T, "^i"), filed(REPLY, "^f")];
  assert.deepEqual(await findGone({ mail: rest }), { ok: true, gone: [GHOST], here: [] });
  for (const label of ["^f", "^k", "^s", "^r"]) { // sent, in Trash, in Spam, or still a draft
    assert.deepEqual(await findGone({ mail: rest.concat(filed(GHOST, label)) }), { ok: true, gone: [], here: [GHOST] });
  }
});

test("a message Gmail merely doesn't show is not called gone", async () => {
  const rest = [filed(T, "^i"), filed(REPLY, "^f")];
  const unsettled = { ok: true, gone: [], here: [] };
  assert.deepEqual(await findGone({ mail: rest, more: 1 }), unsettled); // the list was cut off
  assert.deepEqual(await findGone({ mail: [] }), unsettled); // nor is its conversation there to vouch for it
  // The search brought the conversation up, so something in it matched, but Gmail left that message out.
  assert.deepEqual(await findGone({ mail: rest, find: () => true }), unsettled);
  const broken = await findGone({ mail: rest, find: () => { throw new Error("no answer"); } });
  assert.deepEqual([broken.ok, broken.gone], [false, []]);
  // The search for its minute misses it, but its conversation still has it: it is there.
  const missed = (query, m) => m.hex === T && byMinute(query, m);
  assert.deepEqual(await findGone({ mail: rest.concat(filed(GHOST, "^f")), find: missed }),
    { ok: true, gone: [], here: [GHOST] });
  // A draft that was the whole conversation takes it along when it goes.
  assert.deepEqual(await findGone({ mail: [] }, true), { ok: true, gone: [GHOST], here: [] });
});

test("what Gmail's own answers hold is counted across them, each label once, and handed on", async () => {
  const page = gmailPage({ mail: [], find: () => false });
  const first = JSON.stringify([["^x_7", "Archives"], ["^x_9", "Customers/Acme"], ["^x_9"]]);
  const second = JSON.stringify([["^x_9", "Customers/Acme"], ["^x_11"]]); // the last names no label
  const broken = ")]}' ^x_7 ^x_12";
  [first, second, broken, ""].forEach(page.gmailHears);
  const { ids, observer } = await page.ask({ type: "BENTO_RESOLVE_LABELS", paths: ["Archives"], known: {} });
  assert.deepEqual(ids, { Archives: "^x_7", "Customers/Acme": "^x_9" });
  assert.deepEqual(observer, { responses: 3, bytes: (first + second + broken).length, xIds: 4, pairs: 2 });
  assert.deepEqual(page.posts, []); // it knew the label already, so Gmail was asked nothing
});

test("the label list is asked for once, when a label is wanted that the tab hasn't seen", async () => {
  const learn = (page, path) => page.ask({ type: "BENTO_RESOLVE_LABELS", paths: [path], known: {} });
  const page = gmailPage({ mail: [], find: () => false, catalog: JSON.stringify([["^x_7", "Archives"], ["^x_9", "Empty"]]) });
  assert.deepEqual((await learn(page, "Empty")).ids, { Archives: "^x_7", Empty: "^x_9" });
  assert.deepEqual((await learn(page, "Nowhere")).ids, { Archives: "^x_7", Empty: "^x_9" });
  assert.deepEqual([page.posts.length, page.lists.length], [1, 0]); // the whole list, so no search and no second request
  // Without a list it can read, the label is searched for, and the list is asked for again next time.
  for (const odd of [{ status: 500 }, { catalog: "<html>" }]) {
    const mail = [{ thread: T, hex: M1, labels: ["^i", "^x_9"] }];
    const refused = gmailPage({ mail, find: (query) => query === 'label:"Empty"', ...odd });
    assert.deepEqual((await learn(refused, "Empty")).ids, { Empty: "^x_9" });
    await learn(refused, "Nowhere");
    assert.equal(refused.posts.length, 2);
  }
});

test("a conversation outside the inbox is found by when it began, or by its stored mail, and changed there", async () => {
  const star = { action: "star", gmail_thread_ids: [T], gmail_messages: { [T]: [M1, REPLY] } };
  const only = (hex) => (query, m) => m.hex === hex && byMinute(query, m); // its other messages match no search
  for (const [found, searches] of [[T, 1], [M1, 1], [REPLY, 3]]) { // T and M1 were filed in the same minute
    const mail = [filed(T, "^k"), filed(M1, "^k"), filed(REPLY, "^k")]; // in Trash
    const page = gmailPage({ mail, find: only(found) });
    assert.equal((await page.act(star)).ok, true);
    assert.ok(mail.every((m) => m.labels.includes("^t")));
    assert.equal(page.lists.length, searches * 2); // once to change it, once to confirm
  }
  const mail = [filed(T, "^i")];
  const page = gmailPage({ mail, find: (query) => query === "in:inbox" });
  assert.equal((await page.act(star)).ok, true);
  assert.equal(page.lists.at(-1).query, "in:inbox");
});

test("a conversation Gmail doesn't show, or can't be asked about, is not changed", async () => {
  const star = { action: "star", gmail_thread_ids: [T], gmail_messages: { [T]: [M1] } };
  const nowhere = gmailPage({ mail: [filed(T, "^i")], find: () => false });
  const missing = await nowhere.act(star);
  assert.deepEqual([missing.ok, !!missing.retry, nowhere.changes], [false, false, []]);
  const silent = gmailPage({ mail: [filed(T, "^i")], find: () => { throw new Error("no answer"); } });
  const unread = await silent.act(star);
  assert.deepEqual([unread.ok, unread.retry, silent.changes], [false, true, []]); // tried again later
});

test("no answer from Gmail to a change holds it; a refusal still fails it (a2832)", async () => {
  const actions = [{ action: "archive" }, { action: "snooze", wake_ms: 4102444800000 }];
  for (const action of actions) {
    for (const [status, retry] of [[0, true], [400, undefined]]) {
      const page = gmailPage({ mail: conversation("^i"), find: () => true, status });
      const done = await page.act({ ...action, gmail_thread_ids: [T], gmail_messages: { [T]: [M1] } });
      assert.deepEqual([done.ok, done.retry], [false, retry], action.action + " " + status);
      assert.deepEqual(done.gmail_labels.before[M1], ["^i"]); // what Gmail showed first is kept either way
    }
  }
});

test("a label Gmail couldn't be asked about holds its change; one Gmail doesn't have fails it (a2832)", async () => {
  const label = { action: "relabel", gmail_thread_ids: [T], add_labels: ["Plans"], remove_labels: [] };
  const silent = gmailPage({ mail: conversation("^i"), find: () => { throw new Error("no answer"); } });
  const unknown = gmailPage({ mail: conversation("^i"), find: () => false });
  assert.deepEqual([(await silent.act(label)).retry, (await unknown.act(label)).retry], [true, undefined]);
});

test("each conversation of a batch is reported as it lands, with the action it was for (a2832)", async () => {
  const mail = [{ thread: T, hex: M1, labels: ["^i"] }, { thread: REPLY, hex: REPLY, labels: ["^i"] }];
  const page = gmailPage({ mail, find: () => true });
  const actions = [{ id: 1, action: "archive", gmail_thread_ids: [T], turn: 4 }, { id: 2, action: "star", gmail_thread_ids: [REPLY] },
    { id: 3, action: "read", gmail_thread_ids: [T] }];
  const { results } = await page.ask({ type: "BENTO_APPLY_ACTIONS", batch: "b1", actions });
  const told = page.told.filter((m) => m.type === "BENTO_ACTIONS_DONE");
  assert.deepEqual(told.map((m) => [m.batch, m.done.map((d) => d.action)]), [["b1", [actions[0], actions[2]]], ["b1", [actions[1]]]]);
  assert.deepEqual(told.flatMap((m) => m.done.map((d) => d.result)), results);
  assert.deepEqual(told[0].done[0].result.gmail_labels, { before: { [M1]: ["^i"] }, after: { [M1]: [] } });
  assert.ok(results.every((r) => r.ok));
});

test("one conversation that goes wrong unexpectedly is held, and the rest of the batch still lands (a2832)", async () => {
  const page = gmailPage({ mail: [{ thread: REPLY, hex: REPLY, labels: ["^i"] }], find: () => true });
  const broken = { id: 1, action: "archive", gmail_thread_ids: [T], gmail_messages: { [T]: 5 } };
  const { results } = await page.ask({ type: "BENTO_APPLY_ACTIONS", batch: "b1", actions: [broken, { id: 2, action: "star", gmail_thread_ids: [REPLY] }] });
  assert.deepEqual(results.map((r) => [r.id, r.ok, !!r.retry]), [[1, false, true], [2, true, false]]);
  assert.deepEqual(page.told.filter((m) => m.diag && m.diag.step === "group-failed").map((m) => [m.diag.action, m.diag.count]), [["archive", 1]]);
});

test("a message missing from a list that was cut off is left undecided, not put in no folder", async () => {
  const ask = (page) => page.ask({ type: "BENTO_READ_MESSAGES", ids: [M1], reminders: [] });
  const other = [{ thread: REPLY, hex: REPLY, labels: ["^i"] }];
  assert.deepEqual((await ask(gmailPage({ mail: other, find: () => true, more: 1 }))).folders, {});
  assert.deepEqual((await ask(gmailPage({ mail: other, find: () => true }))).folders, { [M1]: [] });
  const shown = other.concat({ thread: T, hex: M1, labels: ["^k"] });
  assert.deepEqual((await ask(gmailPage({ mail: shown, find: () => true, more: 1 }))).folders, { [M1]: ["Trash"] });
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

test("Move to Inbox on a conversation in Trash takes it out of Gmail's Trash as well", async () => {
  const mail = conversation("^k");
  const page = gmailPage({ mail, find: () => true });
  const back = { action: "unarchive", untrash: true, gmail_thread_ids: [T], gmail_messages: { [T]: [M1] } };
  assert.equal((await page.act(back)).ok, true);
  assert.ok(mail[0].labels.includes("^i"));
  assert.ok(mail.every((m) => !m.labels.includes("^k")));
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

const BENTOS = "msg-a:r42";
const HOUR_AGO = Date.now() - 3600000;
const order = (extra) => ({ id: 1, turn: 0, discard: false, account: "me@example.com", from_name: "Me", gmail_thread_id: T, gmail_id: BENTOS,
  saved_ms: 0, known_ms: [0], stamp_ms: 777, to: "Ann <ann@example.com>", cc: "bob@example.com, cy@example.com", subject: "Re: Hi", body: "One\n\n<b> & two", ...extra });
const withDrafts = (drafts, extra) => gmailPage({ mail: conversation("^i"), find: () => true, drafts, ...extra });
const sync = (page, extra) => page.ask({ type: "BENTO_SYNC_GMAIL_DRAFT", draft: order(extra) });
const held = (ts) => ({ id: BENTOS, hex: "1a2c546600000000", ts });

test("a draft copy is written as a reply to the last real message, and proved by reading it back", async () => {
  const page = withDrafts([]);
  assert.deepEqual(await sync(page), { outcome: "saved", error: "" });
  const [draft] = page.drafts;
  assert.deepEqual([draft.id, draft.ts, draft.parent], [BENTOS, 777, "msg-f:" + dec(M1)]); // never the reminder
  assert.deepEqual([draft.message[2], draft.message[3]], [[[1, "ann@example.com"]], [[1, "bob@example.com"], [1, "cy@example.com"]]]);
  assert.equal(draft.message[8][1][0][1], '<div dir="ltr"><div>One</div><div><br></div><div>&lt;b&gt; &amp; two</div></div>');
});

test("a draft copy is edited or discarded only while it is exactly as Bento left it", async () => {
  const his = { id: "msg-a:r9", hex: "1a2c546600000009", ts: 5 };
  let page = withDrafts([held(HOUR_AGO), his]);
  assert.equal((await sync(page, { saved_ms: HOUR_AGO, known_ms: [HOUR_AGO] })).outcome, "saved");
  assert.deepEqual(page.drafts.map((d) => [d.id, d.ts]), [[BENTOS, 777], ["msg-a:r9", 5]]);
  page = withDrafts([held(HOUR_AGO), his]);
  assert.equal((await sync(page, { discard: true, saved_ms: HOUR_AGO, known_ms: [HOUR_AGO] })).outcome, "discarded");
  assert.deepEqual(page.drafts, [his]); // the one Scott wrote in Gmail is untouched
  for (const discard of [false, true]) {
    page = withDrafts([held(HOUR_AGO + 1)]); // edited in Gmail since
    assert.equal((await sync(page, { discard, saved_ms: HOUR_AGO, known_ms: [HOUR_AGO] })).outcome, "left");
    assert.deepEqual([page.drafts.length, page.posts.length], [1, 0]); // Gmail wins, and nothing was sent to it
  }
});

test("a copy that is gone from Gmail is never written back, unless the list may be behind or cut off", async () => {
  const was = { saved_ms: HOUR_AGO, known_ms: [HOUR_AGO] };
  assert.equal((await sync(withDrafts([]), was)).outcome, "left");
  assert.equal((await sync(withDrafts([]), { ...was, discard: true })).outcome, "discarded");
  assert.equal((await sync(withDrafts([]), { saved_ms: Date.now(), known_ms: [Date.now()] })).outcome, "");
  assert.equal((await sync(withDrafts([], { more: 1 }), was)).outcome, "");
  assert.equal((await sync(withDrafts([], { more: 1 }))).outcome, ""); // nor made, when it might be there already
});

test("an answer Gmail shouldn't give stops the copy instead of being taken as done", async () => {
  for (const odd of [{ deaf: true }, { status: 500 }, { status: 204 }]) {
    assert.equal((await sync(withDrafts([], odd))).outcome, "failed");
    const was = { discard: true, saved_ms: HOUR_AGO, known_ms: [HOUR_AGO] };
    assert.equal((await sync(withDrafts([held(HOUR_AGO)], odd), was)).outcome, "failed");
  }
});

test("copying a draft presses nothing on the page and posts only draft requests", async () => {
  const page = withDrafts([]);
  await sync(page);
  await sync(page, { saved_ms: 777, known_ms: [777], stamp_ms: 888 });
  await sync(page, { saved_ms: 888, known_ms: [888], discard: true });
  assert.deepEqual([page.touched, page.drafts.length], [0, 0]);
  const slots = page.posts.map((p) => p[1][0][0][1][1].map((v, i) => (v ? i : -1)).filter((i) => i >= 0));
  assert.deepEqual(slots, [[1], [13], [9]]);
});

// --- gmail_labels: an action reports the labels each message had before and after the try ----------
// changeThread already reads the thread before the change and again to confirm it; those two reads are
// all the before/after maps come from, so the success path adds no requests. A failed send reads once
// more for after, except on a 429 (no extra request). Label ids only -- never a subject or address.
const ONE = (labels, ts = 100) => [{ thread: T, hex: M1, labels, ts }];
const starOf = (extra) => ({ action: "star", gmail_thread_ids: [T], gmail_messages: { [T]: [M1] }, ...extra });

test("a mirrored action reports the Gmail labels before and after the change", async () => {
  const page = gmailPage({ mail: ONE(["^i"]), find: () => true });
  const r = await page.act(starOf());
  assert.equal(r.ok, true);
  assert.deepEqual(r.gmail_labels, { before: { [M1]: ["^i"] }, after: { [M1]: ["^i", "^t"] } });
});

test("a send Gmail refuses still reports before and after, unchanged, with the same ids", async () => {
  const page = gmailPage({ mail: ONE(["^i"]), find: () => true, status: 500 });
  const r = await page.act(starOf());
  assert.equal(r.ok, false);
  // Nothing was applied, so after equals before -- but both are reported so the server keeps the truth.
  assert.deepEqual(r.gmail_labels, { before: { [M1]: ["^i"] }, after: { [M1]: ["^i"] } });
});

test("a 429 (throttled) reports before only and makes no extra list request", async () => {
  const page = gmailPage({ mail: ONE(["^i"]), find: () => true, status: 429 });
  const r = await page.act(starOf());
  assert.equal(r.ok, false);
  assert.deepEqual(r.gmail_labels, { before: { [M1]: ["^i"] } }); // no after: another request would deepen the throttle
  assert.equal(page.lists.length, 1); // the before-read alone; no after-read
});

test("a deaf Gmail (200 but applies nothing) reports before and after that are equal", async () => {
  const page = gmailPage({ mail: ONE(["^i"]), find: () => true, deaf: true });
  const r = await page.act(starOf());
  assert.equal(r.ok, false); // the confirm catches that nothing changed
  assert.deepEqual(r.gmail_labels.before, r.gmail_labels.after);
  assert.deepEqual(r.gmail_labels, { before: { [M1]: ["^i"] }, after: { [M1]: ["^i"] } });
});

test("a merged relabel + archive gives both actions the same before/after label maps", async () => {
  const page = gmailPage({ mail: ONE(["^i"]), find: () => true, catalog: JSON.stringify([["^x_7", "Orders"]]) });
  const relabel = { id: 2, action: "relabel", gmail_thread_ids: [T], gmail_messages: { [T]: [M1] }, add_labels: ["Orders"] };
  const archive = { id: 3, action: "archive", gmail_thread_ids: [T], gmail_messages: { [T]: [M1] } };
  const { results } = await page.ask({ type: "BENTO_APPLY_ACTIONS", actions: [relabel, archive] });
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => r.ok));
  const expected = { before: { [M1]: ["^i"] }, after: { [M1]: ["^x_7"] } }; // ^i removed, the Orders id added
  assert.deepEqual(results[0].gmail_labels, expected);
  assert.deepEqual(results[1].gmail_labels, expected);
});

test("a snooze reports the Gmail labels before and after it snoozes the thread", async () => {
  const page = gmailPage({ mail: ONE(["^i"]), find: () => true });
  const r = await page.act({ action: "snooze", gmail_thread_ids: [T], wake_ms: 4102444800000 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.gmail_labels, { before: { [M1]: ["^i"] }, after: { [M1]: ["^t_z"] } });
});

test("the reported gmail_labels carry only label ids, never message content", async () => {
  const page = gmailPage({ mail: ONE(["^i", "^x_3", "bob@example.com", "Re: secret"]), find: () => true });
  const r = await page.act(starOf());
  assert.deepEqual(Object.keys(r.gmail_labels).sort(), ["after", "before"]);
  const onlyIds = (map) => Object.values(map).forEach((ids) => ids.forEach((l) => assert.match(l, /^\^\S+$/)));
  onlyIds(r.gmail_labels.before);
  onlyIds(r.gmail_labels.after);
  assert.deepEqual(r.gmail_labels.before, { [M1]: ["^i", "^x_3"] }); // the address and the subject are gone
});

// Two conversations in one action.
const T2 = "1a2c43cf13968aaa";
const M2 = "1a2c43cf182b3bbb";
const twoThreads = (labels2) => gmailPage({
  mail: [...ONE(["^i"]), { thread: T2, hex: M2, labels: labels2, ts: 200 }],
  find: () => true,
});
const archiveBoth = { action: "archive", gmail_thread_ids: [T, T2], gmail_messages: { [T]: [M1], [T2]: [M2] } };

test("an action over two conversations reports the labels of both", async () => {
  const r = await twoThreads(["^i", "^x_3"]).act(archiveBoth);
  assert.equal(r.ok, true);
  assert.deepEqual(r.gmail_labels, { before: { [M1]: ["^i"], [M2]: ["^i", "^x_3"] }, after: { [M1]: [], [M2]: ["^x_3"] } });
});

test("an action that fails on its second conversation still reports the first one's labels", async () => {
  const page = twoThreads(["^i"]);
  const second = page.mail.find((m) => m.hex === M2);
  Object.defineProperty(second, "labels", { get: () => ["^i"], set() {} }); // Gmail won't let this one go
  const r = await page.act(archiveBoth);
  assert.equal(r.ok, false);
  assert.deepEqual(r.gmail_labels, { before: { [M1]: ["^i"], [M2]: ["^i"] }, after: { [M1]: [], [M2]: ["^i"] } });
});

test("a change that can't be confirmed is held, with only the labels from before it", async () => {
  const page = gmailPage({ mail: ONE(["^i"]), find: () => true, readsUntil: 1 });
  const r = await page.act(starOf());
  assert.equal(page.changes.length, 1); // it was sent; only the look afterwards failed
  assert.deepEqual([r.ok, r.retry], [false, true]);
  assert.match(r.error, /couldn't re-read to confirm/);
  assert.deepEqual(r.gmail_labels, { before: { [M1]: ["^i"] } });
});

test("a refused change keeps its own outcome when the look afterwards fails too", async () => {
  const refused = await gmailPage({ mail: ONE(["^i"]), find: () => true, status: 500 }).act(starOf());
  const page = gmailPage({ mail: ONE(["^i"]), find: () => true, status: 500, readsUntil: 1 });
  const r = await page.act(starOf());
  assert.ok(page.lists.length > 1); // it did look
  assert.deepEqual([r.ok, r.retry, r.error], [false, undefined, refused.error]);
  assert.deepEqual(r.gmail_labels, { before: { [M1]: ["^i"] } });
});

test("once Bento has changed mail, rows drawn before it are not read as Gmail's word", async () => {
  const gmail = gmailPage({ mail: conversation("^i"), find: () => true });
  gmail.rows = [{ hex: M1, thread: T, subject: "Old", unread: true, chips: ["Projects"] }];
  assert.deepEqual(gmail.scrape().map((m) => [m.source_message_id, m.source_labels]), [[M1, ["Projects"]]]);
  assert.equal((await gmail.act({ action: "archive", thread_id: "gmail:" + T, gmail_thread_ids: [T] })).ok, true);
  assert.deepEqual(gmail.scrape(), []);
  gmail.rows.unshift({ hex: "1a2c600000000001", thread: T, subject: "New", unread: true, chips: ["Projects"] });
  const [fresh, ...rest] = gmail.scrape();
  assert.equal(rest.length, 0);
  assert.equal(fresh.source_message_id, "1a2c600000000001");
  assert.equal(fresh.unread, true);
  assert.equal("source_labels" in fresh, false); // the server leaves labels alone without the field
});

// The tab's own account is read off the page's account button.
const signedIn = (options) => gmailPage({ mail: conversation("^i"), find: () => true, account: "me@example.com", ...options });
const REACT = { thread_id: T, source_message_id: M1, emoji: "🦄", gmail_id: "msg-a:r42" };
const react = (page, more) => page.ask({ type: "BENTO_GMAIL_REACT", react: { ...REACT, ...more } });

test("a Gmail reaction is the request Gmail's own page sends (recorded live, a2942)", async () => {
  const page = signedIn();
  const r = await react(page);
  assert.deepEqual([r.ok, r.retry, r.error], [true, false, ""]);
  assert.equal(page.posts.length, 1);
  const [[, [thread, slots]], answered] = page.posts[0][1][0];
  assert.equal(thread, "thread-f:" + dec(T));
  const [message, parent, one, none] = slots[1]; // the message itself, not in a list of its own
  assert.deepEqual([parent, one, none, message.length], ["msg-f:" + dec(M1), 1, null, 78]);
  assert.deepEqual([message[0], message[1][1], message[1][2]], ["msg-a:r42", "me@example.com", "Me"]);
  assert.deepEqual(message[2], [[1, "a@example.com", "Ann <A>"]]); // who it goes to
  assert.equal(message[7], "Re: Lunch?");
  assert.equal(message[15], "<" + M1 + "@mail>"); // the mail it answers, by its own Message-ID
  assert.deepEqual(message[10], ["^all", "^pfg", "^f_bt", "^f_btns", "^f_cl"]);
  assert.deepEqual([message[70], message[74]], [["🦄"], 4]);
  assert.match(message[8][1][0][1], /🦄.*Me reacted via Gmail/);
  assert.deepEqual(answered[1][1][6], [["^io_re"], ["^io_fwd"], ["msg-f:" + dec(M1)]]); // one added, the other taken off
});

test("a Gmail reaction HTML-escapes the emoji, so a crafted one can't inject markup (defence in depth, r5121100277)", async () => {
  // The server's is_single_emoji is the real gate; this is defence in depth -- the client escapes the emoji
  // into the reaction HTML exactly as it escapes the name, so even a crafted req.emoji can't inject markup.
  const page = signedIn();
  const r = await react(page, { emoji: "<b>&" });
  assert.equal(r.ok, true);
  const [[, [, slots]]] = page.posts[0][1][0];
  const [message] = slots[1];
  const html = message[8][1][0][1];
  assert.match(html, /&lt;b>&amp;/); // < and & escaped the same way the name is (">" needs no escaping)
  assert.doesNotMatch(html, /<b>/); // the emoji never becomes a live tag
  assert.deepEqual(message[70], ["<b>&"]); // the reaction payload is data, not HTML, so it is unescaped there
});

test("a Gmail reaction on his own mail goes to the one he wrote to, by the ids Gmail gave it (a2942)", async () => {
  const mine = [{ thread: T, hex: M1, labels: [], ts: 100, email: "Me@example.com", native: "msg-a:r7", nativeThread: "thread-a:r8" }];
  const page = signedIn({ mail: mine, to: [["bob@example.com", "Bob"]] });
  assert.equal((await react(page)).ok, true);
  const [thread, slots] = page.posts[0][1][0][0][1];
  assert.deepEqual([thread, slots[1][1], slots[1][0][2]], ["thread-a:r8", "msg-a:r7", [[1, "bob@example.com", "Bob"]]]);
});

test("a Gmail reaction that can't be addressed is refused with the reason, and nothing goes out (a2942)", async () => {
  const group = signedIn({ cc: [["bob@example.com", "Bob"]] });
  const alone = signedIn({ mail: [{ thread: T, hex: M1, labels: [], ts: 1, email: "me@example.com" }] });
  for (const page of [group, alone, signedIn({ account: "" })]) {
    const r = await react(page);
    assert.deepEqual([r.ok, r.retry, r.maybe_sent, page.posts.length], [false, false, false, 0]);
    assert.match(r.error, /one other person/);
  }
  const gone = signedIn();
  assert.match((await react(gone, { source_message_id: "1a2c000000000001" })).error, /doesn't show the message/);
  // The conversation couldn't be read: refused, or no answer, which can wait. Either way the reaction never left.
  const unread = async (options) => { const page = signedIn(options); const r = await react(page); return [r.ok, r.retry, r.maybe_sent, page.posts.length]; };
  assert.deepEqual(await unread({ fdStatus: 500 }), [false, false, false, 0]);
  assert.deepEqual(await unread({ fdStatus: 0 }), [false, true, false, 0]);
  assert.deepEqual(await unread({ readsUntil: 0 }), [false, true, false, 0]);
});

test("a Gmail reaction tried again names the same message, so it can't be a second reaction (a2902)", async () => {
  const page = signedIn();
  await react(page);
  await react(page);
  assert.deepEqual(page.posts.map((p) => p[1][0][0][1][1][1][0][0]), ["msg-a:r42", "msg-a:r42"]);
});

test("a Gmail react dry-run reports availability without sending, and a remove is refused (a2850 S21)", async () => {
  const page = gmailPage({ mail: conversation("^i"), find: () => true });
  // No Add-reaction button on the target message -> unavailable; a dry-run never POSTs.
  const dry = await page.ask({ type: "BENTO_GMAIL_REACT", react: { thread_id: T, source_message_id: M1, emoji: "🦄", dry_run: true } });
  assert.deepEqual([dry.ok, page.posts.length], [false, 0]);
  // Gmail is add-only: a remove is refused outright and never POSTs.
  const removed = await page.ask({ type: "BENTO_GMAIL_REACT", react: { thread_id: T, source_message_id: M1, emoji: "🦄", remove: true } });
  assert.deepEqual([removed.ok, removed.error, page.posts.length], [false, "Gmail can't remove a sent reaction", 0]);
});

test("a Gmail react dry-run reads the TARGET message's affordance, not the whole conversation (a2850 S21)", async () => {
  // Group mail greys the reaction control per message, so availability must be read from the target's own
  // button -- a sibling message carrying one must not report the target as reactable (gatehouse #135).
  const onTarget = gmailPage({ mail: conversation("^i"), find: () => true, reactable: [M1] });
  const yes = await onTarget.ask({ type: "BENTO_GMAIL_REACT", react: { thread_id: T, source_message_id: M1, emoji: "🦄", dry_run: true } });
  assert.deepEqual([yes.ok, onTarget.posts.length], [true, 0]);
  // Only a SIBLING (M2) carries the button; the target (M1) does not -> the target is unavailable.
  const onSibling = gmailPage({ mail: conversation("^i"), find: () => true, reactable: [M2] });
  const no = await onSibling.ask({ type: "BENTO_GMAIL_REACT", react: { thread_id: T, source_message_id: M1, emoji: "🦄", dry_run: true } });
  assert.deepEqual([no.ok, onSibling.posts.length], [false, 0]);
});

test("a Gmail reaction whose request got no answer may have landed; one Gmail refused did not (a2926)", async () => {
  const outcome = async (status) => {
    const page = signedIn({ status });
    const r = await react(page);
    assert.equal(page.posts.length, 1); // it went out either way
    return [r.ok, r.retry, r.maybe_sent];
  };
  assert.deepEqual(await outcome(0), [false, true, true]);
  assert.deepEqual(await outcome(400), [false, false, false]);
});

test("a rejected Gmail react request answers retryable, not silently dropped (a2850 S21)", async () => {
  // gm() rejects only if its executor throws (here postMessage fails). The react handler's rejection path must
  // still answer -- retryably, like a status-0 reply -- rather than leave the sendResponse hanging (#135).
  const page = gmailPage({ mail: conversation("^i"), find: () => true, postThrows: "react" });
  const r = await page.ask({ type: "BENTO_GMAIL_REACT", react: { thread_id: T, source_message_id: M1, emoji: "🦄" } });
  assert.deepEqual([r.ok, r.retry, !!r.maybe_sent], [false, true, false]);
  assert.equal(page.posts.length, 0); // nothing reached the network
});

test("a Gmail reaction Gmail refuses comes back with Gmail's own reason, never blank (a2942)", async () => {
  const reason = async (status, catalog) => (await react(signedIn({ status, catalog }))).error;
  const refused = '["er",null,null,null,null,400,null,null,null,3]'; // what Gmail said to the old request
  assert.equal(await reason(400, refused), "Gmail answered 400: " + refused);
  const html = "<html><head><title>Error</title></head><body><h1>Bad Request</h1>\n<p>Invalid  argument</p></body></html>";
  assert.equal(await reason(403, html), "Gmail answered 403: Bad Request Invalid argument");
  assert.equal(await reason(500, ""), "Gmail answered 500 and gave no reason");
  assert.ok((await reason(400, "x".repeat(5000))).length < 400); // kept short
});
