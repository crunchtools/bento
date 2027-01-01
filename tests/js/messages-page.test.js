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
  return { textContent: words || "", get childNodes() { return [{ nodeType: 3, nodeValue: this.textContent }]; }, src: attrs.src || "", className: "", getAttribute: (n) => attrs[n] ?? null,
    querySelector: (sel) => found(sel)[0] || null, querySelectorAll: found };
}

// An element drawn from HTML-like parts, as the live page breaks a line: a string is text, "br" a <br>, a list a <div>.
function drawnLines(...parts) {
  const draw = (part) => part === "br" ? { nodeType: 1, tagName: "BR", childNodes: [], textContent: "" }
    : Array.isArray(part) ? { nodeType: 1, tagName: "DIV", childNodes: part.map(draw), textContent: part.map((x) => draw(x).textContent).join("") }
    : { nodeType: 3, nodeValue: part, textContent: part };
  const el = draw(parts);
  return { ...node({}), ...el, childNodes: el.childNodes };
}

// The quote inside a sent reply, as the live page has it: who wrote the text, then the text, with nothing in between.
function quoteOf(who, ...words) {
  const span = (...parts) => ({ ...drawnLines(...parts), tagName: "SPAN" });
  const kids = [span(who), span(...words)];
  return { ...node({}), textContent: kids.map((kid) => kid.textContent).join(""), childNodes: kids };
}

// A file's part as the live page drew it on 2027-01-01 (a2982), with a made-up name, size and date. Cut off inside the
// button, whose label and class were read separately.
const FILE_PART = `<mws-file-message-part class="msg-focus-element ng-star-inserted" data-e2e-message-focus-element="" tabindex="-1"
 aria-label="You sent a file: plan, v2.txt. Sent on December 29, 2026 at 2:36 PM. Delivered."><div class="file-attachment-msg-container outgoing">
<div class="part-content-container"><mws-message-part-content data-e2e-message-content="" class="file-attachment-msg enable-border outgoing rcs-outgoing bundle-middle">
<mws-file-download data-e2e-file=""><mws-icon class="file-icon" aria-hidden="true"><svg></svg></mws-icon><div class="file-info">
<div class="filename">plan, v2.txt</div><div class="file-size">53 B</div></div>
<button mat-icon-button="" class="mdc-icon-button download-button" aria-label="Download file attachment">`;
function fileBubble(id) {
  const words = (name) => node({}, null, FILE_PART.match(new RegExp('class="' + name + '">([^<]*)<'))[1]);
  const labels = [...FILE_PART.matchAll(/aria-label="([^"]*)"/g)].map((m) => node({ "aria-label": m[1] }));
  return node({ "msg-id": id, "is-outgoing": "true" }, { "*": [...FILE_PART.matchAll(/<([a-z-]+)/g)].map((m) => ({ tagName: m[1].toUpperCase() })),
    "[aria-label]": labels, button: [{ click: () => assert.fail("the script pressed Download") }],
    "mws-file-download[data-e2e-file]": [node({ "data-e2e-file": "" }, { ".filename": [words("filename")], ".file-size": [words("file-size")] })] });
}

const PLACEHOLDER = "11111111-2222-4333-8444-555555555555"; // the page's own id for a text just sent

class FakeEvent { constructor(type, init) { Object.assign(this, init, { type }); } }

// An element drawn from HTML, which a selector finds only if it would on the live page. ``press`` hears of each click.
class Drawn {
  constructor(tag, attrs, parent, press) { Object.assign(this, { tag, attrs, parent, press, kids: [] }); }
  get textContent() { return this.kids.map((kid) => (typeof kid === "string" ? kid : kid.textContent)).join(""); }
  getAttribute(name) { return this.attrs[name] ?? null; }
  click() { this.press(this); }
  fits(step) {
    const bits = step.match(/^\*|^[a-z][\w-]*|\.[\w-]+|\[[\w-]+\]/g) || [];
    assert.equal(bits.join(""), step, "a selector this page can't read");
    return bits.every((bit) => bit === "*" || (bit[0] === "." ? (this.attrs.class || "").split(" ").includes(bit.slice(1))
      : bit[0] === "[" ? bit.slice(1, -1) in this.attrs : this.tag === bit));
  }
  matches(selector) {
    return selector.split(",").some((one) => {
      const steps = one.trim().split(/\s+/);
      if (!this.fits(steps.pop())) return false;
      for (let up = this.parent; up && steps.length; up = up.parent) if (up.fits(steps[steps.length - 1])) steps.pop();
      return !steps.length;
    });
  }
  closest(selector) { return this.matches(selector) ? this : this.parent && this.parent.closest(selector); }
  querySelectorAll(selector) {
    return this.kids.filter((kid) => typeof kid !== "string").flatMap((kid) => (kid.matches(selector) ? [kid] : []).concat(kid.querySelectorAll(selector)));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}
function drawHtml(html, press) {
  const top = new Drawn("body", {}, null, press);
  let at = top;
  for (const [, close, tag, attrs, words] of html.matchAll(/<(\/?)([a-z][\w-]*)([^>]*)>|([^<]+)/g)) {
    if (words) { if (words.trim()) at.kids.push(words.trim()); }
    else if (close) at = at.parent;
    else at.kids.push(at = new Drawn(tag, Object.fromEntries([...attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((a) => [a[1], a[2] || ""])), at, press));
  }
  assert.equal(at, top, "every element is closed");
  return top;
}

// Google's switched-off notice as recorded live (a2997), less its styling classes and empty spans.
const NOTICE = `<mat-dialog-container role="dialog" aria-modal="false" class="mat-mdc-dialog-container mdc-dialog--open">
  <mws-dialog class="mat-mdc-dialog-component-host"><div class="layout">
    <h1 mat-dialog-title="" class="mat-mdc-dialog-title title">Use Google Messages for web here?</h1>
    <mat-dialog-content><div>Google Messages for web is open in more than one tab or browser</div></mat-dialog-content>
    <mat-dialog-actions><button color="primary" mat-button="" data-e2e-action-button-confirm="" class="primary-button action-button" aria-label="Use here">
      <span class="confirm-button-content"><span>Use here</span></span></button></mat-dialog-actions>
  </div></mws-dialog></mat-dialog-container>`;
const NOTICE_BUTTON = "mat-dialog-container mws-dialog button[data-e2e-action-button-confirm]";

async function openPage(convs, { focused = false, account = "On", stores = () => true, background = false, composer = true, session = {} } = {}) {
  const page = { at: convs[0].cid, drawn: convs[0].cid, selected: convs[0].cid, clicked: [], batches: [], diags: [], marks: {}, now: 1e12, timers: [], session, textOutcomes: [],
    winListeners: {}, docListeners: {}, unsentPushes: [] };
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
  const list = { top: 0, clientHeight: 300, get scrollHeight() { return page.undrawn === undefined ? Math.min(convs.length, page.loaded || Infinity) * 100 : 300; }, dispatchEvent: () => undefined,
    get scrollTop() { return list.top; },
    set scrollTop(top) { list.top = Math.max(0, Math.min(top, list.scrollHeight - list.clientHeight));
      later(page.slowMs || 60, () => { if (!page.covered || page.helped) page.from = list.top / 100; }); if (page.onScroll) page.onScroll();
      if (page.loaded && list.top + list.clientHeight >= list.scrollHeight) later(700, () => { page.loaded += 10; }); } };
  page.list = list;
  page.from = 0;
  page.draws = [];
  const inList = () => (page.noList ? [] : convs).filter((c) => !c.unlisted).filter((_, i) => !page.windowed || (i >= Math.floor(page.from) && i < page.from + 3))
    // A tab Chrome has never drawn (page.undrawn): this many rows, too few to scroll, until the worker has it drawn.
    .slice(0, page.undrawn)
    // One that keeps every row it has loaded on the page, and loads ten more at its bottom (page.loaded: how many so far).
    .slice(0, page.loaded);
  const rows = () => inList().map((c) => {
    const item = node({}, { "[data-e2e-conversation-name]": [node({}, null, c.name)], "mws-conversation-snippet": [node({}, null, c.last)],
      "mws-group-avatar": c.group ? [node({})] : [],
      "[data-e2e-is-pinned]": c.pinned ? [node({ "data-e2e-is-pinned": "true" })] : [] });
    if (page.windowed || page.loaded) item.parentElement = list;
    // Read live: the list can give a row it has already drawn to another conversation.
    const link = node({ get "data-e2e-conversation"() { return c.attrId || c.cid; }, get href() { return "/web/conversations/" + c.cid; },
      get "data-e2e-is-unread"() { return String(!!c.unread); } });
    const act = (what) => () => {
      (page.acted ||= []).push(what + " " + c.cid);
      if (page.deaf) return; // pressed, and nothing came of it
      const pressed = c.cid; // a row given to another conversation meanwhile keeps nothing of this
      later(100, () => { const now = convs.find((one) => one.cid === pressed); now[what === "archive" ? "unlisted" : "unread"] = true; });
    };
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
      page.boxAt = page.now;
      if (!page.covered) navs.splice(navs.indexOf(entry), 1);
    } };
    return entry;
  };
  page.archive = []; // conversations in the Archived box, whose rows carry no id
  // It is fetched from his phone, behind a spinner, for a second at least. What the script uses of it, and no more.
  const fetchingBox = () => page.loading || page.now < page.boxAt + 1000;
  const archivedBox = () => drawHtml(`<mat-dialog-container><div>${fetchingBox() ? "<mat-progress-spinner></mat-progress-spinner>" : page.archive.map((c, i) =>
    `<div data-e2e-archived-conversation=""><span>${c.name}</span><span>${c.last}</span><button data-e2e-unarchive-button="" data-row="${i}"></button></div>`).join("")}
    <button class="primary-button action-button">Done</button></div></mat-dialog-container>`, (pressed) => {
    const row = pressed.getAttribute("data-row");
    if (row === null) { page.archiveOpen = false; return; }
    page.unarchived = page.archive[row].cid;
    if (!page.stuck) convs.push(page.archive[row]);
  });
  // Google's dialogs on the page, the notice (or another with its one button named page.dialogButton) first.
  const dialogs = () => [
    ...(page.dialogButton ? [drawHtml(NOTICE.replaceAll("Use here", page.dialogButton), () => { page.noticePressed = true; })] : []),
    ...(page.archiveOpen ? [archivedBox()] : []),
  ];
  const sent = []; // {cid, id, words} for each text the page sent
  const bubbles = () => (convs.find((c) => c.cid === page.drawn) || { ids: [] }).ids.map((id) => {
    if (id.startsWith("photo")) return Object.assign(node({ "msg-id": id, "is-outgoing": "false" }, { "*": [{ tagName: "MWS-IMAGE-MESSAGE-PART" }] }));
    if (id.startsWith("file")) return fileBubble(id);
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
    const lines = (page.lines || {})[id]; // the text's own element, when its line breaks matter
    return node({ "msg-id": id, "is-outgoing": "false" },
      { ".text-msg-content": lines ? [drawnLines(...lines)] : [],
        "mws-message-part-content, mws-image-message-part": [part],
        get "[data-e2e-message-reactions-menu]"() { return drawn({ click: () => page.openPicker(id) }); },
        get "[data-e2e-reply-to-message-button]"() { return drawn({ click: () => { if (!page.noQuotes) page.quoting = id; } }); },
        "[data-e2e-message-rcs]": [node({ "data-e2e-message-rcs": String(!id.startsWith("sms")) })],
        "[data-e2e-animated-emoji]": animated ? [node({})] : [],
        // a2878: a reaction whose badge aria-label names who reacted ("*"); a reply, with its quote ("reply").
        "[data-e2e-reply-header]": id.startsWith("reply") ? [quoteOf("Kim Lee", "the original line", "br", "and its second")] : [],
        "mws-text-message-part": [words], "[data-e2e-reaction]": id.endsWith("+") ? [drawBadge(true), drawBadge(false)] : id.endsWith("-") ? [drawBadge(true)] : id.endsWith("*") ? [drawBadge(false, "Reacted with 👍 by Kim Lee and Sam Ray")] : [], img: Array(id.startsWith("two") ? 2 : 1).fill(node({ src: "https://example.com/face.png" })) });
  });
  const outgoing = () => sent.filter((m) => m.cid === page.drawn).map(drawSent);
  const drawSent = (m) => (
    node({ "msg-id": m.id, "is-outgoing": "true" }, m.quoting
      ? { "[data-e2e-reply-header]": [quoteOf("You", "hi " + m.quoting)], "mws-text-message-part": [node({}, null, m.words)] }
      : /^\p{Extended_Pictographic}/u.test(m.words)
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
  { focus: () => { if (page.box === boxes[cid]) document.activeElement = boxes[cid]; }, contains: () => false,
    dispatchEvent: () => true })); // the Enter fall-back presses a key here; the mock box takes no notice of it
  Object.defineProperty(page, "box", { get: () => boxOf(page.drawn) });
  page.typesHimself = (words) => { page.box.focus(); page.box.textContent = words; };
  // A Send press, in the page itself (a2999): the box empties, then the words appear, first under a placeholder. It
  // happens once only -- the Enter fall-back, or his own later press after a fall-back, never sends the same text twice.
  const doSend = (words = page.box.textContent) => {
    if (page.sent) return;
    page.sent = true;
    const quoting = page.quoting;
    page.pressedQuoting = quoting; // what quote was on the reply when it was pressed (the press clears it)
    page.box.textContent = page.quoting = "";
    if (page.vanishes) return;
    sent.push({ cid: page.at, id: PLACEHOLDER, words, quoting });
    page.arrive = () => sent.push({ cid: page.at, id: "out" + sent.length, words, quoting });
    if (!page.stuckSending) later(600, page.arrive);
  };
  page.press = doSend; // his own press, in the tests that simulate it when Bento couldn't press in the page
  const button = { offsetParent: {}, get disabled() { return !page.box.textContent || !!page.unaware; },
    getBoundingClientRect: () => ({ left: 100, top: 200, width: 40, height: 40 }),
    click: () => { if (!page.ignorePress) doSend(); } }; // the content script's in-page Send press; ignored when the page drops it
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
      "mws-search-message-snippet,.text-msg-content": [r.lines ? drawnLines(...r.lines) : node({}, null, r.body)],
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
    body: { dispatchEvent: (e) => { if (e.key === "Escape") { page.escapes = (page.escapes || 0) + 1; closePicker(); } } }, documentElement: {}, addEventListener: (type, fn) => { if (type === "keydown") page.touch = () => fn({ isTrusted: true }); page.docListeners[type] = fn; }, hasFocus: () => focused, hidden: false,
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
      if (/mat-dialog-container|data-e2e-archived-conversation/.test(sel)) return dialogs().flatMap((drawn) => drawn.querySelectorAll(sel));
      if (sel.startsWith("mws-conversations-list mat-progress-spinner")) return page.fetching ? [node({})] : [];
      if (sel === "a[data-e2e-start-button]") return page.noWayOut ? [] : [{ click: () => { page.outs = (page.outs || 0) + 1; page.leave(); } }];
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
  page.document = document;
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
          if (m.type === "BENTO_MESSAGES_UNSENT") { page.unsentPushes.push(m.unsent); return; }
          if (m.type === "BENTO_ACCOUNT_STATE") return account === "hung" ? new Promise(() => undefined) : Promise.resolve(account);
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
  context.addEventListener = (type, fn) => { page.winListeners[type] = fn; }; // window-level, e.g. pagehide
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
    for (let i = 0; i < 15 && reply === undefined; i++) await page.run(10000); // a search through the list and the archive
    // Bring the reply out of the vm realm whole -- a nested value (e.g. the Send point) is a vm-realm object a
    // shallow spread would leave un-comparable across realms.
    return reply === undefined ? {} : JSON.parse(JSON.stringify(reply));
  };
  page.prepare = (draft) => ask({ type: "BENTO_PREPARE_MESSAGES", draft: { id: 7, ...draft } });
  page.apply = async (action) => ({ ...(await ask({ type: "BENTO_APPLY_ACTIONS", actions: [{ id: 1, ...action }] })).results[0] });
  page.show = (conversation) => ask({ type: "BENTO_SHOW_MESSAGES", conversation });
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

// A placed text reports it was pressed Send in the page itself (a2999); no Send point is handed to the background.
const READY = { ok: true, error: "", pressed: true };
const UNCONFIRMED = /; check Google Messages before trying again$/;

test("a text is put in the right conversation and pressed, and counts as sent once it shows up there", async () => {
  const page = await openPage(CONVS());
  assert.deepEqual(await page.prepare({ thread_id: "messages:b", body: "on my way" }), READY);
  assert.deepEqual([page.at, page.sent], ["b", true]); // placed and pressed in the page itself
  await page.run(2000);
  assert.deepEqual(page.outcomes, [[7, true, ""]]); // confirmed only by its real bubble showing up (not a placeholder)
});

test("the placed text is pressed Send in the page itself, not handed to the background (a2999)", async () => {
  const page = await openPage(CONVS());
  const reply = await page.prepare({ thread_id: "messages:b", body: "on my way" });
  assert.equal(reply.pressed, true);      // the content script pressed it
  assert.equal(reply.send, undefined);    // no Send point is handed out any more
  assert.equal(page.sent, true);          // the one enabled Send button was clicked (the hidden one is never chosen)
  assert.equal(page.box.textContent, ""); // pressing emptied the box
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

test("a text the page won't confirm sent is not confirmed, says why, and is told once", async () => {
  // After Bento presses Send in the page, only the bubble appearing proves it went. Each way that falls short is told
  // once. Words still sitting there untouched prove it never went, so they come back out and it counts as not sent;
  // anything else may have gone. ``setup`` arranges how the press lands (it happens inside prepare); ``after`` is him
  // moving on once it is placed.
  const cases = [
    // the Send button quietly ignored the click: the words stay, and it waits for his own press
    { setup: (p) => { p.ignorePress = true; }, why: /still waiting for you to press Send in Google Messages; not sent$/, maybe: undefined, left: "" },
    // pressed and the box emptied, but his phone is stuck and no bubble ever shows
    { setup: (p) => { p.stuckSending = true; }, why: /was still sending it/, maybe: "maybe sent", left: "" },
    // pressed and the box emptied, and nothing comes back at all
    { setup: (p) => { p.vanishes = true; }, why: /didn't show up/, maybe: "maybe sent", left: "" },
    // pressed, but he moved to another conversation before Bento saw it land
    { setup: (p) => { p.stuckSending = true; }, after: (p) => p.open("a"), why: /you left that conversation/, maybe: "maybe sent", left: "" },
  ];
  for (const { setup, after, why, maybe, left } of cases) {
    const page = await openPage(CONVS());
    if (setup) setup(page);
    await page.prepare({ thread_id: "messages:b", body: "on my way" });
    if (after) after(page);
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
  const page = await openPage(CONVS());
  page.vanishes = true; // the press leaves no new bubble; an old, identical one is all that is on the page
  assert.deepEqual(await page.prepare({ thread_id: "messages:a", body: "ok" }), READY);
  page.earlier = [{ cid: "a", id: "old1", words: "ok" }]; // scrolls into view while Bento waits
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
    // Reached, pressed in the page, and nothing was asked of the worker to draw the tab (a2999).
    assert.deepEqual([page.at, page.clicked, page.sent, page.draws], [to, [to], true, []]);
    await page.run(3000);
    assert.deepEqual([page.outcomes, page.list.top], [[[7, true, ""]], from]);
  }
});

test("a covered window can't be searched for a conversation, so the text is not sent and nothing is opened (a2999)", async () => {
  // Chrome loads no older conversations in a covered tab, and Bento never forces it to draw any more (no debugger).
  // So when the one wanted isn't already on screen, the list can't be searched to its end: the text is refused, never
  // sent to the wrong place, and nothing is opened. This once leaned on the worker's debugger screenshot (a2911).
  for (const page of [
    Object.assign(await openPage(MANY()), { windowed: true, covered: true }),
    Object.assign(await openPage(MANY()), { windowed: true, covered: true, undrawable: true }),
  ]) {
    assert.match((await page.prepare({ thread_id: "messages:k10", body: "hi" })).error, /couldn't look through all of Google Messages' list; not sent$/);
    assert.deepEqual([page.clicked, page.at, page.list.top, page.draws, page.sent], [[], "k0", 0, [], undefined]);
  }
});

test("a conversation that isn't in the list at all is looked for to its end, then refused, and the next text goes out (a2911)", async () => {
  const page = Object.assign(await openPage(MANY()), { windowed: true });
  assert.match((await page.prepare({ thread_id: "messages:gone", body: "hi" })).error, /no longer lists that conversation.*Type the number in Compose.*; not sent$/);
  assert.deepEqual([page.clicked, page.list.top, page.outcomes], [[], 0, []]);
  assert.deepEqual(await page.prepare({ thread_id: "messages:k1", body: "hi" }), READY);
});

test("a covered, undrawn list can't be searched for a reply, so it is refused rather than sent wrong (a2999)", async () => {
  // Was: the worker drew the tab so a short, undrawn list could be searched (a2916). With no debugger, a covered tab
  // that draws nothing is refused instead -- the one safe answer when the conversation can't be proven on screen.
  for (const undrawn of [0, 2]) { // no rows at all yet, or a few
    const page = Object.assign(await openPage(MANY()), { windowed: true, covered: true, undrawn });
    const reply = await page.prepare({ kind: "reply", thread_id: "messages:k10", body: "on my way" });
    assert.equal(reply.ok, false);
    assert.match(reply.error, /; not sent$/);
    assert.deepEqual([page.sent, page.draws], [undefined, []]);
  }
});

const GONE = { kind: "reply", thread_id: "messages:z", body: "on my way", conversation_name: "(330) 555-0123", conversation_snippet: "see you" };

test("a reply to a conversation Google no longer lists starts it again by its number, read back exactly (a2916)", async () => {
  const page = await withNumber({ name: "(330) 555-0123", unlisted: true });
  assert.deepEqual(await page.prepare(GONE), READY);
  assert.deepEqual([page.at, page.sent, page.started], ["n", true, 1]);
  page.press();
  await page.run(3000);
  assert.deepEqual(page.outcomes, [[7, true, ""]]);
  // Google holds that number under a contact's name (the owner's own, or any saved number): it still starts the chat
  // and sends, verified by the name Google shows (a2990).
  for (const conv of [{ name: "Kim Lee" }, { name: "You" }]) {
    const named = await withNumber(conv);
    assert.deepEqual(await named.prepare(GONE), READY, conv.name);
    assert.deepEqual([named.at, named.sent, named.started], ["n", true, 1], conv.name);
  }
  // A DIFFERENT bare number, or a group, for that number: nothing is typed.
  for (const conv of [{ name: "(330) 555-0199" }, { name: "(330) 555-0123", group: true }]) {
    const wrong = await withNumber(conv);
    assert.match((await wrong.prepare(GONE)).error, /; not sent$/);
    assert.deepEqual([wrong.pastes, wrong.at], [undefined, "new"]);
  }
  // A name is no number, and a text that is gone can't be quoted: nothing is opened.
  for (const [draft, why] of [[{ conversation_name: "Zoe" }, /doesn't know its phone number/], [{ reply_to_message_id: "messages:M1" }, /can't be quoted/]]) {
    const left = await withNumber({ name: "(330) 555-0123", unlisted: true });
    assert.match((await left.prepare({ ...GONE, ...draft })).error, why);
    assert.deepEqual([left.started, left.at, left.pastes], [undefined, "a", undefined]);
  }
});

test("a reply finds its conversation in Google's Archived list, however far down it comes back (a2916)", async () => {
  const zoe = { cid: "z", name: "Zoe", last: "see you", ids: ["z1"] };
  const page = Object.assign(await openPage(MANY()), { windowed: true, archive: [zoe] });
  page.touch(); // he was just in the tab; his Send still counts
  assert.deepEqual(await page.prepare({ ...GONE, conversation_name: "Zoe" }), READY);
  assert.deepEqual([page.unarchived, page.at, page.started], ["z", "z", undefined]);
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
    assert.deepEqual([page.at, page.sent, page.started], ["n", true, 1]);
    page.press();
    await page.run(3000);
    assert.deepEqual(page.outcomes, [[7, true, ""]]);
    assert.ok(!/555|0123/.test(JSON.stringify(page.diags)), "no number in what it logs");
  }
});

test("a text to a number Google shows under a name -- the owner's own, or any saved contact -- sends once (a2990)", async () => {
  // Google opens these under the name it holds for the number, never the number itself. Bento reached the chat by its
  // own "Send to <number>" click, so it trusts that and verifies the recipient the way Google shows it: by the name.
  for (const conv of [{ name: "You" }, { name: "Scott McCarty" }, { name: "Kim Lee" }, { name: "Kim Lee", ids: ["n1"] }]) {
    const page = await withNumber(conv);
    assert.deepEqual(await page.prepare(NUMBER), READY, conv.name);
    assert.deepEqual([page.at, page.sent, page.started], ["n", true, 1], conv.name);
    page.press();
    await page.run(3000);
    assert.deepEqual(page.outcomes, [[7, true, ""]], conv.name);
    assert.ok(!/555|0123/.test(JSON.stringify(page.diags)), "no number in what it logs");
  }
});

test("a number Google gives to anyone else gets nothing typed, and no chat is left open (a2911)", async () => {
  const cases = [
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

test("words of his own in the box are never touched, and only one text is in flight at a time", async () => {
  const page = await openPage(CONVS());
  page.box.textContent = "his own draft";
  assert.match((await page.prepare({ thread_id: "messages:b", body: "hi" })).error, /unsent text typed in Google Messages; not sent/);
  assert.deepEqual([page.clicked, page.box.textContent], [[], "his own draft"]);
  page.box.textContent = "";
  page.touch(); // he was just in that tab; pressing Send in Bento is still his wish
  page.stuckSending = true; // the first text is pressed, but its bubble never comes: it is still in flight
  assert.deepEqual(await page.prepare({ thread_id: "messages:b", body: "hi" }), READY);
  assert.match((await page.prepare({ thread_id: "messages:a", body: "second" })).error, /another text is still waiting/);
  assert.deepEqual([page.at, page.sent], ["b", true]);
});

test("trying again puts the words in once more, or finds them still there after a reload, and never doubles them", async () => {
  const page = await openPage(CONVS());
  const text = { thread_id: "messages:b", body: "on my way" };
  page.ignorePress = true; // the first press is dropped by the page
  await page.prepare(text);
  await page.run(9 * 60000); // it waits for his own press, then gives up: not sent, words taken back out
  page.ignorePress = false;
  assert.deepEqual(await page.prepare(text), READY); // trying again re-places and presses
  assert.equal(page.pastes, 2); // placed once per try, never doubled
  await page.run(2000);
  assert.deepEqual(page.outcomes.map(([, ok]) => ok), [false, true]);
  const reloaded = await openPage(CONVS());
  reloaded.typesHimself("on my way"); // left by a copy of this script that is gone
  assert.deepEqual([await reloaded.prepare({ ...text, thread_id: "messages:a" }), reloaded.pastes], [READY, undefined]);
});

test("a page that won't take the paste gets the words typed once instead, then pressed", async () => {
  const page = await openPage(CONVS());
  page.noPaste = true;
  assert.deepEqual(await page.prepare({ thread_id: "messages:a", body: "hello" }), READY);
  assert.deepEqual([page.pastes, page.sent], [undefined, true]); // typed in, not pasted, then pressed in the page
  await page.run(2000);
  assert.deepEqual(page.outcomes, [[7, true, ""]]);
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
  assert.match(await page.show("gone"), /no longer lists/);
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

test("unarchive presses only the Archived box's own button, never the switched-off notice's 'Use here' (a3001)", async () => {
  const shared = "mat-dialog-container button.primary-button.action-button";
  assert.equal(drawHtml(NOTICE).querySelector(shared).getAttribute("aria-label"), "Use here", "the classes alone can't tell them apart");
  const back = { action: "unarchive", messages_thread_id: "z", conversation_name: "Zoe", conversation_snippet: "see you" };
  const attempt = async (more) => {
    const page = Object.assign(await openPage(CONVS()), { dialogButton: "Use here" }, more);
    const result = await page.apply(back);
    assert.equal(page.noticePressed, undefined, "the live session stays where it is");
    assert.ok(!page.archiveOpen, "the box is closed again");
    return { page, result };
  };
  const zoe = { cid: "z", name: "Zoe", last: "see you", ids: [] };
  const found = await attempt({ archive: [zoe] });
  assert.deepEqual([found.result.ok, found.page.unarchived], [true, "z"]);
  assert.match((await attempt({ archive: [] })).result.error, /isn't in Google Messages' archive/);
  assert.equal((await attempt({ archive: [zoe], loading: true })).result.retry, true);
  // The box never opens, and the notice is the only dialog there is: it isn't taken for an empty archive either.
  const shut = await attempt({ archive: [zoe], menuStuck: true });
  assert.deepEqual([shut.result.ok, shut.result.retry, shut.result.error], [false, true, "waiting: Google Messages' Archived box didn't open"]);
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

test("a text keeps the line breaks the page draws, however it draws them (a2905)", async () => {
  const page = await openPage([{ cid: "a", name: "Alex", last: "hi", ids: ["m1", "m2", "m3", "m4"] }]);
  page.lines = {
    m1: ["Dinner at seven.", "br", "Bring a chair", "br", "br", "See you"],
    m2: [["first"], ["second"]],
    m3: ["2:34 PM", "br", "is when it leaves"], // begins with a time, but is no time label
    m4: ["2:34 PM", "br", "2:34 PM"], // a doubled time label is one still
  };
  page.batches.length = 0; // what it read while opening, before these were drawn
  page.sync();
  await page.run(1000);
  const texts = page.batches.filter((m) => m.source_message_id[0] === "M");
  assert.deepEqual(texts.map((m) => m.body_text),
    ["Dinner at seven.\nBring a chair\n\nSee you", "first\nsecond", "2:34 PM\nis when it leaves"]);
  assert.deepEqual([texts[0].subject, texts[0].snippet], ["Dinner at seven.", "Dinner at seven. Bring a chair See you"]);
});

test("a text found by a phrase search keeps its line breaks, so it can't flatten the stored one (a2905)", async () => {
  const page = await openPage(CONVS());
  page.search.results = [{ cid: "a", name: "Alex", body: "the old thingwe discussed", lines: ["the old thing", "br", "we discussed"], id: "hist1" }];
  const r = await page.searchFor("old thing");
  assert.deepEqual([...r.rows].map((row) => row.body_text), ["the old thing\nwe discussed"]);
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

test("a file is stored under its name with its size, and its Download button is left alone (a2982)", async () => {
  const page = await openPage([{ cid: "a", name: "Alex", last: "hi", ids: ["m1", "file1"] }]);
  page.sync();
  await page.run(1000);
  const [text, file] = JSON.parse(JSON.stringify(page.batches.filter((m) => m.source_message_id[0] === "M")));
  assert.equal(text.files, undefined);
  assert.equal(file.body_text, "[File: plan, v2.txt]");
  assert.deepEqual(file.files, [{ id: file.source_message_id + "_0", name: "plan, v2.txt", mime: "", size: 53, url: "file1#0" }]);
  assert.equal(Math.floor(file.ts) - Math.floor(text.ts), 120); // its own time, not that of the text above it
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
  assert.equal(text.reply_to, "the original line", "the text's first line, without who wrote it");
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
  assert.deepEqual([await page.prepare(draft), page.pressedQuoting], [READY, "a1"]); // quoted a1, then pressed in the page
  await page.run(2000);
  assert.deepEqual(page.outcomes, [[7, true, ""]]);
  page.noQuotes = true;
  assert.match((await page.prepare(draft)).error, /couldn't quote that text .* not sent$/);
  assert.match((await page.prepare({ ...draft, reply_to_message_id: bubble("a", "gone") })).error, /not sent$/);
  page.quoting = "a2"; // a quote Scott left open is his unfinished text
  assert.match((await page.prepare({ thread_id: "messages:a", body: "hi" })).error, /unsent text typed/);
  assert.equal(page.box.textContent, "");
});

test("a reply sent from Bento comes back with the quote Google Messages shows on it (a2945)", async () => {
  const page = await openPage(CONVS());
  const draft = { thread_id: "messages:a", body: "yes", reply_to_message_id: "messages:" + bubble("a", "a1") };
  assert.deepEqual([await page.prepare(draft), page.pressedQuoting], [READY, "a1"]);
  await page.run(2000);
  page.sync();
  await page.run(1000);
  const sent = page.batches.filter((m) => m.body_text === "yes" && m.source_message_id[0] === "M");
  assert.deepEqual(sent.map((m) => m.reply_to), ["hi a1"]);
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

test("a reaction, or Open in Google Messages, reaches a conversation the list hasn't drawn (a2916)", async () => {
  const page = Object.assign(await openPage(MANY()), { windowed: true });
  assert.equal((await page.react({ thread_id: "messages:k10", source_message_id: bubble("k10", "b10"), emoji: "👍" })).ok, true);
  assert.deepEqual([page.his.b10, page.list.top], ["👍", 0]);
  assert.match((await page.react({ thread_id: "messages:gone", source_message_id: "x", emoji: "👍" })).error, /no longer lists/);
  const shown = Object.assign(await openPage(MANY()), { windowed: true });
  assert.deepEqual([await shown.show("k10"), shown.at], [true, "k10"]);
  assert.match(await shown.show("gone"), /no longer lists/);
  assert.equal(shown.at, "k10");
  const dark = Object.assign(await openPage(MANY()), { windowed: true, covered: true, undrawable: true });
  const held = await dark.react({ thread_id: "messages:k10", source_message_id: bubble("k10", "b10"), emoji: "👍" });
  assert.deepEqual([held.ok, held.retry, dark.clicked], [false, true, []]);
});

test("archive, unread and read reach a conversation far down the list and are done only once it shows (a2916)", async () => {
  for (const action of ["archive", "trash", "unread", "read"]) {
    const convs = MANY();
    if (action === "read") convs[10].unread = true;
    const page = Object.assign(await openPage(convs), { windowed: true, rowControls: "menu" });
    assert.deepEqual(await page.apply({ action, messages_thread_id: "k10" }), { id: 1, ok: true, error: "" }, action);
    assert.deepEqual([!!convs[10].unlisted, !!convs[10].unread, page.list.top], [action === "archive" || action === "trash", action === "unread", 0]);
  }
});

test("an action Google Messages didn't make is never reported done (a2916)", async () => {
  // Pressed, and nothing came of it.
  for (const action of ["archive", "unread"]) {
    const deaf = Object.assign(await openPage(CONVS()), { rowControls: "menu", deaf: true });
    const result = await deaf.apply({ action, messages_thread_id: "a" });
    assert.deepEqual([result.ok, !!result.retry, result.error], [false, false, "Google Messages didn't make the change"], action);
    // Where Chrome won't draw the tab, its list can't say either way: held.
    const dark = Object.assign(await openPage(CONVS()), { rowControls: "menu", deaf: true, covered: true, undrawable: true });
    assert.deepEqual([(await dark.apply({ action, messages_thread_id: "a" })).retry, dark.acted.length], [true, 1], action);
  }
  for (const action of ["archive", "unread", "read"]) {
    // Searched to the end without it: out of the inbox as an archive wants, but nothing was marked.
    const gone = await (await openPage(MANY())).apply({ action, messages_thread_id: "gone" });
    assert.deepEqual([gone.ok, !!gone.noop, !!gone.not_applied], [action !== "unread", action === "archive", action === "read"], action);
    if (action === "unread") assert.match(gone.error, /no longer lists/);
    if (action === "read") assert.match(gone.error, /^not applied at source: /); // settled, but never as if it were cleared
    // The search couldn't finish: that says nothing about the conversation.
    for (const state of [{ fetching: true }, { covered: true, undrawable: true }, { covered: true, undrawn: 2, undrawable: true }]) {
      const unsure = await Object.assign(await openPage(MANY()), { windowed: true, ...state }).apply({ action, messages_thread_id: state.fetching ? "older" : "k10" });
      assert.deepEqual([unsure.ok, unsure.retry], [false, true], action);
      assert.match(unsure.error, /^waiting: Bento couldn't look through all/);
    }
  }
});

test("a list that leaves the page, or is drawn only at the last moment, is never taken as searched to its end (a2916)", async () => {
  const gone = Object.assign(await openPage(MANY()), { windowed: true });
  gone.later(1500, () => { gone.noList = true; });
  const undrawn = Object.assign(await openPage(MANY()), { windowed: true, covered: true, undrawable: true });
  undrawn.onScroll = () => { if (undrawn.list.top >= 700) undrawn.later(3500, () => { undrawn.covered = false; }); }; // he brings the tab forward
  for (const page of [gone, undrawn]) {
    const result = await page.apply({ action: "archive", messages_thread_id: "k10" });
    assert.deepEqual([result.ok, result.retry, page.acted], [false, true, undefined]);
  }
});

// A list too long for one search: each conversation takes a while to be drawn. ``n`` of them.
const longList = async (n) => {
  const convs = Array.from({ length: n }, (_, i) => ({ cid: "k" + i, name: "Person " + i, last: "hi b" + i, ids: ["b" + i] }));
  const page = Object.assign(await openPage(convs), { windowed: true, rowControls: "menu", slowMs: 900 });
  return { page, convs, archive: (cid) => page.apply({ action: "archive", messages_thread_id: cid }) };
};
const NOT_YET = /^waiting: Bento couldn't look through all/;

test("a search of a very long list goes on where the last one ran out of time, and reaches its end (a2923)", async () => {
  const { page, convs, archive } = await longList(300);
  const tries = async (cid) => {
    for (let n = 1; n < 20; n++) {
      const result = await archive(cid);
      if (!result.retry) return [n, result];
      assert.match(result.error, NOT_YET);
      assert.equal(page.list.top, 0, "the list goes back between two searches");
    }
    return [20, {}];
  };
  const [far, found] = await tries("k290");
  assert.deepEqual([far > 1 && far < 12, found.ok, convs[290].unlisted], [true, true, true]);
  // One that isn't there at all is only said to be gone after the whole list, in as many goes.
  const [end, gone] = await tries("gone");
  assert.deepEqual([end > 1 && end < 12, gone.ok, gone.noop], [true, true, true]);
});

test("a list that keeps all its rows on the page is searched past those, however many are there already (a2923)", async () => {
  const { page, archive } = await longList(300);
  Object.assign(page, { windowed: false, loaded: 150 });
  let result = await archive("k290");
  for (let n = 0; n < 12 && result.retry; n++) result = await archive("k290");
  assert.deepEqual([result.ok, !!result.noop, page.acted], [true, false, ["archive k290"]]);
  result = await archive("gone");
  for (let n = 0; n < 12 && result.retry; n++) result = await archive("gone");
  assert.deepEqual([result.ok, result.noop], [true, true]);
});

test("a conversation a new text brings to the top between two searches is found there (a2923)", async () => {
  const { page, convs, archive } = await longList(300);
  assert.match((await archive("k280")).error, NOT_YET);
  // Ten others get a text after it does, so it stands out of sight of the very top.
  const up = (i) => { const [c] = convs.splice(convs.findIndex((one) => one.cid === "k" + i), 1); c.last = "new " + i; convs.unshift(c); };
  [280, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].forEach(up);
  assert.deepEqual([(await archive("k280")).ok, page.acted], [true, ["archive k280"]]);
});

test("a pinned conversation at the top is no sign that nothing above it moved (a2923)", async () => {
  const { page, convs, archive } = await longList(300);
  [0, 1, 2].forEach((i) => { convs[i].pinned = true; });
  assert.match((await archive("k280")).error, NOT_YET);
  const [c] = convs.splice(280, 1);
  convs.splice(3, 0, Object.assign(c, { last: "new" }));
  assert.deepEqual([(await archive("k280")).ok, page.acted], [true, ["archive k280"]]);
});

test("conversations that leave the list between two searches hide none of the rest from the next (a2923)", async () => {
  const { page, convs, archive } = await longList(300);
  assert.match((await archive("k160")).error, NOT_YET);
  convs.splice(5, 60); // the place it had got to is now far past where it stopped looking
  let result = await archive("k160");
  for (let n = 0; n < 10 && result.retry; n++) result = await archive("k160");
  assert.deepEqual([result.ok, !!result.noop, page.acted], [true, false, ["archive k160"]]);
});

test("a phrase search and an action never share the list (a2916)", async () => {
  const page = Object.assign(await openPage(MANY()), { windowed: true, rowControls: "menu" });
  const archive = page.tell(ACTIONS("archive", "k10"));
  const search = page.tell({ type: "BENTO_SEARCH", query: "hello" });
  await page.run(1000);
  assert.equal(page.search.typed, "", "the search waits");
  await page.run(60000);
  assert.deepEqual([archive.reply.results[0].ok, page.search.typed, !!search.reply], [true, '"hello"', true]);
});

test("archive: a row that only scrolled out of sight is no proof (a2916)", async () => {
  const page = Object.assign(await openPage(MANY()), { windowed: true, rowControls: "menu", deaf: true });
  page.later(1000, () => { page.list.scrollTop = 800; });
  const result = await page.apply({ action: "archive", messages_thread_id: "k1" });
  assert.deepEqual([result.ok, page.acted], [false, ["archive k1"]]);
});

test("unarchive: a short latest text is matched whole, and one already back in the list is done (a2916)", async () => {
  const page = Object.assign(await openPage(MANY()), { windowed: true, archive: [{ cid: "y", name: "Zoe", last: "Looking forward to it", ids: [] }] });
  const back = { action: "unarchive", messages_thread_id: "z", conversation_name: "Zoe", conversation_snippet: "ok" };
  assert.deepEqual([(await page.apply(back)).ok, page.unarchived], [false, undefined]);
  // Put back by an earlier try whose proof was missed: far down the list, and no longer in the archive.
  assert.equal((await page.apply({ ...back, messages_thread_id: "k10" })).ok, true);
  assert.equal(page.unarchived, undefined);
});

test("a reply never leaves the conversation he began typing in while Bento looked for the other (a2916)", async () => {
  for (const draft of [{ thread_id: "messages:k10" }, GONE]) {
    const page = Object.assign(await openPage(MANY()), { windowed: true });
    page.later(1200, () => page.typesHimself("half a line"));
    assert.match((await page.prepare({ body: "hi", ...draft })).error, /unsent text typed.*; not sent$/);
    assert.deepEqual([page.at, page.outs, page.box.textContent], ["k0", undefined, "half a line"]);
  }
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
    assert.equal((await page.apply({ action: "unread", messages_thread_id: "a" })).ok, true);
    assert.equal((await page.apply({ action: "archive", messages_thread_id: "a" })).ok, true);
    assert.deepEqual(page.acted, ["archive b", "unread a", "archive a"]);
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
  assert.deepEqual([page.at, page.sent], ["d", true]);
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
  const page = Object.assign(await openPage(CONVS()), { stuckSending: true });
  await page.prepare({ thread_id: "messages:b", body: "on my way" }); // pressed; the bubble lingers as a placeholder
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
  // The page dropped the Send press (ignorePress) so the words stay; then they won't delete (stuckWords), so Bento
  // can't prove the text never went -- it is maybe-sent, not unsent.
  const page = Object.assign(await openPage(CONVS()), { ignorePress: true, stuckWords: true });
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

test("a page that breaks while a text is in flight is reported once, and the next text gets its turn", async () => {
  const page = Object.assign(await openPage(CONVS()), { stuckSending: true });
  await page.prepare({ thread_id: "messages:b", body: "hi" }); // pressed; bubble not shown yet
  page.broken = "mws-message-wrapper"; // the page falls apart while Bento watches for it to land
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

test("the liveness ping reports a live Messages tab as active (a2981)", async () => {
  const page = await openPage(CONVS());
  const { reply } = page.tell({ type: "BENTO_PING" });
  assert.deepEqual([reply.ok, reply.source, reply.active], [true, "messages", true]);
});

test("the switched-off check looks for what Google's recorded notice really holds (a2997)", () => {
  let from = 0;
  for (const part of NOTICE_BUTTON.split(" ")) { // each step of the selector, outermost first
    const [, tag, hook] = part.match(/^([a-z-]+)(?:\[([a-z0-9-]+)\])?$/);
    const found = NOTICE.slice(from).match(new RegExp(`<${tag}(?=[\\s>])[^>]*${hook ? `\\s${hook}[=\\s>]` : ""}[^>]*>`));
    assert.ok(found, part + " is in the notice");
    from += found.index + found[0].length;
  }
  assert.match(NOTICE.slice(0, from), /aria-label="Use here">$/);
});

test("the liveness ping reports a tab Google has switched off as NOT active, so the worker skips it (a2981, a2997)", async () => {
  const page = await openPage(CONVS());
  page.dialogButton = "Use here"; // the notice is up, and the list is still drawn behind it
  const { reply } = page.tell({ type: "BENTO_PING" });
  assert.deepEqual([reply.ok, reply.active], [true, false]);
});

test("another Google dialog, or a text that says 'use here', leaves the live tab active (a2997)", async () => {
  const page = await openPage(CONVS());
  page.dialogButton = "Delete";
  assert.equal(page.tell({ type: "BENTO_PING" }).reply.active, true);
  page.dialogButton = "";
  const link = { getAttribute: () => null, textContent: "Kim there's a charger you can use here 2:34 PM" };
  page.document.body.querySelectorAll = () => [link]; // a conversation in the list, whatever is asked of the page
  assert.equal(page.tell({ type: "BENTO_PING" }).reply.active, true);
});

test("the Messages content script reports an unsent text at check-in, on visibility change and on pagehide (a2981)", async () => {
  const page = await openPage(CONVS());
  // Check-in: the liveness ping carries the flag. Nothing typed -> no draft; a half-typed message -> a draft.
  assert.equal(page.tell({ type: "BENTO_PING" }).reply.unsent, false);
  page.box.textContent = "half a message he hasn't sent";
  assert.equal(page.tell({ type: "BENTO_PING" }).reply.unsent, true);

  // When the tab's visibility changes and as the page goes away, it pushes the flag -- the worker's only word on a
  // tab once Chrome has discarded it.
  page.docListeners.visibilitychange();
  page.winListeners.pagehide();
  assert.deepEqual(page.unsentPushes, [true, true], "both the visibility change and the pagehide report the draft");

  // With the box cleared, the same events report no draft, so a later reload of the sleeping tab is safe.
  page.box.textContent = "";
  page.unsentPushes = [];
  page.docListeners.visibilitychange();
  page.winListeners.pagehide();
  assert.deepEqual(page.unsentPushes, [false, false]);
});
