"use strict";

// The real Messages content script on a simulated page: conversations switch the way the live client does
// (address first, then the pane, the selected row last), with a clock the test controls (a2819).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { hash, phoneE164, numberDoubt } = require("../../extension/chrome/messages-content.js");
const { phoneE164: typedE164 } = require("../../web/static/app.js");
const PHONE_NUMBERS = require("./phone-numbers.json"); // [as shown or typed, its E.164 form or ""]
const read = (name) => fs.readFileSync(path.join(__dirname, "../../extension/chrome", name), "utf8");

// An element whose descendants are listed by the exact selector the script uses.
function node(attrs, kids, words) {
  const found = (sel) => (kids && kids[sel]) || [];
  return { textContent: words || "", src: attrs.src || "", className: "", getAttribute: (n) => attrs[n] ?? null,
    querySelector: (sel) => found(sel)[0] || null, querySelectorAll: found };
}

const PLACEHOLDER = "11111111-2222-4333-8444-555555555555"; // the page's own id for a text just sent

class FakeEvent { constructor(type, init) { Object.assign(this, init, { type }); } }

async function openPage(convs, { focused = false, account = "On", stores = () => true, background = false, composer = true, session = {} } = {}) {
  const page = { at: convs[0].cid, drawn: convs[0].cid, selected: convs[0].cid, clicked: [], batches: [], diags: [], marks: {}, now: 1e12, timers: [], session, textOutcomes: [] };
  const later = (ms, fn) => page.timers.push({ at: page.now + ms, fn });
  const changed = () => page.observers.forEach((fn) => fn());
  page.observers = [];
  page.lists = [{}]; // the conversation list's element; a page that draws its list anew has another one here
  page.watched = null; // {list, options, fn} for the watch on it
  // Something changed inside the list, in place unless said otherwise. ``where``: what element holds it.
  page.listChanges = (type, where = "mws-conversation-snippet") => {
    const el = { closest: (sel) => (sel === where ? el : null) };
    const { list, options, fn } = page.watched || {};
    if (list === page.lists[0] && options[type]) fn([{ type, target: type === "characterData" ? { parentElement: el } : el }]);
  };
  page.listeners = [];
  page.walk = () => page.listeners.forEach((fn) => fn({ type: "BENTO_SCRAPE_NOW" }, null, () => undefined));
  page.open = (cid, redrawMs = 180) => {
    page.at = cid;
    changed();
    later(redrawMs, () => { page.drawn = cid; changed(); });
    if (!background) later(redrawMs + 40, () => { page.selected = cid; });
    convs.find((c) => c.cid === cid).unread = false; // on the way in, and only then
  };
  // The Start chat page: no conversation open, no bubbles, no message box.
  page.leave = () => { page.at = "new"; page.drawn = page.selected = ""; changed(); };
  // A list that draws three conversations at a time (page.windowed), from where it is scrolled to, and only while Chrome
  // draws the window: covered, scrolling it does nothing until the worker has it drawn.
  const list = { top: 0, clientHeight: 300, get scrollHeight() { return convs.length * 100; }, dispatchEvent: () => undefined,
    get scrollTop() { return list.top; },
    set scrollTop(top) { list.top = Math.max(0, Math.min(top, list.scrollHeight - list.clientHeight));
      later(60, () => { if (!page.covered || page.helped) page.from = list.top / 100; }); } };
  page.list = list;
  page.from = 0;
  page.draws = [];
  const inList = () => convs.filter((c) => !c.unlisted).filter((_, i) => !page.windowed || (i >= Math.floor(page.from) && i < page.from + 3));
  const rows = () => inList().map((c) => {
    const item = node({}, { "[data-e2e-conversation-name]": [node({}, null, c.name)], "mws-conversation-snippet": [node({}, null, c.last)],
      "mws-group-avatar": c.group ? [node({})] : [] });
    if (page.windowed) item.parentElement = list;
    // Read live: the list can give a row it has already drawn to another conversation.
    const link = node({ get "data-e2e-conversation"() { return c.attrId || c.cid; }, get href() { return "/web/conversations/" + c.cid; },
      get "data-e2e-is-unread"() { return String(!!c.unread); } });
    const act = (what) => () => { (page.acted ||= []).push(what + " " + c.cid); };
    if (page.rowControls === "hover") item.querySelectorAll = () => [Object.assign(node({ "aria-label": "Archive" }), { click: act("archive") })];
    const menu = Object.assign(node({ "aria-label": "Options", "aria-controls": page.menuNamed ? "menu-" + c.cid : null }), { click: () => {
      later(20, () => {
        const inside = (sel) => (sel === '[id="menu-' + c.cid + '"]' ? {} : null);
        const opened = [["Archive", "archive"], ["Mark as unread", "unread"]].map(([label, what]) =>
          Object.assign(node({}, null, label), { closest: inside, click: act(what) }));
        page.menuItems = page.covered ? page.menuItems.concat(opened) : opened;
      });
    } });
    if (page.rowControls === "menu") item.querySelector = ((q) => (sel) => (sel.includes("list-item-menu") ? menu : q(sel)))(item.querySelector);
    item.querySelector = ((q) => (sel) => (sel === "a[href]" ? link : q(sel)))(item.querySelector);
    link.closest = () => item;
    link.click = () => { page.clicked.push(c.cid); if (page.at !== c.cid) page.open(c.cid); };
    return { c, item, link };
  });
  // The main menu's Archived entry. Covered, a used one stays on the page and does nothing more.
  const navs = [];
  const navEntry = () => {
    const entry = { click: () => {
      if (entry.used) return;
      entry.used = page.archiveOpen = true;
      if (!page.covered) navs.splice(navs.indexOf(entry), 1);
    } };
    return entry;
  };
  page.archive = []; // conversations in the Archived box, whose rows carry no id
  const archived = () => page.archive.map((c) => node({}, { "*": [node({}, null, c.name)],
    "[data-e2e-unarchive-button]": [{ click: () => { page.unarchived = c.cid; if (!page.stuck) convs.push(c); } }] }, c.name + c.last));
  const sent = []; // {cid, id, words} for each text the page sent
  const bubbles = () => (convs.find((c) => c.cid === page.drawn) || { ids: [] }).ids.map((id) => {
    if (id.startsWith("photo")) return Object.assign(node({ "msg-id": id, "is-outgoing": "false" }, { "*": [{ tagName: "MWS-IMAGE-MESSAGE-PART" }] }));
    const drawBadge = (leaving, aria) => Object.assign(node(aria ? { "aria-label": aria } : {}, { "[data-e2e-reaction-emoji]": [node({}, null, "👍")] }, "👍 2"),
      { closest: (sel) => (sel === ".leaving" && leaving ? {} : null) });
    // A picture message nobody has downloaded: a button, no words, and a label that gives its time.
    if (id.startsWith("mms")) return node({ "msg-id": id, "is-outgoing": "false" }, { "*": [{ tagName: "MWS-AWAITING-DOWNLOAD-PART" }],
      "mws-awaiting-download-part": [node({})], button: [{ click: () => assert.fail("the script pressed Download") }],
      "[aria-label]": [node({ "aria-label": "Someone said: MMS. Received on December 29, 2026 at 2:40 PM." })] });
    // Emoji alone are drawn as an animation: the words are only in the label.
    const animated = id.startsWith("emoji");
    const minute = (id.match(/@(\d\d)/) || [])[1] || "34"; // "m1@35" was sent at 2:35
    const words = node({ "aria-label": "Someone said: " + (animated ? "👍🏻" : "hi " + id) + ". Received on December 29, 2026 at 2:" + minute + " PM." }, null, animated ? "" : "hi " + id);
    // Its buttons are drawn a moment after it gets focus, and never for a made-up hover.
    const drawn = (button) => (page.focused === id && !page.bare ? [button] : []);
    const part = { dispatchEvent: (e) => { if (e.type === "focusin") later(20, () => { page.focused = id; }); } };
    return node({ "msg-id": id, "is-outgoing": "false" },
      { "mws-message-part-content, mws-image-message-part": [part],
        get "[data-e2e-message-reactions-menu]"() { return drawn({ click: () => page.openPicker(id) }); },
        get "[data-e2e-reply-to-message-button]"() { return drawn({ click: () => { if (!page.noQuotes) page.quoting = id; } }); },
        "[data-e2e-message-rcs]": [node({ "data-e2e-message-rcs": String(!id.startsWith("sms")) })],
        "[data-e2e-animated-emoji]": animated ? [node({})] : [],
        // a2878: a reaction whose badge aria-label names who reacted ("*"); a2889: a reply whose quoted
        // message the client draws inside the bubble ("reply"). Both are read-only DOM the page already shows.
        "[data-e2e-quoted-message], mws-quoted-message": id.startsWith("reply") ? [node({}, null, "the original line being replied to")] : [],
        "mws-text-message-part": [words], "[data-e2e-reaction]": id.endsWith("+") ? [drawBadge(true), drawBadge(false)] : id.endsWith("-") ? [drawBadge(true)] : id.endsWith("*") ? [drawBadge(false, "Reacted with 👍 by Kim Lee and Sam Ray")] : [], img: Array(id.startsWith("two") ? 2 : 1).fill(node({ src: "https://example.com/face.png" })) });
  });
  const outgoing = () => sent.filter((m) => m.cid === page.drawn).map(drawSent);
  const drawSent = (m) => (
    node({ "msg-id": m.id, "is-outgoing": "true" }, /^\p{Extended_Pictographic}/u.test(m.words)
      ? { "[data-e2e-animated-emoji]": [node({})],
        "mws-text-message-part": [node({ "aria-label": "You said: " + m.words + ". Sent on December 29, 2026 at 2:34 PM." }, null, "")] }
      : { "mws-text-message-part": [node({}, null, m.words)] }));
  // Start chat: the number typed there is offered back a moment later, beside a contact's row that must not be pressed.
  page.numbers = {}; // the E.164 number typed -> the conversation Google opens for it
  const contactBox = { focus: () => undefined, get value() { return page.to || ""; }, set value(v) { page.to = v; },
    dispatchEvent: () => later(300, () => { page.offered = page.to; }) };
  const choices = () => (page.at !== "new" || !page.offered ? [] : [
    Object.assign(node({}, null, "Kim Lee (330) 555-0123 Mobile"), { click: () => assert.fail("a contact's row was pressed") }),
    // The button sits in an option with the same words, which is not a second choice.
    ...(page.noChoice ? [] : [Object.assign(node({}, null, "person_addSend to " + (page.offers || page.offered)), { contains: () => true, click: () => assert.fail("the option around it") }),
      Object.assign(node({}, null, "person_addSend to\n" + (page.offers || page.offered)), { contains: () => false, click: () => {
      page.started = (page.started || 0) + 1;
      if (page.numbers[page.offered]) { const cid = page.numbers[page.offered]; page.to = page.offered = ""; page.open(cid); }
    } })]),
  ]);
  page.outcomes = []; // what the page told Bento became of a text
  page.his = {}; // msg-id -> the reaction he has on it
  page.quoting = ""; // the msg-id a quote is open for
  // The reaction buttons on the page, each acting on the text its picker was opened from. Covered, a closed picker stays.
  page.picks = [];
  const closePicker = () => { if (!page.covered) page.picks = []; };
  page.openPicker = (id) => {
    closePicker();
    page.picks = page.picks.concat(["👍", "❤️"].map((emoji) => {
      const mine = () => page.his[id] === emoji;
      return { getAttribute: (n) => (n === "aria-pressed" ? String(mine()) : emoji),
        click: () => { if (!page.stubborn) page.his[id] = mine() ? "" : emoji; closePicker(); } };
    }));
  };
  page.menuItems = []; // what the open row menus offer; covered, a closed one stays on the page
  // One message box per conversation, each keeping what is typed in it. Only the one on screen can take the focus, and
  // typing goes wherever the focus is.
  const boxes = {};
  const boxOf = (cid) => (boxes[cid] ||= Object.assign(node({ get "aria-label"() { return "Type an RCS message to " + convs.find((c) => c.cid === cid).name +
    (page.quoting ? '. This is a reply to your message: "send a message to Kim".' : ""); } }, {}),
  { focus: () => { if (page.box === boxes[cid]) document.activeElement = boxes[cid]; }, contains: () => false }));
  Object.defineProperty(page, "box", { get: () => boxOf(page.drawn) });
  page.typesHimself = (words) => { page.box.focus(); page.box.textContent = words; };
  const button = { offsetParent: {}, get disabled() { return !page.box.textContent || !!page.unaware; },
    getBoundingClientRect: () => ({ left: 100, top: 200, width: 40, height: 40 }), // centre (120,220): the point the background clicks
    click: () => assert.fail("the script pressed Send") };
  // Scott's own press: the box empties, then his words appear, first under a placeholder.
  page.press = (words = page.box.textContent) => {
    page.box.textContent = page.quoting = "";
    if (page.vanishes) return;
    sent.push({ cid: page.at, id: PLACEHOLDER, words });
    page.arrive = () => sent.push({ cid: page.at, id: "out" + sent.length, words });
    if (!page.stuckSending) later(600, page.arrive);
  };
  // --- Platform phrase search (a2865): the client's OWN search field, its per-message results, and the clear
  // control that returns the list. The script only types the field and reads the results; the test fills
  // page.search.results with the "older history" the field would surface. ``typed`` keeps the last non-empty query
  // that reached the box, for the quoting assertions.
  page.search = { query: "", typed: "", resultsFor: null, results: [], cleared: 0 };
  const searchInput = {
    value: "", tagName: "INPUT",
    focus: () => { document.activeElement = searchInput; },
    contains: () => false,
    getAttribute: (n) => (n === "aria-label" ? "Search messages" : null),
    // Only the script's "input" event reaches this box; the client then runs the query live.
    dispatchEvent: (e) => {
      void e;
      page.search.query = searchInput.value;
      if (searchInput.value) page.search.typed = searchInput.value;
      later(50, () => { page.search.resultsFor = searchInput.value; changed(); });
      return true;
    },
  };
  page.searchBox = searchInput;
  const clearControl = { click: () => { searchInput.value = ""; page.search.resultsFor = ""; page.search.cleared += 1; } };
  // Results show only once the client has run the current (non-empty) query.
  const resultShown = () => page.search.resultsFor !== null && page.search.resultsFor === searchInput.value &&
    !!searchInput.value && searchInput.value !== '""';
  const resultNode = (r) => {
    const link = node({ href: "/web/conversations/" + r.cid, "data-e2e-conversation": r.cid });
    const when = r.absWhen || "December 29, 2026 at 2:34 PM";
    const label = (r.outgoing ? "You" : (r.sender || r.name)) + " said: " + r.body + ". " +
      (r.outgoing ? "Sent" : "Received") + " on " + when + ".";
    return node({ "msg-id": r.id, "is-outgoing": String(!!r.outgoing) }, {
      "a[href]": [link],
      "[data-e2e-conversation-name]": [node({}, null, r.name)],
      "mws-search-message-snippet,.text-msg-content": [node({}, null, r.body)],
      "mws-text-message-part": [node({ "aria-label": label }, null, r.body)],
      "mws-absolute-timestamp": [node({}, null, when)],
      "mws-group-avatar": r.group ? [node({})] : [],
      "[data-e2e-message-outgoing]": r.outgoing ? [node({ "data-e2e-message-outgoing": "true" })] : [],
      "[data-e2e-message-id]": [node({ "data-e2e-message-id": r.id })],
      "[msg-id]": [node({ "msg-id": r.id })],
    });
  };
  const document = Object.assign(node({}, {}), {
    execCommand: (what, _ui, words) => {
      const at = document.activeElement;
      if (at && what === "insertText") at.textContent = page.typed ? page.typed(words) : words;
      if (at && what === "delete" && !page.stuckWords) at.textContent = "";
    },
    body: { dispatchEvent: (e) => { if (e.key === "Escape") { page.escapes = (page.escapes || 0) + 1; closePicker(); } } }, documentElement: {}, addEventListener: (type, fn) => { if (type === "keydown") page.touch = () => fn({ isTrusted: true }); }, hasFocus: () => focused,
    activeElement: null,
    querySelectorAll: (sel) => {
      if (page.broken && sel === page.broken) throw new Error("the page changed");
      if (sel.includes("[role='menuitem']")) return page.menuItems.slice();
      if (sel === "mws-bottom-anchored.container") return [scroller];
      if (sel === "mws-conversation-list-item") return rows().map((r) => r.item);
      if (sel === "a[data-e2e-conversation]") return rows().map((r) => r.link);
      if (sel.startsWith("a[data-e2e-conversation].selected")) return rows().filter((r) => r.c.cid === page.selected).map((r) => r.link);
      if (sel === "[data-e2e-message-input-box]") return composer && page.drawn ? [page.box] : [];
      if (sel === "[data-e2e-contact-input]") return page.at === "new" ? [contactBox] : [];
      if (sel === "button,[role='button'],[role='option']") return choices();
      if (sel === "[data-e2e-branded-header-menu-button]") return [{ click: () => { if (!page.menuStuck) navs.push(navEntry()); } }];
      if (sel === "[data-e2e-nav-item='ARCHIVED']") return navs.slice();
      if (sel === "mat-dialog-container") return page.archiveOpen ? [node({})] : [];
      if (sel === "[data-e2e-archived-conversation]") return page.archiveOpen && !page.loading ? archived() : [];
      if (sel === "mat-dialog-container mat-progress-spinner") return page.archiveOpen && page.loading ? [node({})] : [];
      if (sel === "a[data-e2e-start-button]") return page.noWayOut ? [] : [{ click: () => { page.outs = (page.outs || 0) + 1; page.leave(); } }];
      if (sel === "mat-dialog-container button.primary-button.action-button") return page.archiveOpen ? [{ click: () => { page.archiveOpen = false; } }] : [];
      if (sel === "[data-e2e-reply-header]") return [node({})]; // a sent reply on screen draws one too, so it proves nothing
      if (sel === "[data-e2e-close-reply-mode-button]") return page.quoting ? [{ click: () => { page.quoting = ""; } }] : [];
      if (sel === "button[data-e2e-message-reaction]") return page.picks.slice();
      if (sel === "button[data-e2e-send-text-button]") return [button, { offsetParent: null, disabled: false, click: () => assert.fail("the hidden Send button") }];
      if (sel.includes("search-input") || sel.includes("search-box")) return page.noSearchField ? [] : [searchInput];
      if (sel.includes("search-message-result") || sel.includes("search-result")) return resultShown() ? page.search.results.map(resultNode) : [];
      if (sel.includes("no-results")) return (resultShown() && !page.search.results.length) ? [node({})] : [];
      if (sel.includes("search-clear") || sel.includes("close-search")) return resultShown() ? [clearControl] : [];
      if (sel.includes("open-search") || sel.includes("search-button")) return []; // the field is already present
      return sel.startsWith("mws-message-wrapper") ? (page.earlier || []).map(drawSent).concat(bubbles(), outgoing()) : [];
    },
    querySelector: (sel) => document.querySelectorAll(sel)[0] || null,
    getElementsByTagName: (tag) => tag === "mws-conversations-list" ? page.lists : new Proxy([], { has: (_none, key) => key in bubbles(), get: (_none, key) => { const now = bubbles(); return typeof now[key] === "function" ? now[key].bind(now) : now[key]; } }),
  });
  // Scrolling to the top draws the page of history above, a moment later.
  // Not while the window is covered: Chrome draws no frames then, and the page waits for one (seen live).
  const scroller = { scrollHeight: 999, dispatchEvent: () => undefined, get scrollTop() { return page.top; }, set scrollTop(top) {
    const conv = convs.find((c) => c.cid === page.drawn);
    if (top === 0 && !page.covered && conv.above && conv.above.length) later(900, () => {
      if (page.covered) return;
      conv.ids = conv.above.pop().concat(conv.ids);
      page.top = 500;
      changed();
    });
    page.top = top;
  } };
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [page.now])); }
    static now() { return page.now; }
  }
  const context = vm.createContext({
    console, URL, document, Date: FakeDate, Event: class {}, ...Object.fromEntries(["InputEvent", "KeyboardEvent", "FocusEvent"].map((n) => [n, FakeEvent])),
    location: { hostname: "messages.google.com", host: "messages.google.com", get pathname() { return "/web/conversations/" + page.at; } },
    requestAnimationFrame: (fn) => { if (!page.covered && !background) later(16, fn); },
    // A hidden tab: Chrome wakes its own timers once a minute.
    setTimeout: (fn, ms) => later(background ? Math.max(ms, 60000) : ms, fn), clearTimeout: () => undefined,
    fetch: () => new Promise(() => undefined),
    // The tab's own storage, which outlasts an extension reload.
    sessionStorage: { getItem: (k) => page.session[k] ?? null, setItem: (k, v) => { page.session[k] = v; }, removeItem: (k) => { delete page.session[k]; } },
    MutationObserver: function (fn) {
      this.observe = (target, options) => {
        if (target === document.documentElement) page.observers.push(fn);
        else page.watched = { list: target, options, fn };
      };
      this.disconnect = () => undefined;
    },
    chrome: {
      runtime: { id: "bento", getManifest: () => ({ version: "1" }), onMessage: { addListener: (fn) => page.listeners.push(fn) },
        sendMessage: (m, reply) => {
          if (m.type === "BENTO_TYPE_MESSAGES") {
            if (page.onPaste) page.onPaste();
            // As the worker's own paste does: only into that conversation's box, and only while it is empty.
            if (page.noPaste || page.at !== m.conversation || page.box.getAttribute("aria-label") !== m.label || page.box.textContent) return Promise.resolve(false);
            page.pastes = (page.pastes || 0) + 1;
            page.pastedAt = page.now;
            page.box.textContent = page.typed ? page.typed(m.words) : m.words;
            return Promise.resolve(true);
          }
          if (m.type === "BENTO_ACCOUNT_STATE") return account === "hung" ? new Promise(() => undefined) : Promise.resolve(account);
          if (m.type === "BENTO_DRAW_MESSAGES") { page.draws.push(m.on); page.helped = m.on && !page.undrawable; return Promise.resolve(page.helped || !m.on); }
          if (m.type === "BENTO_BG_TICK") { later(m.ms, () => reply({ ok: true })); return; }
          if (m.type === "BENTO_TEXT_OUTCOME") page.outcomes.push([m.id, m.ok, m.error, ...(m.maybe_sent ? ["maybe sent"] : [])]);
          if (m.type === "BENTO_TEXT_OUTCOME") page.textOutcomes.push({ id: m.id, ok: m.ok, error: m.error, hasTurn: "turn" in m, turn: m.turn });
          if (m.diag) page.diags.push(Object.assign(m.diag, { at: page.now }));
          if (m.type !== "BENTO_BATCH") return;
          const ok = stores();
          if (ok === null) { reply(); return; } // the worker died before answering
          if (ok) page.batches.push(...m.messages);
          (page.undownloaded ||= []).push(m.undownloaded);
          reply(ok ? { ok, stored: m.messages.length } : { ok });
        } },
      storage: { local: { get: async () => ({ bentoMessagesWalked3: { ...page.marks }, bentoMessagesFinished3: { ...page.finished } }),
        set: async (o) => { page.marks = o.bentoMessagesWalked3; page.finished = o.bentoMessagesFinished3; } } },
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
  const ask = async (message) => {
    let reply;
    page.listeners.forEach((fn) => fn(message, null, (r) => { reply = r; }));
    await page.run(30000);
    // Bring the reply out of the vm realm whole -- a nested value (e.g. the Send point) is a vm-realm object a
    // shallow spread would leave un-comparable across realms.
    return reply === undefined ? {} : JSON.parse(JSON.stringify(reply));
  };
  page.prepare = (draft) => ask({ type: "BENTO_PREPARE_MESSAGES", draft: { id: 7, ...draft } });
  page.apply = async (action) => ({ ...(await ask({ type: "BENTO_APPLY_ACTIONS", actions: [{ id: 1, ...action }] })).results[0] });
  page.show = (conversation) => new Promise((resolve) => {
    page.listeners.forEach((fn) => fn({ type: "BENTO_SHOW_MESSAGES", conversation }, null, resolve));
  });
  page.react = (react) => ask({ type: "BENTO_REACT_MESSAGES", react });
  page.searchFor = (query) => ask({ type: "BENTO_SEARCH", query });
  page.later = later;
  // Hand the page a message without letting its clock run; the answer is on what this returns, once there is one.
  page.tell = (message) => {
    const said = {};
    page.listeners.forEach((fn) => fn(message, null, (reply) => { said.reply = reply; }));
    return said;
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

test("the page and the web app read a phone number the same way, and take only a whole one (a2911)", () => {
  for (const [shown, number] of PHONE_NUMBERS) {
    assert.deepEqual([phoneE164(shown), typedE164(shown)], [number, number], shown);
  }
});

test("a conversation is a number's only when the list and the message box both show it, one to one (a2911)", () => {
  const right = { number: "+13305550123", now: 9000, composer: "Type an RCS message to (330) 555-0123",
    pane: { cid: "n", ids: ["n1"], stale: [], since: 0 }, row: { name: "(330) 555-0123", group: false } };
  const fresh = { ...right.pane, ids: [] };
  for (const [change, doubt] of [
    [{}, ""],
    [{ row: null, pane: fresh }, ""], // just started, so not in the list yet
    [{ row: null }, "not-listed"],
    [{ row: { name: "Kim Lee", group: false } }, "other-name"],
    [{ row: { name: "(330) 555-0123", group: true } }, "group"],
    [{ composer: "Type an RCS message to Kim Lee" }, "other-name"],
    [{ composer: "Type an RCS message to (330) 555-0123, (330) 555-0199" }, "other-name"],
    [{ composer: "" }, "no-composer-name"],
    [{ pane: { ...right.pane, stale: ["n1"] } }, "previous-bubbles"],
    [{ pane: { ...right.pane, since: 8800 } }, "settling"],
    [{ pane: { ...right.pane, cid: "" } }, "nothing-open"],
    [{ number: "" }, "nothing-open"],
  ]) assert.equal(numberDoubt({ ...right, ...change }), doubt, JSON.stringify(change));
});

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
  await page.run(60000);
  assert.deepEqual(page.clicked, ["b", "a"]);
  assert.ok(page.filed().includes("b:hi b1"));
  assert.deepEqual(misfiled(page), []);
  assert.deepEqual(Object.keys(page.marks).sort(), ["a", "b"]);
  assert.ok(!JSON.stringify(page.marks).includes("hi"), "the saved marks hold no text");
  page.walk();
  await page.run(60000);
  assert.deepEqual(page.clicked, ["b", "a"]); // nothing new, so nothing opened
  convs[2].unread = false; // Scott reads it
  page.walk();
  await page.run(60000);
  assert.deepEqual(page.clicked, ["b", "a", "c", "a"]);
});

test("a text with two pictures that aren't loaded yet is still collected", async () => {
  const page = await openPage([{ cid: "a", name: "Alex", last: "hi two1", ids: ["two1"] }], { focused: true });
  page.sync();
  await page.run(1000);
  assert.ok(page.filed().includes("a:hi two1"));
});

test("with no chat open the walk still collects the read ones, and leaves none open", async () => {
  const page = await openPage(CONVS());
  page.leave();
  await page.run(1000);
  page.walk();
  await page.run(60000);
  assert.deepEqual([page.clicked, page.outs, page.at], [["a", "b"], 1, "new"]);
  assert.deepEqual(Object.keys(page.marks).sort(), ["a", "b"]);
  assert.deepEqual(misfiled(page), []);
  assert.equal(walks(page).pop().failed, 0);
});

test("with no chat open the walk opens nothing when there is no way back to that, or a name is half typed", async () => {
  for (const [gate, state] of [["gateNoWayBack", { noWayOut: true }], ["gateDraft", { to: "Ki" }]]) {
    const page = Object.assign(await openPage(CONVS()), state);
    page.leave();
    await page.run(1000);
    page.walk();
    await page.run(60000);
    assert.deepEqual([page.clicked, walks(page).pop()[gate]], [[], true]);
  }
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

test("a conversation read, unread, then read again is sent each time it changes, and only then", async () => {
  const convs = CONVS();
  const page = await openPage(convs);
  const sent = () => page.batches.filter((r) => r.source_message_id[0] === "L" && r.source_thread_id === "b").map((r) => r.unread);
  const before = sent().length;
  for (const unread of [true, false, true]) {
    convs[1].unread = unread;
    for (let i = 0; i < 2; i++) { page.sync(); await page.run(100); }
  }
  assert.deepEqual(sent().slice(before), [true, false, true]);
});

// The list rows sent since the last look, as "conversation:text", with "*" when unread.
function listed(page) {
  return page.batches.splice(0).filter((m) => m.source_message_id[0] === "L").map((m) => m.source_thread_id + ":" + m.body_text + (m.unread ? "*" : ""));
}

test("a new text that only changes its list row in place reaches Bento in about a second, opening nothing", async () => {
  for (const background of [false, true]) {
    const convs = CONVS();
    const page = await openPage(convs, { background });
    page.sync();
    await page.run(1000);
    listed(page);
    Object.assign(convs[1], { last: "new words", unread: true });
    page.listChanges("characterData");
    await page.run(1100);
    assert.deepEqual(listed(page), ["b:new words*"]);
    convs[1].unread = false; // read on the phone: only the mark changes
    page.listChanges("attributes");
    await page.run(1100);
    assert.deepEqual([listed(page), page.clicked], [["b:new words"], []]);
  }
});

test("a list that never stops changing is still read, and a row's clock moving on is no change", async () => {
  const convs = CONVS();
  const page = await openPage(convs);
  page.sync();
  await page.run(1000);
  listed(page);
  convs[1].last = "new words";
  page.listChanges("characterData", "mws-relative-timestamp");
  await page.run(5000);
  assert.deepEqual(listed(page), []);
  page.diags.length = 0;
  for (let i = 0; i < 12; i++) { page.listChanges("childList"); await page.run(100); }
  assert.deepEqual([listed(page), page.diags.filter((d) => d.type === "messages-scrape").length], [["b:new words"], 1]);
});

test("only the list is watched, never the message box, and a list the page draws anew takes the old one's place", async () => {
  const convs = CONVS();
  const page = await openPage(convs);
  assert.equal(page.watched.list, page.lists[0]);
  page.lists[0] = {};
  page.open("b"); // any change on the page
  await page.run(10000);
  listed(page);
  convs[0].last = "new words";
  page.listChanges("characterData");
  await page.run(1100);
  assert.deepEqual(listed(page), ["a:new words"]);
});

test("the worker's look sends what is new on the list, once, and never starts a walk", async () => {
  const convs = CONVS();
  const page = await openPage(convs);
  page.sync();
  await page.run(1000);
  listed(page);
  Object.assign(convs[1], { last: "new words", unread: true });
  const look = () => page.tell({ type: "BENTO_LOOK_MESSAGES" });
  look();
  look();
  await page.run(60000);
  assert.deepEqual([listed(page), page.clicked, walks(page)], [["b:new words*"], [], []]);
});

test("a text that went as plain SMS says so, and one sent over RCS doesn't", async () => {
  const page = await openPage([{ cid: "a", name: "Alex", last: "hi", ids: ["sms1", "a2"] }]);
  page.sync();
  await page.run(100);
  assert.deepEqual(page.batches.filter((r) => r.source_message_id[0] === "M").map((r) => [r.body_text, r.sms]),
    [["hi sms1", true], ["hi a2", false]]);
});

test("a text of emoji alone, drawn as an animation with no text in it, is stored by its words", async () => {
  const page = await openPage([{ cid: "a", name: "Alex", last: "👍🏻", ids: ["a1", "emoji2"] }]);
  page.sync();
  await page.run(100);
  assert.deepEqual(page.filed(), ["a:hi a1", "a:👍🏻"]);
});

test("a text he receives over RCS, whose real id is a UUID, is stored like any other", async () => {
  const page = await openPage([{ cid: "a", name: "Alex", last: "hi", ids: ["a1", "0b8f1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d"] }]);
  page.sync();
  await page.run(100);
  assert.deepEqual(page.filed(), ["a:hi a1", "a:hi 0b8f1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d"]);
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
  assert.equal(walks(using)[0].gateTouched, true);
  assert.equal(walks(using).length, 1);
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

// A placed text carries the Send button's point (centre of the mock's 100,200,40x40 rect) for the background to click.
const READY = { ok: true, error: "", send: { x: 120, y: 220 } };
const UNCONFIRMED = /; check Google Messages before trying again$/;

test("a text is put in the right conversation for him to send, and counts as sent only once it shows up there", async () => {
  const page = await openPage(CONVS());
  assert.deepEqual(await page.prepare({ thread_id: "messages:b", body: "on my way" }), READY);
  assert.deepEqual([page.at, page.box.textContent, page.outcomes], ["b", "on my way", []]);
  await page.run(60000);
  assert.deepEqual([page.box.textContent, page.outcomes], ["on my way", []], "it waits for him, touching nothing");
  page.press();
  await page.run(500);
  assert.deepEqual(page.outcomes, [], "a placeholder is no proof");
  await page.run(2000);
  assert.deepEqual(page.outcomes, [[7, true, ""]]);
});

test("the placed text hands back the Send button's point for the background to click, and the script never clicks it (a2877)", async () => {
  const page = await openPage(CONVS());
  const reply = await page.prepare({ thread_id: "messages:b", body: "on my way" });
  // Centre of the mock Send button's rect; the hidden second button (offsetParent null) is never chosen.
  assert.deepEqual(reply.send, { x: 120, y: 220 });
  // page.box.click would assert.fail; reaching here having only placed the words proves the content script never presses.
  assert.equal(page.box.textContent, "on my way");
});

test("the draft's turn rides through to its outcome, so a late report names the try it was (a2828)", async () => {
  const page = await openPage(CONVS());
  assert.deepEqual(await page.prepare({ thread_id: "messages:b", body: "on my way", turn: 3 }), READY);
  page.press();
  await page.run(2000);
  assert.deepEqual(page.outcomes, [[7, true, ""]]);
  assert.deepEqual([page.textOutcomes.at(-1).hasTurn, page.textOutcomes.at(-1).turn], [true, 3]);
});

test("a text with no turn (older server) reports its outcome without a turn key (a2828)", async () => {
  const page = await openPage(CONVS());
  assert.deepEqual(await page.prepare({ thread_id: "messages:b", body: "on my way" }), READY);
  page.press();
  await page.run(2000);
  assert.deepEqual(page.outcomes, [[7, true, ""]]);
  assert.equal(page.textOutcomes.at(-1).hasTurn, false);
});

test("anything short of the right person and the exact words isn't offered to him, and the box is left empty", async () => {
  const cases = [
    (page) => { page.typed = () => "on my"; }, // the box took only part of it
    (page) => { page.unaware = true; }, // the page never took the words in, so its Send stays disabled
    (page) => { page.open = () => undefined; }, // the conversation never opens
    (page) => { page.typed = (words) => { page.at = "a"; return words; }; }, // the page switches while typing
  ];
  for (const upset of cases) {
    const page = await openPage(CONVS());
    upset(page);
    const reply = await page.prepare({ thread_id: "messages:b", body: "on my way" });
    assert.equal(reply.ok, false);
    assert.match(reply.error, /; not sent$/);
    assert.deepEqual([page.box.textContent, page.outcomes], ["", []]);
    assert.ok(!JSON.stringify(page.diags).includes("on my"), "no words in what it logs");
  }
  const page = await openPage(CONVS());
  assert.match((await page.prepare({ thread_id: "messages:gone", body: "hi" })).error, /; not sent$/);
});

test("a text he changes, clears, leaves or never sends is not confirmed, says why, and is told once", async () => {
  // Only words still there untouched prove he never pressed Send. Those come back out; anything he changed stays.
  const cases = [
    [(page) => { page.box.textContent = "on my way!"; }, /you changed the text/, "maybe sent", "on my way!"],
    [(page) => { page.box.textContent = ""; }, /didn't show up/, "maybe sent", ""],
    [(page) => { page.stuckSending = true; page.press(); }, /was still sending it/, "maybe sent", ""],
    [(page) => page.open("a"), /you left that conversation/, "maybe sent", ""],
    [() => undefined, /still waiting for you to press Send in Google Messages; not sent$/, undefined, ""],
  ];
  for (const [act, why, maybe, left] of cases) {
    const page = await openPage(CONVS());
    assert.deepEqual(await page.prepare({ thread_id: "messages:b", body: "on my way" }), READY);
    act(page);
    await page.run(9 * 60000);
    assert.equal(page.outcomes.length, 1);
    assert.deepEqual(page.outcomes[0].slice(0, 2), [7, false]);
    assert.match(page.outcomes[0][2], why);
    assert.equal(page.outcomes[0][3], maybe);
    if (maybe) assert.match(page.outcomes[0][2], UNCONFIRMED);
    assert.equal(page.box.textContent, left);
  }
});

test("a text of emoji alone counts as sent once it shows up", async () => {
  const page = await openPage(CONVS());
  await page.prepare({ thread_id: "messages:b", body: "👍" });
  page.press();
  await page.run(2500);
  assert.deepEqual(page.outcomes, [[7, true, ""]]);
});

test("the same words sent before, drawn by scrolling up, never count as this text", async () => {
  const convs = CONVS();
  const page = await openPage(convs);
  assert.deepEqual(await page.prepare({ thread_id: "messages:a", body: "ok" }), READY);
  page.earlier = [{ cid: "a", id: "old1", words: "ok" }];
  page.box.textContent = "";
  await page.run(60000);
  assert.match(page.outcomes[0][2], /didn't show up/);
});

// Twelve conversations in a list that draws three.
const MANY = () => Array.from({ length: 12 }, (_, i) => ({ cid: "k" + i, name: "Person " + i, last: "hi b" + i, ids: ["b" + i] }));

test("a text reaches a conversation far down the list, above or below where it stands, and the list goes back (a2911)", async () => {
  for (const [from, to] of [[0, "k10"], [900, "k0"], [500, "k5"]]) {
    const page = Object.assign(await openPage(MANY()), { windowed: true });
    page.list.scrollTop = from;
    await page.run(1000);
    assert.deepEqual(await page.prepare({ thread_id: "messages:" + to, body: "on my way" }), READY, to);
    assert.deepEqual([page.at, page.clicked, page.box.textContent, page.draws], [to, [to], "on my way", []]);
    page.press();
    await page.run(3000);
    assert.deepEqual([page.outcomes, page.list.top], [[[7, true, ""]], from]);
  }
});

test("in a covered window the worker has the list drawn while Bento looks, and stops before Send is pressed (a2911)", async () => {
  const page = Object.assign(await openPage(MANY()), { windowed: true, covered: true });
  assert.deepEqual(await page.prepare({ thread_id: "messages:k10", body: "on my way" }), READY);
  assert.deepEqual([page.at, page.draws], ["k10", [true, false]]);
  // When Chrome won't draw it, the text is not sent, and nothing else was opened.
  const dark = Object.assign(await openPage(MANY()), { windowed: true, covered: true, undrawable: true });
  assert.match((await dark.prepare({ thread_id: "messages:k10", body: "hi" })).error, /couldn't find that conversation.*; not sent$/);
  assert.deepEqual([dark.clicked, dark.at, dark.list.top], [[], "k0", 0]);
});

test("a conversation that isn't in the list at all is looked for to its end, then refused, and the next text goes out (a2911)", async () => {
  const page = Object.assign(await openPage(MANY()), { windowed: true });
  assert.match((await page.prepare({ thread_id: "messages:gone", body: "hi" })).error, /couldn't find that conversation.*; not sent$/);
  assert.deepEqual([page.clicked, page.list.top, page.outcomes], [[], 0, []]);
  assert.deepEqual(await page.prepare({ thread_id: "messages:k1", body: "hi" }), READY);
});

const NUMBER = { kind: "compose", to: "330-555-0123", thread_id: "messages:new:13305550123", body: "on my way" };
const withNumber = async (conv, state = {}) => {
  const page = Object.assign(await openPage(CONVS().concat({ cid: "n", last: "", ids: [], ...conv })), { numbers: { "+13305550123": "n" } }, state);
  return page;
};

test("a text to a typed number starts the chat in the same tab, and goes once Google shows that number (a2911)", async () => {
  // Not in the list yet; and one Google already had, which Bento didn't know of.
  for (const conv of [{ name: "(330) 555-0123", unlisted: true }, { name: "+1 330-555-0123", ids: ["n1"] }]) {
    const page = await withNumber(conv);
    assert.deepEqual(await page.prepare(NUMBER), READY);
    assert.deepEqual([page.at, page.box.textContent, page.started], ["n", "on my way", 1]);
    page.press();
    await page.run(3000);
    assert.deepEqual(page.outcomes, [[7, true, ""]]);
    assert.ok(!/555|0123/.test(JSON.stringify(page.diags)), "no number in what it logs");
  }
});

test("a number Google gives to anyone else gets nothing typed, and no chat is left open (a2911)", async () => {
  const cases = [
    [{ name: "Kim Lee" }, {}, /under a name or shows a different one/],
    [{ name: "(330) 555-0199" }, {}, /under a name or shows a different one/],
    [{ name: "(330) 555-0199", unlisted: true }, {}, /under a name or shows a different one/],
    [{ name: "(330) 555-0123", group: true }, {}, /opened a group/],
    [{ name: "(330) 555-0123", unlisted: true, ids: ["n1"] }, {}, /didn't show that number's conversation/], // an older chat the list never shows
    [{ name: "(330) 555-0123" }, { noChoice: true }, /didn't offer to start a chat/],
    [{ name: "(330) 555-0123" }, { offers: "(330) 555-0199" }, /didn't offer to start a chat/],
    [{ name: "(330) 555-0123" }, { numbers: {} }, /didn't show that number's conversation/],
    [{ name: "(330) 555-0123" }, { noWayOut: true }, /Start chat button/],
  ];
  for (const [conv, state, why] of cases) {
    const page = await withNumber(conv, state);
    const reply = await page.prepare(NUMBER);
    assert.equal(reply.ok, false);
    assert.match(reply.error, why);
    assert.match(reply.error, /; not sent$/);
    assert.ok(!/555|0123/.test(reply.error));
    assert.deepEqual([page.pastes, page.to || "", page.at], [undefined, "", state.noWayOut ? "a" : "new"]);
    page.walk(); // nothing left behind reads as Scott's own draft
    await page.run(60000);
    assert.ok(!page.diags.some((d) => d.gateDraft), String(why));
  }
});

test("a number that isn't whole, or isn't the one in the thread id, opens nothing; his own half-typed name stays (a2911)", async () => {
  for (const wrong of [{ to: "24273" }, { to: "Kim" }, { to: "330-555-0199" }, { kind: "reply" }, { thread_id: "messages:new:24273", to: "24273" }]) {
    const page = await withNumber({ name: "(330) 555-0123" });
    assert.match((await page.prepare({ ...NUMBER, ...wrong })).error, /phone number in To.*; not sent$/);
    assert.deepEqual([page.at, page.started, page.outs], ["a", undefined, undefined]);
  }
  const his = await withNumber({ name: "(330) 555-0123" }, { to: "Ki" });
  his.leave();
  assert.match((await his.prepare(NUMBER)).error, /unsent text typed/);
  assert.deepEqual([his.to, his.started], ["Ki", undefined]);
});

test("a number Bento has a conversation for is still checked against what that conversation shows (a2911)", async () => {
  const known = { ...NUMBER, thread_id: "messages:n" };
  const right = await withNumber({ name: "(330) 555-0123", ids: ["n1"] });
  assert.deepEqual([await right.prepare(known), right.started], [READY, undefined]);
  for (const other of [{ name: "(330) 555-0199" }, { name: "(330) 555-0123", group: true }]) {
    const page = await withNumber({ ...other, ids: ["n1"] });
    assert.match((await page.prepare(known)).error, /; not sent$/);
    assert.equal(page.pastes, undefined);
  }
});

test("trying a new number again finds its words still in the box and never doubles them (a2911)", async () => {
  const page = await withNumber({ name: "(330) 555-0123", unlisted: true });
  page.open("n");
  await page.run(2000);
  page.typesHimself("on my way"); // left by a copy of this script that is gone
  assert.deepEqual([await page.prepare(NUMBER), page.pastes, page.started], [READY, undefined, undefined]);
});

test("words of his own in the box are never touched, and only one text waits at a time", async () => {
  const page = await openPage(CONVS());
  page.box.textContent = "his own draft";
  assert.match((await page.prepare({ thread_id: "messages:b", body: "hi" })).error, /unsent text typed in Google Messages; not sent/);
  assert.deepEqual([page.clicked, page.box.textContent], [[], "his own draft"]);
  page.box.textContent = "";
  page.touch(); // he was just in that tab; pressing Send in Bento is still his wish
  assert.deepEqual(await page.prepare({ thread_id: "messages:b", body: "hi" }), READY);
  assert.match((await page.prepare({ thread_id: "messages:a", body: "second" })).error, /another text is still waiting/);
  assert.deepEqual([page.at, page.box.textContent], ["b", "hi"]);
});

test("trying again puts the words in once more, or finds them still there after a reload, and never doubles them", async () => {
  const page = await openPage(CONVS());
  const text = { thread_id: "messages:b", body: "on my way" };
  await page.prepare(text);
  await page.run(9 * 60000);
  assert.deepEqual(await page.prepare(text), READY);
  assert.deepEqual([page.pastes, page.box.textContent], [2, "on my way"]);
  const reloaded = await openPage(CONVS());
  reloaded.typesHimself("on my way"); // left by a copy of this script that is gone
  assert.deepEqual([await reloaded.prepare({ ...text, thread_id: "messages:a" }), reloaded.pastes], [READY, undefined]);
  page.press();
  await page.run(2000);
  assert.deepEqual(page.outcomes.map(([, ok]) => ok), [false, true]);
});

test("a page that won't take the paste gets the words typed once instead", async () => {
  const page = await openPage(CONVS());
  page.noPaste = true;
  assert.deepEqual(await page.prepare({ thread_id: "messages:a", body: "hello" }), READY);
  assert.equal(page.box.textContent, "hello");
});

test("a just-sent text is filed once, under its real id, though the page draws a placeholder beside it", async () => {
  const page = await openPage([{ cid: "a", name: "Alex", last: "hi", ids: ["a1"] }]);
  page.earlier = [{ id: PLACEHOLDER, words: "on my way" }, { id: "out1", words: "on my way" }];
  page.sync();
  await page.run(100);
  assert.deepEqual(page.filed(), ["a:hi a1", "a:on my way"]);
});

const bubble = (cid, id) => "M" + cid + "_" + hash(id);

test("a window left in front never blocks an action once he hasn't touched it for a minute; the walk waits five", async () => {
  const react = { thread_id: "messages:b", source_message_id: bubble("b", "b1"), emoji: "👍" };
  const page = await openPage(CONVS(), { focused: true });
  assert.equal((await page.react(react)).retry, true, "just started: he may be there");
  await page.run(60000);
  assert.equal((await page.react(react)).ok, true);
  const opened = page.clicked.length;
  page.walk();
  await page.run(5 * 60000);
  assert.equal(page.clicked.length, opened, "he may be reading");
  page.walk();
  await page.run(30000);
  assert.ok(page.clicked.length > opened);
});

test("show: opens the conversation he asked for, even an unread one, and then keeps off the tab", async () => {
  const page = await openPage(CONVS());
  assert.equal(await page.show("c"), true);
  assert.deepEqual(page.clicked, ["c"]);
  page.walk();
  await page.run(20000);
  assert.deepEqual(page.clicked, ["c"]);
  assert.equal(await page.show("gone"), false);
});

test("read: a conversation already read as asked is done, not an error to roll back", async () => {
  const page = await openPage(CONVS());
  assert.deepEqual(await page.apply({ action: "read", messages_thread_id: "a" }), { id: 1, ok: true, noop: true, error: "" });
});

test("read: opens the conversation, stepping out first when it's already on screen, and never under his hands", async () => {
  const convs = CONVS();
  const page = await openPage(convs);
  assert.deepEqual(await page.apply({ action: "read", messages_thread_id: "c" }), { id: 1, ok: true, error: "" });
  assert.deepEqual([page.clicked, page.outs], [["c"], undefined]);
  convs[2].unread = true; // marked unread again while it is on screen
  assert.equal((await page.apply({ action: "read", messages_thread_id: "c" })).ok, true);
  assert.deepEqual([page.at, page.outs, convs[2].unread], ["c", 1, false]);
  convs[2].unread = true;
  page.box.textContent = "his own draft";
  assert.equal((await page.apply({ action: "read", messages_thread_id: "c" })).retry, true);
  assert.equal(convs[2].unread, true);
});

test("unarchive: picks the one row with that name, proves it is back in the list, and never guesses", async () => {
  const back = { action: "unarchive", messages_thread_id: "z", conversation_name: "Zoe", conversation_snippet: "see you" };
  const zoe = { cid: "z", name: "Zoe", last: "see you", ids: [] };
  const twin = { cid: "y", name: "Zoe", last: "other", ids: [] };
  const attempt = async (archive, stuck, loading) => {
    const page = await openPage(CONVS());
    Object.assign(page, { archive, stuck, loading });
    const result = await page.apply(back);
    assert.ok(!page.archiveOpen, "the box is closed again");
    return { page, result };
  };
  const found = await attempt([twin, zoe]);
  assert.deepEqual([found.result.ok, found.page.unarchived], [true, "z"]);
  assert.equal((await found.page.apply(back)).noop, true, "already back: nothing pressed");
  const same = await attempt([{ ...twin, last: "see you" }, zoe]);
  assert.match(same.result.error, /more than one/);
  assert.equal(same.page.unarchived, undefined);
  assert.match((await attempt([])).result.error, /isn't in Google Messages' archive/);
  // One row with the name is no proof: the text must be the one Bento knows, and the name the row's own.
  for (const wrong of [twin, { cid: "x", name: "Bob", last: "Zoe", ids: [] }]) {
    const { page, result } = await attempt([wrong]);
    assert.deepEqual([result.ok, page.unarchived], [false, undefined]);
  }
  const page = Object.assign(await openPage(CONVS()), { archive: [zoe] });
  assert.match((await page.apply({ ...back, conversation_snippet: "" })).error, /latest text/);
  assert.equal(page.unarchived, undefined);
  const slow = await attempt([zoe], false, true);
  assert.deepEqual([slow.result.ok, slow.result.retry, slow.page.unarchived], [false, true, undefined], "still loading: tried again later");
  assert.match((await attempt([zoe], true)).result.error, /didn't put it back/);
});

test("unarchive in a covered window: a menu left over from the last one is never pressed", async () => {
  const back = (c) => ({ action: "unarchive", messages_thread_id: c.cid, conversation_name: c.name, conversation_snippet: c.last });
  const [zoe, yan] = [{ cid: "z", name: "Zoe", last: "see you", ids: [] }, { cid: "y", name: "Yan", last: "ok", ids: [] }];
  const page = Object.assign(await openPage(CONVS()), { covered: true, archive: [zoe, yan] });
  assert.equal((await page.apply(back(zoe))).ok, true);
  page.menuStuck = true; // the page opens no fresh menu: held, and never blamed on the archive it didn't see
  const held = await page.apply(back(yan));
  assert.deepEqual([held.ok, held.retry, held.error], [false, true, "waiting: Google Messages' Archived box didn't open"]);
  assert.equal(page.unarchived, "z");
  page.menuStuck = false;
  assert.deepEqual([(await page.apply(back(yan))).ok, page.unarchived], [true, "y"]);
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

test("a covered window loads no older texts, so the conversation is finished only once it shows again", async () => {
  const convs = [{ cid: "a", name: "Alex", last: "hi", ids: ["a1"], above: [["x1"], ["y1"]] }, { cid: "b", name: "Sam", last: "yo", ids: ["b1"] }];
  const page = await openPage(convs);
  page.covered = true;
  page.walk();
  await page.run(60000);
  assert.deepEqual([[...new Set(page.filed())].sort(), page.finished], [["a:hi a1", "b:hi b1"], {}]);
  assert.equal(walks(page).pop().gateNotDrawn, true);
  const opened = page.clicked.length;
  page.walk();
  await page.run(60000);
  assert.equal(page.clicked.length, opened, "still covered: nothing is opened again");
  page.covered = false;
  page.walk();
  await page.run(300);
  assert.equal(page.top, 0, "scrolled up, and the page above is on its way");
  page.covered = true;
  await page.run(60000);
  assert.deepEqual([page.filed().includes("a:hi y1"), "a" in page.finished], [false, false], "nothing came, but that proves nothing");
  page.covered = false;
  page.walk();
  await page.run(90000);
  assert.deepEqual(Object.keys(page.finished).sort(), ["a", "b"]);
  assert.ok(page.filed().includes("a:hi x1"));
});

test("texts of one minute keep the page's order, the same on every look, and a minute cut off at the top waits", async () => {
  const conv = { cid: "a", name: "Alex", last: "hi", ids: ["b@34", "c@34", "d@35", "photo1", "e@35"], above: [["a@34"], ["y@33", "z@33"]] };
  const page = await openPage([conv]);
  // Each text's latest time, as its minute and its place in it.
  const times = () => Object.fromEntries(page.batches.filter((m) => m.source_message_id[0] === "M")
    .map((m) => [m.body_text.replace("hi ", ""), new Date(m.ts * 1000).getUTCMinutes() + "+" + Math.round(m.ts * 1000) % 60000]));
  const ids = () => new Set(page.batches.map((m) => m.source_message_id)).size;
  page.sync();
  await page.run(1000);
  const early = { "b@34": "34+0", "c@34": "34+0", "d@35": "35+1", Photo: "35+2", "e@35": "35+3" };
  assert.deepEqual(times(), early);
  conv.ids.push("f@35", "g@36"); // two more arrive
  page.sync();
  await page.run(1000);
  assert.deepEqual(times(), { ...early, "f@35": "35+4", "g@36": "36+1" });
  const known = ids();
  page.walk();
  await page.run(90000);
  const whole = { "y@33": "33+1", "z@33": "33+2", "a@34": "34+1", "b@34": "34+2", "c@34": "34+3",
    "d@35": "35+1", Photo: "35+2", "e@35": "35+3", "f@35": "35+4", "g@36": "36+1" };
  assert.deepEqual(times(), whole);
  assert.equal(ids(), known + 3, "a new time never makes a new text");
  page.sync();
  await page.run(1000);
  assert.deepEqual(times(), whole);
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
  // Covered, one he took back stays drawn, marked as leaving, until the window shows again: not a reaction any more.
  const covered = await openPage([{ cid: "a", name: "Alex", last: "hi", ids: ["m1-"] }]);
  covered.sync();
  await covered.run(1000);
  const after = covered.batches.find((m) => m.source_message_id[0] === "M");
  assert.deepEqual([[...after.reactions], after.reactions_read], [[], true]);
});

test("a2878: a reaction whose badge names who reacted carries those reactor names, read-only", async () => {
  const page = await openPage([{ cid: "a", name: "Alex", last: "hi", ids: ["m1*"] }]);
  page.sync();
  await page.run(1000);
  const text = page.batches.find((m) => m.source_message_id[0] === "M");
  // The badge's aria-label ("Reacted with 👍 by Kim Lee and Sam Ray") is read as-is; nothing is clicked.
  assert.deepEqual(JSON.parse(JSON.stringify(text.reactions)), [{ emoji: "👍", count: 2, reactors: ["Kim Lee", "Sam Ray"] }]);
  // A badge with no names stays a bare {emoji, count}: reactors is omitted, not an empty array.
  const bare = await openPage([{ cid: "a", name: "Alex", last: "hi", ids: ["bare+"] }]);
  bare.sync();
  await bare.run(1000);
  const reacted = bare.batches.find((m) => m.reactions && m.reactions.length);
  assert.deepEqual(JSON.parse(JSON.stringify(reacted.reactions)), [{ emoji: "👍", count: 2 }]);
});

test("a2889: a reply bubble carries the quoted message it answers as reply_to, read-only", async () => {
  const page = await openPage([{ cid: "a", name: "Alex", last: "hi", ids: ["reply1"] }]);
  page.sync();
  await page.run(1000);
  const text = page.batches.find((m) => m.source_message_id[0] === "M");
  assert.equal(text.body_text, "hi reply1");
  assert.equal(text.reply_to, "the original line being replied to");
  // A plain bubble is not a reply: reply_to is omitted entirely, and nothing on the page was pressed.
  const plain = await openPage([{ cid: "a", name: "Alex", last: "hi", ids: ["m1"] }]);
  plain.sync();
  await plain.run(1000);
  assert.equal("reply_to" in plain.batches.find((m) => m.source_message_id[0] === "M"), false);
});

test("a picture message nobody has downloaded shows as one at its own time, and every batch says which still wait", async () => {
  const page = await openPage([{ cid: "a", name: "Alex", last: "hi", ids: ["m0@30", "m1@35", "mms1", "m2@45"] }]);
  page.sync();
  await page.run(1000);
  const waiting = page.batches.find((m) => m.source_message_id.startsWith("Ma_~get_"));
  assert.match(waiting.body_text, /^Picture message, not downloaded/);
  assert.equal(new Date(waiting.ts * 1000).getMinutes(), 40);
  const said = page.undownloaded.at(-1);
  assert.deepEqual([said.conversation, [...said.ids], said.until], ["a", [waiting.source_message_id.slice("Ma_~get_".length)], null]);
  assert.equal(new Date(said.from * 1000).getMinutes(), 31, "the minute it begins in may be cut off");
});

test("a conversation the walk opened is closed after an extension reload cut it off, one of Scott's never", async () => {
  const cut = await openPage(CONVS());
  cut.leave();
  await cut.run(1000);
  cut.walk();
  while (!cut.clicked.length) await cut.run(100);
  assert.equal(Object.values(cut.session)[0], cut.at, "noted as soon as it is open");
  const at = [{ cid: cut.at, name: "Alex", last: "hi", ids: ["m1"] }];
  const fresh = await openPage(at, { session: { ...cut.session } }); // the new script, in the same tab
  assert.deepEqual([fresh.at, fresh.session], ["new", {}]);
  cut.touch(); // he clicked into it, before the reload or after
  assert.deepEqual(cut.session, {});
  assert.equal((await openPage(at, { session: {} })).at, at[0].cid);
  assert.equal((await openPage(at, { session: { bentoWalkOpened: "elsewhere" } })).at, at[0].cid, "he went on to another one");
});

test("a row whose data attribute differs from its link is still known by its link", async () => {
  const page = await openPage([{ cid: "a", attrId: "other", name: "Alex", last: "hi", ids: ["m1"] }]);
  page.sync();
  await page.run(1000);
  assert.deepEqual(page.filed(), ["a:hi m1"]);
});

test("reply: quotes the very text asked for, or offers him nothing to send", async () => {
  const page = await openPage(CONVS());
  const draft = { thread_id: "messages:a", body: "yes", reply_to_message_id: "messages:" + bubble("a", "a1") };
  assert.deepEqual([await page.prepare(draft), page.quoting], [READY, "a1"]);
  page.press();
  await page.run(2000);
  assert.deepEqual(page.outcomes, [[7, true, ""]]);
  page.noQuotes = true;
  assert.match((await page.prepare(draft)).error, /couldn't quote that text .* not sent$/);
  assert.match((await page.prepare({ ...draft, reply_to_message_id: bubble("a", "gone") })).error, /not sent$/);
  page.quoting = "a2"; // a quote Scott left open is his unfinished text
  assert.match((await page.prepare({ thread_id: "messages:a", body: "hi" })).error, /unsent text typed/);
  assert.equal(page.box.textContent, "");
});

test("react: adds or takes back his own reaction once, proven by the picker, and presses nothing when it's already so", async () => {
  const page = await openPage(CONVS());
  const heart = { thread_id: "messages:b", source_message_id: bubble("b", "b1"), emoji: "\u2764" }; // sent without its variation selector
  assert.deepEqual(await page.react(heart), { ok: true, retry: false, error: "" });
  assert.equal(page.his.b1, "❤️");
  assert.equal(page.escapes, 1, "the picker is closed, through the body, where an open menu listens");
  assert.equal((await page.react(heart)).ok, true);
  assert.equal(page.his.b1, "❤️", "asking twice doesn't toggle it off");
  assert.equal((await page.react({ ...heart, remove: true })).ok, true);
  assert.equal(page.his.b1, "");
  page.stubborn = true;
  assert.match((await page.react(heart)).error, /didn't keep the reaction/);
  assert.match((await page.react({ ...heart, emoji: "🦄" })).error, /didn't offer that emoji/);
  assert.match((await page.react({ ...heart, source_message_id: bubble("b", "gone") })).error, /isn't on screen/);
  page.bare = true;
  assert.match((await page.react(heart)).error, /didn't show its reactions/);
});

// --- a2831: an action never lands on the wrong conversation ---

const ACTIONS = (action, cid) => ({ type: "BENTO_APPLY_ACTIONS", actions: [{ id: 1, action, messages_thread_id: cid }] });
const swapRows = (convs) => { [convs[0].cid, convs[1].cid] = [convs[1].cid, convs[0].cid]; }; // each row now shows the other one

test("a list row that changes hands while it is being pressed never archives or marks the wrong conversation", async () => {
  // Under the hover wait, and between opening the row's menu and pressing its item.
  for (const [controls, action, after] of [["hover", "archive", 30], ["menu", "archive", 30], ["menu", "archive", 100], ["menu", "unread", 100]]) {
    const convs = CONVS();
    const page = Object.assign(await openPage(convs), { rowControls: controls });
    page.later(after, () => swapRows(convs));
    const result = await page.apply({ action, messages_thread_id: "a" });
    assert.deepEqual([result.ok, page.acted], [true, [action + " a"]], [controls, action, after].join(" "));
  }
});

test("a list that never stops moving presses nothing and holds the action, saying why", async () => {
  const convs = CONVS();
  const page = Object.assign(await openPage(convs), { rowControls: "hover" });
  for (let i = 0; i < 40; i++) page.later(30 + 60 * i, () => swapRows(convs));
  const result = await page.apply({ action: "archive", messages_thread_id: "a" });
  assert.deepEqual([result.ok, result.retry, page.acted], [false, true, undefined]);
  assert.match(result.error, /^waiting: .*keeps moving/);
});

test("a menu another row left on the page is never pressed, whether or not the page names its menus", async () => {
  for (const menuNamed of [false, true]) {
    const page = Object.assign(await openPage(CONVS()), { rowControls: "menu", covered: true, menuNamed });
    assert.equal((await page.apply({ action: "archive", messages_thread_id: "b" })).ok, true);
    assert.equal((await page.apply({ action: "archive", messages_thread_id: "a" })).ok, true);
    assert.equal((await page.apply({ action: "unread", messages_thread_id: "a" })).ok, true);
    assert.deepEqual(page.acted, ["archive b", "archive a", "unread a"]);
  }
});

test("archiving holds while Scott is using the tab, even when he comes back just before the press", async () => {
  for (const when of [0, 30, 100]) {
    const page = Object.assign(await openPage(CONVS()), { rowControls: "menu" });
    if (when) page.later(when, () => page.touch());
    else page.touch();
    const result = await page.apply({ action: "archive", messages_thread_id: "a" });
    assert.deepEqual([result.ok, result.retry, page.acted], [false, true, undefined], "touched after " + when);
  }
  const page = Object.assign(await openPage(CONVS()), { rowControls: "menu" });
  page.typesHimself("his own draft"); // an hour ago, in "a"
  assert.equal((await page.apply({ action: "archive", messages_thread_id: "a" })).retry, true, "not from under his words");
  assert.equal((await page.apply({ action: "archive", messages_thread_id: "b" })).ok, true, "another conversation is free");
});

test("a second batch arriving while one is still running waits its turn", async () => {
  const page = Object.assign(await openPage(CONVS()), { rowControls: "menu" });
  const first = page.tell(ACTIONS("archive", "a"));
  const second = page.tell(ACTIONS("archive", "b"));
  await page.run(10000);
  assert.deepEqual(page.acted, ["archive a"]);
  assert.deepEqual([first, second].map((said) => [said.reply.results[0].ok, !!said.reply.results[0].retry]), [[true, false], [false, true]]);
});

const READ_CONVS = () => ["a", "b", "d"].map((cid, i) => ({ cid, name: ["Alex", "Sam", "Dee"][i], last: "hi " + cid + "1", ids: [cid + "1"] }));
const walkTo = async (page, cid) => {
  page.walk();
  for (let i = 0; page.at !== cid; i++) { assert.ok(i < 400, "the walk never got to " + cid); await page.run(250); }
};

test("a reaction arriving while the history is being read waits, and Scott's conversation is put back", async () => {
  const page = await openPage(READ_CONVS());
  await walkTo(page, "d");
  page.bare = true; // slow to draw the bubble's buttons
  const react = { thread_id: "messages:b", source_message_id: bubble("b", "b1"), emoji: "👍" };
  const said = page.tell({ type: "BENTO_REACT_MESSAGES", react });
  await page.run(60000);
  assert.equal(page.at, "a");
  assert.deepEqual([said.reply.ok, said.reply.retry], [false, true]);
  assert.match(said.reply.error, /^waiting: /);
  const opened = page.clicked.length;
  page.walk();
  await page.run(5000);
  assert.deepEqual([page.clicked.length, walks(page).pop().gateAction], [opened, true], "the reaction gets its turn before the next pass");
  page.bare = false;
  assert.equal((await page.react(react)).ok, true);
  page.walk();
  assert.equal(walks(page).pop().ran, 1);
});

test("the history reading ends early for a waiting action, however much is left to read", async () => {
  const convs = READ_CONVS();
  convs[1].above = Array.from({ length: 9 }, (_, i) => ["x" + i]);
  const page = await openPage(convs);
  await walkTo(page, "b");
  await page.run(1500);
  const said = page.tell(ACTIONS("archive", "d"));
  await page.run(6000);
  assert.deepEqual([page.at, walks(page).pop().done], ["a", 1]);
  assert.equal(said.reply.results[0].retry, true);
  assert.ok(!("b" in (page.finished || {})), "the rest is read another time");
});

test("a text sent while the history is being read is put in only once the reading is over", async () => {
  const page = await openPage(READ_CONVS());
  await walkTo(page, "b");
  assert.deepEqual(await page.prepare({ thread_id: "messages:d", body: "on my way" }), READY);
  const over = walks(page).find((d) => d.done);
  assert.ok(over && over.at <= page.pastedAt, "the reading ended first");
  assert.deepEqual([page.at, page.box.textContent], ["d", "on my way"]);
});

test("a reading that hangs holds a text for another try, and stops holding it once it is given up on", async () => {
  const page = await openPage(CONVS(), { account: "hung" });
  page.walk();
  const held = await page.prepare({ thread_id: "messages:b", body: "hi" });
  assert.deepEqual([held.ok, held.retry, page.pastes], [false, true, undefined]);
  await page.run(10 * 60000);
  assert.deepEqual(await page.prepare({ thread_id: "messages:b", body: "hi" }), READY);
});

test("words he left behind in another conversation come out when he is next there, unless he changed them", async () => {
  for (const [changed, left] of [["", ""], ["on my way!!", "on my way!!"]]) {
    const page = await openPage(CONVS());
    await page.prepare({ thread_id: "messages:b", body: "on my way" });
    if (changed) page.typesHimself(changed);
    page.open("a");
    await page.run(5000);
    assert.equal(page.outcomes.length, 1);
    page.typesHimself("a line to Alex");
    page.open("b");
    await page.run(5000);
    assert.equal(page.box.textContent, left);
    page.open("a");
    await page.run(5000);
    assert.equal(page.box.textContent, "a line to Alex", "his own words are never touched");
  }
});

test("a text his phone is slow to send is waited for, not called unsent", async () => {
  const page = await openPage(CONVS());
  await page.prepare({ thread_id: "messages:b", body: "on my way" });
  page.stuckSending = true;
  page.press();
  await page.run(60000);
  assert.deepEqual(page.outcomes, [], "still drawn as on its way");
  page.arrive();
  await page.run(2000);
  assert.deepEqual(page.outcomes, [[7, true, ""]]);
});

test("a text that went out counts as sent though he was typing the next one before Bento looked again", async () => {
  const page = await openPage(CONVS());
  await page.prepare({ thread_id: "messages:b", body: "on my way" });
  page.press();
  page.typesHimself("and bring milk");
  await page.run(3000);
  assert.deepEqual([page.outcomes, page.box.textContent], [[[7, true, ""]], "and bring milk"]);
});

test("switching conversations as the words go in never puts them in the other one, or touches what he types there", async () => {
  for (const noPaste of [false, true]) {
    const page = Object.assign(await openPage(CONVS()), { noPaste });
    page.onPaste = () => {
      page.at = page.drawn = page.selected = "a";
      page.typesHimself("a line to Alex");
    };
    const reply = await page.prepare({ thread_id: "messages:b", body: "on my way" });
    assert.match(reply.error, /; not sent$/);
    assert.deepEqual([page.at, page.box.textContent], ["a", "a line to Alex"]);
  }
});

test("what he types right behind Bento's words, before Bento has looked, is never erased", async () => {
  for (const noPaste of [false, true]) {
    const page = Object.assign(await openPage(CONVS()), { noPaste });
    page.typed = (words) => { page.touch(); return words + ", see you"; };
    const reply = await page.prepare({ thread_id: "messages:b", body: "on my way" });
    assert.match(reply.error, /; not sent$/);
    assert.equal(page.box.textContent, "on my way, see you");
  }
});

test("words that won't come back out of the box are not called unsent", async () => {
  const page = Object.assign(await openPage(CONVS()), { stuckWords: true });
  assert.deepEqual(await page.prepare({ thread_id: "messages:b", body: "on my way" }), READY);
  await page.run(9 * 60000);
  assert.deepEqual([page.outcomes.length, page.outcomes[0][1], page.outcomes[0][3]], [1, false, "maybe sent"]);
  assert.match(page.outcomes[0][2], UNCONFIRMED);
  assert.equal(page.box.textContent, "on my way");
});

test("words of his own waiting in the very conversation he texts from Bento stay as they are", async () => {
  const page = await openPage(CONVS());
  page.open("b");
  await page.run(2000);
  page.typesHimself("half a thought");
  page.open("a");
  await page.run(2000);
  const reply = await page.prepare({ thread_id: "messages:b", body: "on my way" });
  assert.match(reply.error, /unsent text typed in Google Messages; not sent/);
  assert.deepEqual([page.at, page.box.textContent, page.pastes], ["b", "half a thought", undefined]);
});

test("a send that breaks half-way never blocks the next one", async () => {
  const page = await openPage(CONVS());
  page.broken = "button[data-e2e-send-text-button]";
  assert.match((await page.prepare({ thread_id: "messages:b", body: "hi" })).error, /didn't respond as expected; not sent/);
  page.broken = "";
  assert.deepEqual(await page.prepare({ thread_id: "messages:b", body: "hi" }), READY);
});

test("a page that breaks while a text waits for his press is reported once, and the next text gets its turn", async () => {
  const page = await openPage(CONVS());
  await page.prepare({ thread_id: "messages:b", body: "hi" });
  page.broken = "mws-message-wrapper";
  page.press();
  await page.run(5000);
  page.broken = "";
  assert.equal(page.outcomes.length, 1);
  assert.deepEqual([page.outcomes[0][1], page.outcomes[0][3]], [false, "maybe sent"]);
  assert.deepEqual(await page.prepare({ thread_id: "messages:a", body: "yes" }), READY);
});

test("another conversation coming on screen never marks this one's older texts as all read", async () => {
  const convs = READ_CONVS();
  const page = await openPage(convs);
  page.walk();
  for (let i = 0; page.top !== 0; i++) { assert.ok(i < 400, "never scrolled up"); await page.run(100); }
  assert.equal(page.at, "a");
  page.open("b");
  await page.run(60000);
  assert.ok(!("a" in (page.finished || {})));
});

test("a reaction holds while Scott is using the tab or has a line half written, and presses nothing", async () => {
  const react = { thread_id: "messages:b", source_message_id: bubble("b", "b1"), emoji: "👍" };
  for (const [upset, why] of [[(page) => page.touch(), /not using the Google Messages tab/], [(page) => page.typesHimself("half a thought"), /unsent text typed/]]) {
    const page = await openPage(CONVS());
    upset(page);
    const held = await page.react(react);
    assert.deepEqual([held.ok, held.retry], [false, true]);
    assert.match(held.error, why);
    assert.deepEqual([page.clicked, page.picks, page.his], [[], [], {}]);
  }
});

test("a reaction goes to the text it is for, never through a picker another text left on the page", async () => {
  const page = Object.assign(await openPage(CONVS()), { covered: true });
  const react = (id, more) => page.react({ thread_id: "messages:a", source_message_id: bubble("a", id), emoji: "👍", ...more });
  page.openPicker("a2"); // he opened this one himself, and it never went away
  assert.equal((await react("a1")).ok, true);
  assert.deepEqual(page.his, { a1: "👍" });
  assert.equal((await react("a2")).ok, true);
  assert.equal((await react("a1", { remove: true })).ok, true);
  assert.deepEqual(page.his, { a1: "", a2: "👍" });
});

test("a page that brings the same picker back for the same text still has its reaction confirmed", async () => {
  const page = Object.assign(await openPage(CONVS()), { covered: true });
  const open = page.openPicker;
  page.openPicker = (id) => { if (!page.picks.length) open(id); };
  const react = { thread_id: "messages:a", source_message_id: bubble("a", "a1"), emoji: "👍" };
  assert.deepEqual([(await page.react(react)).ok, page.his.a1], [true, "👍"]);
  assert.equal((await page.react({ ...react, source_message_id: bubble("a", "a2") })).ok, false, "but not for another text");
  assert.deepEqual(page.his, { a1: "👍" });
});

test("a reaction is dropped when another conversation comes on screen before it is pressed", async () => {
  const page = await openPage(CONVS());
  const open = page.openPicker;
  page.openPicker = (id) => { open(id); page.at = "b"; };
  assert.equal((await page.react({ thread_id: "messages:a", source_message_id: bubble("a", "a1"), emoji: "👍" })).ok, false);
  assert.deepEqual(page.his, {});
});

// --- a2865: platform phrase search drives Google Messages' OWN search box, read-only ---

test("a Google Messages platform search with an empty phrase answers empty and never touches the page", async () => {
  const page = await openPage(CONVS());
  const r = await page.searchFor('  ""  ');
  assert.deepEqual([r.rows.length, r.truncated], [0, false]);
  assert.deepEqual([page.search.typed, page.clicked], ["", []]); // nothing was typed, nothing opened
});

test("a Google Messages platform search strips embedded quotes and searches the exact phrase", async () => {
  const page = await openPage(CONVS());
  page.search.results = [{ cid: "a", name: "Alex", sender: "Alex", body: "say hi now, old friend", id: "old1" }];
  const r = await page.searchFor('say "hi" now');
  assert.equal(page.search.typed, '"say hi now"'); // one clean pair of quotes, none embedded
  assert.deepEqual([...r.rows].map((row) => row.source_message_id), [bubble("a", "old1")]);
});

test("a Google Messages platform search returns the matching older messages as ingest rows", async () => {
  const page = await openPage(CONVS());
  page.search.results = [
    { cid: "a", name: "Alex", sender: "Alex", body: "the old thing we discussed", id: "hist1" },
    { cid: "b", name: "Sam", outgoing: true, body: "yes the old thing", id: "hist2" },
  ];
  const r = await page.searchFor("old thing");
  assert.deepEqual([...r.rows].map((row) => [row.source, row.source_thread_id, row.source_message_id, row.body_text, row.from_name]), [
    ["messages", "a", bubble("a", "hist1"), "the old thing we discussed", "Alex"],
    ["messages", "b", bubble("b", "hist2"), "yes the old thing", "me"],
  ]);
  assert.deepEqual([r.truncated, r.error], [false, ""]);
  assert.ok([...r.rows].every((row) => typeof row.ts === "number"), "each row carries the exact time from its label");
});

test("a Google Messages platform search that fills the cap flags its result as truncated", async () => {
  const page = await openPage(CONVS());
  page.search.results = Array.from({ length: 60 }, (_, i) => ({ cid: "a", name: "Alex", sender: "Alex", body: "hit " + i, id: "h" + i }));
  const r = await page.searchFor("hit");
  assert.deepEqual([r.rows.length, r.truncated], [50, true]);
});

test("a Google Messages search reports truncated:false at exactly the cap, true only past it (a2871 gatehouse r5111895238)", async () => {
  const exact = await openPage(CONVS());
  exact.search.results = Array.from({ length: 50 }, (_, i) => ({ cid: "a", name: "Alex", sender: "Alex", body: "hit " + i, id: "e" + i }));
  const re = await exact.searchFor("hit");
  assert.deepEqual([re.rows.length, re.truncated], [50, false]); // exactly the cap and no more -> nothing was cut

  const over = await openPage(CONVS());
  over.search.results = Array.from({ length: 51 }, (_, i) => ({ cid: "a", name: "Alex", sender: "Alex", body: "hit " + i, id: "o" + i }));
  const ro = await over.searchFor("hit");
  assert.deepEqual([ro.rows.length, ro.truncated], [50, true]); // one genuine match beyond the cap
});

test("after a Google Messages search the field is cleared and the prior view is restored", async () => {
  const page = await openPage(CONVS());
  page.search.results = [{ cid: "a", name: "Alex", sender: "Alex", body: "old thing", id: "h1" }];
  assert.equal(page.at, "a"); // a conversation was open before the search
  await page.searchFor("old thing");
  assert.equal(page.searchBox.value, ""); // the search box is emptied
  assert.ok(page.search.cleared >= 1, "the client's own clear control was pressed");
  assert.deepEqual([page.at, page.clicked], ["a", []]); // same conversation, nothing opened
});

test("a Google Messages search with no search field answers empty with an error, not silence (a2871 gatehouse)", async () => {
  // The field (and its reveal control) never appear, so the handler can't run the search. Its contract is to
  // ANSWER -- empty, with a short reason, never the phrase -- rather than leave the worker waiting out its timeout.
  const page = await openPage(CONVS());
  page.noSearchField = true;
  const pending = page.tell({ type: "BENTO_SEARCH", query: "old thing" }); // no clock yet
  assert.equal(pending.reply, undefined); // answered asynchronously, after the field wait gives up
  await page.run(30000);
  assert.deepEqual([pending.reply.rows.length, pending.reply.truncated], [0, false]);
  assert.ok(pending.reply.error && !/old thing/.test(pending.reply.error)); // a reason, never the phrase
});

test("a Google Messages search that throws mid-read still answers and restores the view (a2871 gatehouse)", async () => {
  // The result read blows up after the search began (the page changed under it). The handler must still reply
  // empty with an error AND attempt to restore the tab -- clear the field -- so a failure never strands the box.
  const page = await openPage(CONVS());
  page.search.results = [{ cid: "a", name: "Alex", sender: "Alex", body: "old thing", id: "h1" }];
  page.broken = "mws-search-message-result,[data-e2e-search-message-result]"; // reading the results throws
  const r = await page.searchFor("old thing");
  assert.deepEqual([r.rows.length, r.truncated], [0, false]);
  assert.ok(r.error && !/old thing/.test(r.error)); // a reason, never the phrase
  assert.equal(page.searchBox.value, ""); // restoration was attempted: the field was cleared
});

test("a Google Messages search touches no send, react, menu, or conversation control", async () => {
  const page = Object.assign(await openPage(CONVS()), { rowControls: "menu" });
  page.search.results = [{ cid: "b", name: "Sam", outgoing: true, body: "old thing here", id: "h9" }];
  const r = await page.searchFor("old thing");
  assert.equal(r.rows.length, 1);
  // nothing was opened, archived, marked, reacted, or sent (the page's Send/Download would assert.fail if pressed)
  assert.deepEqual([page.clicked, page.acted, page.outcomes, Object.keys(page.his)], [[], undefined, [], []]);
  assert.equal(page.at, "a"); // never left the conversation it was in
});
