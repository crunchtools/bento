"use strict";

// The real Messages content script on a simulated page: conversations switch the way the live client does
// (address first, then the pane, the selected row last), with a clock the test controls (a2819).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = (name) => fs.readFileSync(path.join(__dirname, "../../extension/chrome", name), "utf8");

// An element whose descendants are listed by the exact selector the script uses.
function node(attrs, kids, words) {
  const found = (sel) => (kids && kids[sel]) || [];
  return { textContent: words || "", src: attrs.src || "", className: "", getAttribute: (n) => attrs[n] ?? null,
    querySelector: (sel) => found(sel)[0] || null, querySelectorAll: found };
}

async function openPage(convs, { focused = false, account = "On", stores = () => true, background = false, composer = true } = {}) {
  const page = { at: convs[0].cid, drawn: convs[0].cid, selected: convs[0].cid, clicked: [], batches: [], diags: [], marks: {}, now: 1e12, timers: [] };
  const later = (ms, fn) => page.timers.push({ at: page.now + ms, fn });
  const changed = () => page.observers.forEach((fn) => fn());
  page.observers = [];
  page.listeners = [];
  page.walk = () => page.listeners.forEach((fn) => fn({ type: "BENTO_SCRAPE_NOW" }, null, () => undefined));
  page.open = (cid, redrawMs = 180) => {
    page.at = cid;
    changed();
    later(redrawMs, () => { page.drawn = cid; changed(); });
    if (!background) later(redrawMs + 40, () => { page.selected = cid; });
  };
  const rows = () => convs.map((c) => {
    const item = node({}, { "[data-e2e-conversation-name]": [node({}, null, c.name)], "mws-conversation-snippet": [node({}, null, c.last)] });
    const link = node({ "data-e2e-conversation": c.attrId || c.cid, href: "/web/conversations/" + c.cid, "data-e2e-is-unread": String(!!c.unread) });
    item.querySelector = ((q) => (sel) => (sel === "a[href]" ? link : q(sel)))(item.querySelector);
    link.closest = () => item;
    link.click = () => { page.clicked.push(c.cid); page.open(c.cid); };
    return { c, item, link };
  });
  const sent = []; // {cid, id, words} for each text the page sent
  const bubbles = () => convs.find((c) => c.cid === page.drawn).ids.map((id) => {
    if (id.startsWith("photo")) return Object.assign(node({ "msg-id": id, "is-outgoing": "false" }, { "*": [{ tagName: "MWS-IMAGE-MESSAGE-PART" }] }));
    const badge = node({}, { "[data-e2e-reaction-emoji]": [node({}, null, "👍")] }, "👍 2");
    const words = node({ "aria-label": "Someone said: hi " + id + ". Received on December 29, 2026 at 2:34 PM." }, null, "hi " + id);
    return node({ "msg-id": id, "is-outgoing": "false" },
      { "mws-text-message-part": [words], "[data-e2e-reaction]": id.endsWith("+") ? [badge] : [], img: [node({ src: "https://example.com/face.png" })] });
  });
  const outgoing = () => sent.filter((m) => m.cid === page.drawn).map((m) =>
    node({ "msg-id": m.id, "is-outgoing": "true" }, { "mws-text-message-part": [node({}, null, m.words)] }));
  page.sent = sent;
  page.box = Object.assign(node({ get "aria-label"() { return "Type an RCS message to " + convs.find((c) => c.cid === page.drawn).name; } }, {}), { focus: () => undefined });
  const button = { offsetParent: {}, get disabled() { return !page.box.textContent; },
    click: () => {
      if (page.deaf) return;
      if (page.breaks) throw new Error("the page broke");
      sent.push({ cid: page.at, id: "out" + sent.length, words: page.box.textContent });
      page.box.textContent = "";
    } };
  const document = Object.assign(node({}, {}), {
    execCommand: (what, _ui, words) => {
      if (what === "insertText") page.box.textContent = page.typed ? page.typed(words) : words;
      if (what === "delete") page.box.textContent = "";
    },
    body: {}, documentElement: {}, addEventListener: () => undefined, hasFocus: () => focused,
    querySelectorAll: (sel) => {
      if (sel === "mws-bottom-anchored.container") return [scroller];
      if (sel === "mws-conversation-list-item") return rows().map((r) => r.item);
      if (sel === "a[data-e2e-conversation]") return rows().map((r) => r.link);
      if (sel.startsWith("a[data-e2e-conversation].selected")) return rows().filter((r) => r.c.cid === page.selected).map((r) => r.link);
      if (sel === "[data-e2e-message-input-box]") return composer ? [page.box] : [];
      if (sel === "button[data-e2e-send-text-button]") return [button, { offsetParent: null, disabled: false, click: () => assert.fail("the hidden Send button") }];
      if (sel.endsWith("[is-outgoing='true']")) return outgoing();
      return sel.startsWith("mws-message-wrapper") ? bubbles().concat(outgoing()) : [];
    },
    querySelector: (sel) => document.querySelectorAll(sel)[0] || null,
    getElementsByTagName: () => new Proxy([], { get: (_none, key) => { const now = bubbles(); return typeof now[key] === "function" ? now[key].bind(now) : now[key]; } }),
  });
  // Scrolling to the top draws the page of history above, a moment later.
  const scroller = { scrollHeight: 999, dispatchEvent: () => undefined, set scrollTop(top) {
    const conv = convs.find((c) => c.cid === page.drawn);
    if (top === 0 && conv.above && conv.above.length) later(900, () => { conv.ids = conv.above.pop().concat(conv.ids); changed(); });
    page.top = top;
  } };
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [page.now])); }
    static now() { return page.now; }
  }
  const context = vm.createContext({
    console, URL, document, Date: FakeDate, Event: class {},
    location: { hostname: "messages.google.com", host: "messages.google.com", get pathname() { return "/web/conversations/" + page.at; } },
    // A hidden tab: Chrome wakes its own timers once a minute.
    setTimeout: (fn, ms) => later(background ? Math.max(ms, 60000) : ms, fn), clearTimeout: () => undefined,
    fetch: () => new Promise(() => undefined),
    MutationObserver: function (fn) { this.observe = () => page.observers.push(fn); this.disconnect = () => undefined; },
    chrome: {
      runtime: { id: "bento", getManifest: () => ({ version: "1" }), onMessage: { addListener: (fn) => page.listeners.push(fn) },
        sendMessage: (m, reply) => {
          if (m.type === "BENTO_ACCOUNT_STATE") return account === "hung" ? new Promise(() => undefined) : Promise.resolve(account);
          if (m.type === "BENTO_BG_TICK") { later(m.ms, () => reply({ ok: true })); return; }
          if (m.diag) page.diags.push(m.diag);
          if (m.type !== "BENTO_BATCH") return;
          const ok = stores();
          if (ok === null) { reply(); return; } // the worker died before answering
          if (ok) page.batches.push(...m.messages);
          reply(ok ? { ok, stored: m.messages.length } : { ok });
        } },
      storage: { local: { get: async () => ({ bentoMessagesWalked: { ...page.marks } }), set: async (o) => { page.marks = o.bentoMessagesWalked; } } },
    },
  });
  context.window = context;
  ["common.js", "messages-content.js"].forEach((name) => vm.runInContext(read(name), context, { filename: name }));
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
  page.sync = () => context.Bento.syncNow();
  page.send = async (draft) => {
    let reply;
    page.listeners.forEach((fn) => fn({ type: "BENTO_SEND_MESSAGES", draft }, null, (r) => { reply = r; }));
    await page.run(30000);
    return { ...reply };
  };
  // Every stored bubble as "conversation:text".
  page.filed = () => page.batches.filter((m) => m.source_message_id[0] === "M").map((m) => m.source_thread_id + ":" + m.body_text);
  await page.run(3000);
  return page;
}

const CONVS = () => [
  { cid: "a", name: "Alex", last: "hi a2", ids: ["a1", "a2"] },
  { cid: "b", name: "Sam", last: "hi b1", ids: ["b1"] },
  { cid: "c", name: "Kim", last: "hi c1", ids: ["c1"], unread: true },
];
const misfiled = (page) => page.filed().filter((row) => row[0] !== row[row.length - 2]);

test("switching conversations never files one person's texts under another, even when the redraw is slow", async () => {
  const page = await openPage(CONVS(), { focused: true });
  page.open("b", 4000);
  for (let i = 0; i < 60; i++) { page.sync(); await page.run(100); }
  assert.deepEqual(misfiled(page), []);
  assert.ok(page.filed().includes("b:hi b1"), "the settled conversation is still collected");
});

test("the walk collects read conversations, never opens the unread one, and goes back", async () => {
  const convs = CONVS();
  const page = await openPage(convs);
  page.walk();
  await page.run(20000);
  assert.deepEqual(page.clicked, ["b", "a"]);
  assert.ok(page.filed().includes("b:hi b1"));
  assert.deepEqual(misfiled(page), []);
  assert.deepEqual(Object.keys(page.marks).sort(), ["a", "b"]);
  assert.ok(!JSON.stringify(page.marks).includes("hi"), "the saved marks hold no text");
  page.walk();
  await page.run(20000);
  assert.deepEqual(page.clicked, ["b", "a"]); // nothing new, so nothing opened
  convs[2].unread = false; // Scott reads it
  page.walk();
  await page.run(20000);
  assert.deepEqual(page.clicked, ["b", "a", "c", "a"]);
});

test("the walk opens nothing while Scott is in the tab, the account is switched off, or Bento is down", async () => {
  for (const state of [{ focused: true }, { account: "Off" }, { account: "BentoDown" }]) {
    const page = await openPage(CONVS(), state);
    page.walk();
    await page.run(20000);
    assert.deepEqual(page.clicked, []);
    assert.equal(page.diags.some((d) => d["gateAccount" + state.account]), "account" in state);
  }
});

test("images that aren't the message's own photo are counted, never attempted", async () => {
  const page = await openPage(CONVS());
  assert.equal(page.diags.filter((d) => d.type === "messages-photos").length, 0);
});

test("texts Bento failed to store are sent again, and their conversation is not marked collected", async () => {
  for (const lost of [false, null]) {
    let up = lost;
    const page = await openPage(CONVS(), { stores: () => up });
    page.walk();
    await page.run(20000);
    assert.deepEqual([page.filed(), page.marks], [[], {}]);
    up = true;
    page.sync();
    await page.run(100);
    assert.deepEqual(page.filed(), ["a:hi a1", "a:hi a2"]);
    page.walk();
    await page.run(20000);
    assert.deepEqual(Object.keys(page.marks).sort(), ["a", "b"]);
  }
});

const walks = (page) => page.diags.filter((d) => d.type === "messages-walk");

test("in a background tab, where the selected row never catches up, the walk still collects and files correctly", async () => {
  const page = await openPage(CONVS(), { background: true });
  page.walk();
  await page.run(60000);
  assert.deepEqual(page.clicked, ["b", "a"]);
  assert.deepEqual(Object.keys(page.marks).sort(), ["a", "b"]);
  assert.ok(page.filed().includes("b:hi b1"));
  assert.deepEqual(misfiled(page), []);
  assert.deepEqual(walks(page).map((d) => [d.ran, d.done, d.opened]), [[1, undefined, undefined], [undefined, 1, 2]]);
});

test("a background tab whose compose box names nobody collects nothing rather than guess", async () => {
  const page = await openPage(CONVS(), { background: true, composer: false });
  page.walk();
  await page.run(60000);
  assert.deepEqual(Object.keys(page.marks), ["a"]); // the one its own row proves
  assert.deepEqual(page.filed().filter((row) => row.startsWith("b:")), []);
});

test("every walk tick says why it didn't run, including while one is still running", async () => {
  const using = await openPage(CONVS(), { focused: true });
  using.walk();
  assert.equal(walks(using)[0].gateFocused, true);
  const page = await openPage(CONVS());
  page.walk();
  page.walk();
  assert.equal(walks(page)[1].gateRunning, true);
});

test("a pass that hangs is retired, and never joined by a second one on the same tick", async () => {
  const page = await openPage(CONVS(), { account: "hung" });
  const gates = () => page.diags.filter((d) => d.type === "messages-walk").map((d) => Object.keys(d).find((k) => k.startsWith("gate")) || "ran");
  for (let i = 0; i < 4; i++) { page.walk(); await page.run(5 * 60 * 1000 + 1000); }
  assert.deepEqual(gates(), ["ran", "gateRunning", "gateStuck", "ran"]);
  assert.deepEqual(page.clicked, []);
});

test("send: opens the right conversation, sends once, and reports it only when the text is there", async () => {
  const page = await openPage(CONVS());
  assert.deepEqual(await page.send({ thread_id: "messages:b", body: "on my way" }), { ok: true, retry: false, error: "" });
  assert.deepEqual(page.sent.map((m) => [m.cid, m.words]), [["b", "on my way"]]);
});

test("send: anything short of the right person and the exact words sends nothing and clears the box", async () => {
  const cases = [
    (page) => { page.typed = () => "on my"; }, // the box took only part of it
    (page) => { page.open = () => undefined; }, // the conversation never opens
    (page) => { page.typed = (words) => { page.at = "a"; return words; }; }, // the page switches while typing
  ];
  for (const upset of cases) {
    const page = await openPage(CONVS());
    upset(page);
    const reply = await page.send({ thread_id: "messages:b", body: "on my way" });
    assert.equal(reply.ok || reply.retry, false);
    assert.match(reply.error, /not sent$/);
    assert.deepEqual([page.sent, page.box.textContent], [[], ""]);
  }
  const page = await openPage(CONVS());
  assert.match((await page.send({ thread_id: "messages:gone", body: "hi" })).error, /not sent$/);
});

test("send: with no sign the text went out it says so, and never asks to be retried", async () => {
  const page = await openPage(CONVS());
  page.deaf = true;
  const reply = await page.send({ thread_id: "messages:a", body: "hello" });
  assert.deepEqual([reply.ok, reply.retry], [false, false]);
  assert.match(reply.error, /couldn't confirm it was sent/);
  page.deaf = false;
  page.breaks = true; // pressed, then the page failed: it may have gone
  page.box.textContent = "";
  assert.match((await page.send({ thread_id: "messages:a", body: "hello" })).error, /couldn't confirm it was sent/);
});

test("send: waits, touching nothing, while Scott is using the tab or has a text half-written there", async () => {
  const using = await openPage(CONVS(), { focused: true });
  assert.equal((await using.send({ thread_id: "messages:b", body: "hi" })).retry, true);
  const page = await openPage(CONVS());
  page.box.textContent = "his own draft";
  assert.equal((await page.send({ thread_id: "messages:b", body: "hi" })).retry, true);
  assert.deepEqual([page.sent, page.clicked, page.box.textContent], [[], [], "his own draft"]);
});

test("older history is loaded page by page, all of it stored, and the page is left at the newest text", async () => {
  const many = (tag, n) => Array.from({ length: n }, (_, i) => tag + i);
  const newest = many("n", 50);
  const convs = [{ cid: "a", name: "Alex", last: "hi", ids: newest.slice(), above: [many("x", 50), many("y", 50), many("z", 50), many("w", 50)] }];
  const page = await openPage(convs);
  page.walk();
  await page.run(60000);
  const filed = new Set(page.filed());
  for (const id of [...many("x", 50), ...many("w", 50), ...newest]) assert.ok(filed.has("a:hi " + id), id);
  assert.equal(page.diags.find((d) => d.done).olderPages, 4);
  assert.equal(page.top, 999);
  assert.deepEqual(page.clicked, []);
});

test("with more bubbles drawn than one batch holds, the newest are the ones kept", async () => {
  const page = await openPage([{ cid: "a", name: "Alex", last: "hi", ids: Array.from({ length: 300 }, (_, i) => "m" + i) }]);
  page.sync();
  await page.run(1000);
  assert.ok(page.filed().includes("a:hi m299"));
  assert.ok(!page.filed().includes("a:hi m0"));
});

test("a photo with no words is stored as Photo at the time of the text above it, and reactions come along", async () => {
  const page = await openPage([{ cid: "a", name: "Alex", last: "hi", ids: ["photo0", "m1+", "photo2"] }]);
  page.sync();
  await page.run(1000);
  const [text, photo, ...rest] = page.batches.filter((m) => m.source_message_id[0] === "M");
  assert.deepEqual(rest, [], "a photo with nothing above to date it waits for a later look");
  assert.deepEqual([photo.body_text, photo.ts], ["Photo", text.ts]);
  assert.deepEqual(JSON.parse(JSON.stringify(text.reactions)), [{ emoji: "👍", count: 2 }]);
});

test("a row whose data attribute differs from its link is still known by its link", async () => {
  const page = await openPage([{ cid: "a", attrId: "other", name: "Alex", last: "hi", ids: ["m1"] }]);
  page.sync();
  await page.run(1000);
  assert.deepEqual(page.filed(), ["a:hi m1"]);
});
