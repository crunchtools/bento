"use strict";

// The real LinkedIn scripts (observer, reader, actions) together on a simulated messaging page: the structure is
// the live page's, read on 2026-12-30, and the data has the shapes its own requests return. The clock is the test's.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = (name) => fs.readFileSync(path.join(__dirname, "../../extension/chrome", name), "utf8");
// The content script's browser wiring is skipped under node (no window), so requiring it here yields only the
// pure helpers -- used to check an attachment's media id independently of the page's own copy (S14).
const { mediaId: liMediaId } = require("../../extension/chrome/linkedin-content.js");
const START = Date.UTC(2026, 11, 30, 15, 0, 0);
const ME = "ACoAAself";
const PAGE = 20; // messages LinkedIn gives at a time
const MARKS = "bentoLinkedinSpans";

// ---- Just enough of a page ----------------------------------------------------------------------------------
function matches(el, selector) {
  return selector.split(",").some((one) => {
    const steps = one.trim().split(/\s+(?![^[]*\])/);
    const fits = (node, step) => (step.match(/^[a-z]+|\.[\w-]+|\[[^\]]+\]/gi) || []).every((bit) => {
      if (bit[0] === ".") return node.classList.contains(bit.slice(1));
      if (bit[0] !== "[") return node.tag === bit;
      const [, name, op, value] = bit.match(/^\[([\w-]+)(?:(\*?=)["']([^"']*)["'])?\]$/);
      const has = name === "class" ? node.cls : node.attrs[name];
      return has !== undefined && (!op || (op === "=" ? has === value : has.includes(value)));
    });
    if (!fits(el, steps.pop())) return false;
    let up = el.parent;
    while (steps.length) {
      while (up && !fits(up, steps[steps.length - 1])) up = up.parent;
      if (!up) return false;
      steps.pop();
      up = up.parent;
    }
    return true;
  });
}

class El {
  constructor(spec, attrs = {}, kids = [], on = {}) {
    const [tag, ...classes] = spec.split(".");
    Object.assign(this, { tag, cls: classes.join(" "), attrs, on, own: "", kids: [], parent: null, isConnected: true });
    this.classList = { contains: (c) => this.cls.split(" ").includes(c) };
    [].concat(kids).forEach((k) => (typeof k === "string" ? (this.own += k) : this.add(k)));
  }
  add(k) { k.parent = this; this.kids.push(k); return k; }
  get textContent() { return this.own + this.kids.map((k) => k.textContent).join(" "); }
  // Words on several lines are drawn a paragraph to a line, an empty one holding a <br>, as Chrome does in LinkedIn's box.
  get childNodes() {
    return this.own.split("\n").map((line) => ({ tagName: "P", childNodes: [line ? { textContent: line } : { tagName: "BR" }] })).concat(this.kids);
  }
  get offsetParent() { return this.attrs.hidden ? null : {}; }
  get disabled() { return !!this.attrs.disabled; }
  getAttribute(n) { return n === "class" ? this.cls : this.attrs[n] ?? null; }
  matches(s) { return matches(this, s); }
  contains(o) { return o === this || this.kids.some((k) => k.contains(o)); }
  closest(s) { return matches(this, s) ? this : this.parent && this.parent.closest(s); }
  querySelectorAll(s) { return this.kids.flatMap((k) => (matches(k, s) ? [k] : []).concat(k.querySelectorAll(s))); }
  querySelector(s) { return this.querySelectorAll(s)[0] || null; }
  click() { if (this.on.click) this.on.click(); }
  get parentElement() { return this.parent; }
  get tagName() { return this.tag.toUpperCase(); }
  focus() { if (this.on.focus) this.on.focus(); }
  requestSubmit() { this.on.submit?.(); }
  dispatchEvent(e) { return this.on[e.type] ? this.on[e.type](e) !== false : true; }
}

const person = (id, name) => ({ hostIdentityUrn: "urn:li:fsd_profile:" + id, participantType: { member: { distance: id === ME ? "SELF" : "DISTANCE_1",
  firstName: { text: name.split(" ")[0] }, lastName: { text: name.split(" ").slice(1).join(" ") } } } });
const convUrn = (cid) => `urn:li:msg_conversation:(urn:li:fsd_profile:${ME},${cid})`;
const message = (cid, id, from, body, at, more) => ({ entityUrn: `urn:li:msg_message:(urn:li:fsd_profile:${ME},2-${id})`,
  body: { text: body }, deliveredAt: at, sender: { hostIdentityUrn: "urn:li:fsd_profile:" + from }, conversation: { entityUrn: convUrn(cid) },
  reactionSummaries: [], ...more });

const PEOPLE = { ann: "Ann Archer", bob: "Bob Baker", cat: "Cat Cole" };

function conversation(cid, who, last, more) {
  return { entityUrn: convUrn(cid), unreadCount: 0, read: true, groupChat: who.length > 1, categories: ["INBOX", "PRIMARY_INBOX"],
    conversationParticipants: [person(ME, "Owen Keller"), ...who.map((w) => person(w, PEOPLE[w]))], messages: { elements: [last] }, ...more };
}

// Opens the page on 2-ann==. ``quirks`` turns on ways the real one can differ.
async function openPage(quirks = {}) {
  const at = (min) => START - min * 60000;
  const threads = {
    "2-ann==": [message("2-ann==", "a1", "ann", "Hello there", at(300)), message("2-ann==", "a2", ME, "Hi Ann", at(299))],
    "2-bob==": [message("2-bob==", "b1", "bob", "Older note", at(900)), message("2-bob==", "b2", "bob", "Lunch?", at(200))],
    "2-cat==": [message("2-cat==", "c1", "cat", "Are you free", at(100))]
  };
  const convs = {
    "2-ann==": conversation("2-ann==", ["ann"], threads["2-ann=="][1]),
    "2-bob==": conversation("2-bob==", ["bob"], threads["2-bob=="][1]),
    "2-cat==": conversation("2-cat==", ["cat"], threads["2-cat=="][0], { unreadCount: 1, read: false })
  };
  if (quirks.unknown) delete convs[quirks.unknown].conversationParticipants;
  const page = { threads, convs, now: START, timers: [], sent: [], diags: [], truths: [], places: [], store: {}, listeners: [], heard: [], opened: [],
    archived: {}, muted: {}, deleted: [], drafts: 0, focused: false, reactions: {}, reactors: {}, touch: () => undefined, rowText: {}, slow: {}, unlisted: {}, long: {}, lookback: 0, online: true };
  const location = { pathname: "/messaging/thread/2-ann==/", host: "www.linkedin.com", hostname: "www.linkedin.com", origin: "https://www.linkedin.com" };
  const at_ = () => location.pathname.split("/")[3] || "";
  const later = (ms, fn) => page.timers.push({ at: page.now + ms, fn });

  // -- drawing: the page is redrawn from its state whenever it is looked at
  const el = (spec, attrs, kids, on) => new El(spec, attrs, kids, on);
  page.box = el("div.msg-form__contenteditable", { contenteditable: "true", role: "textbox" });
  page.box.on = { focus: () => { page.active = quirks.focusStolen ? null : page.box; }, keydown: (e) => { if (e.key !== "Enter" || quirks.enter === "dead" || quirks.button) return true; post(); return false; } };
  const form = el("form.msg-form", {}, [page.box], { submit: () => { page.submits = (page.submits || 0) + 1; post(); } });
  const quoteBar = form.add(el("div.quote"));
  if (quirks.button) form.add(el("button.msg-form__send-button", {}, ["Send"], { click: () => post() }));
  function post() {
    const words = page.box.own;
    const to = page.compose;
    const cid = to ? to.cid || "2-new==" : at_();
    if (!words || quirks.enter === "ignored") return;
    if (!quirks.lateClear) page.box.own = quoteBar.own = "";
    if (quirks.offline) return;
    const id = "s" + ++page.drafts;
    const made = message(cid, id, ME, words, page.now);
    page.posted = (page.posted || []).concat({ cid, words, quoted: page.quoted, ...(to ? { to: to.name } : {}) });
    if (to) later(300, () => { page.compose = null; Object.assign(location, { pathname: "/messaging/thread/" + cid + "/", search: "" }); });
    if (!quirks.undrawn) (threads[cid] = threads[cid] || []).push(made);
    later(quirks.lateClear || 600, () => { if (quirks.lateClear) page.box.own = quoteBar.own = ""; if (quirks.silent) return;
      // Live (a2934): the answer gives a time 270 ms or so later than the page's stream, which names the message next.
      emit("created", { value: { ...made, sender: undefined, deliveredAt: made.deliveredAt + 270 } });
      if (page.realtime) page.realtime.progress("data: " + JSON.stringify({ result: made }) + "\n"); });
  }
  // Another chat open on the same page, as LinkedIn's floating Messaging window does it: the same parts under the
  // same class names. Anything typed or pressed in it is a message or a change to the wrong person.
  const floatBox = el("div.msg-form__contenteditable", { contenteditable: "true", role: "textbox" });
  page.floatBox = floatBox;
  const wrong = (what) => () => { (page.wrong = page.wrong || []).push(what); };
  const floating = ({ cid, cls, blank }) => el("div" + cls, { role: "dialog" }, [
    ...(blank ? [] : [Object.assign(el("div.msg-s-message-list", {}, threads[cid].map(bubble)), { on: { scroll: wrong("scroll") } }),
      el("button.msg-thread-actions__control", { "aria-expanded": "false" }, [], { click: wrong("menu") }),
      el("div.msg-thread-actions__dropdown-option", { role: "button" }, ["Archive"], { click: wrong("Archive") })]),
    el("form.msg-form", {}, [floatBox, el("button.msg-form__send-button", {}, ["Send"], { click: wrong("Send") })], { submit: wrong("submit") }),
    el("button", {}, ["👍"], { click: wrong("emoji") }), "delete", el("button", {}, ["Dismiss"], { click: wrong("Dismiss") })]);
  Object.assign(floatBox.on, { focus: () => { page.active = floatBox; }, keydown: wrong("Enter") });
  const bubble = (m) => {
    const id = m.entityUrn;
    const his = page.reactions[id] || []; // the emoji he has reacted with; several, as Slack and LinkedIn allow
    const item = el("div." + ["msg-s-event-listitem"].concat(m.sender.hostIdentityUrn.endsWith(ME) ? [] : "msg-s-event-listitem--other").join("."),
      { "data-event-urn": id }, [el("p.msg-s-event-listitem__body", {}, [m.body.text])], { mouseover: () => { page.hovered = id; } });
    if (m.card) item.add(postCard(m.card));
    // S14: attachment images drawn in the bubble, and (opt-in) a sender avatar in the profile-link block,
    // which the reader must leave out. Both live on LinkedIn's media CDN; only the attachment is captured.
    // ``.src`` is set as a real property because Bento.photoSrc reads img.src, not the attribute.
    (m.images || []).forEach((src) => { const img = el("img.msg-s-event-listitem__image"); img.src = src; item.add(img); });
    if (m.avatar) { const img = el("img"); img.src = m.avatar; item.add(el("a.msg-s-event-listitem__link", {}, [img])); }
    const li = el("li", {}, [item]);
    const toggle = (emoji) => () => {
      if (quirks.undone) later(3000, () => { page.reactions[id] = []; });
      if (quirks.noReact) return;
      const have = page.reactions[id] || (page.reactions[id] = []);
      const at = have.indexOf(emoji);
      if (at >= 0) have.splice(at, 1); else have.push(emoji); // toggle this one alone; the others stay
    };
    // Others' reaction seeded for a read-only test (a2878): { emoji, names, mine? }. The pill names the
    // reactors in the button's accessible name, exactly as LinkedIn draws it; nothing here is clicked.
    const seeded = page.reactors[id];
    const pill = (emoji, names, mine) => el("li.x__pill-container", {}, [
      el("button.x__pill" + (mine ? ".x__pill--viewer-reacted" : ""), names.length ? { "aria-label": emoji + " " + names.join(", ") } : {},
        [emoji + " " + (names.length || 1)], { click: toggle(emoji) })]);
    const pills = his.map((emoji) => pill(emoji, [], true)); // one pill per reaction of his
    if (seeded && !his.length) pills.push(pill(seeded.emoji, seeded.names || [], !!seeded.mine));
    if (pills.length) li.add(el("ul.msg-reactions-reaction-summary-presenter__container", {}, pills));
    if (page.hovered === id) {
      li.add(el("button", {}, ["👏"], { click: toggle("👏") }));
      li.add(el("button.msg-reactions__entry-point", { "aria-label": "Open Emoji Keyboard", "aria-controls": "reaction-keyboard", "aria-expanded": String(page.keyboardOn === id) }, [], { click: () => {
        page.keyboardOn = page.keyboardOn === id ? "" : id;
        if (page.keyboardOn) page.reactWith = toggle;
      } }));
      li.add(el("button.msg-s-event-listitem__hover-action-button", { "aria-label": "Reply to Ann" }, [], { click: () => { page.quoted = m.body.text; quoteBar.own = m.body.text; } }));
    }
    return li;
  };
  // A shared post as LinkedIn draws it (live, 2026-12-31): the author's name twice, once for screen readers only.
  const postCard = ({ author, words, id }) => {
    const actor = "update-components-actor__";
    const twice = (s) => el("span", {}, [el("span", {}, [s]), el("span.visually-hidden", {}, [s])]);
    return el("div.msg-content-preview", {}, [
      el("a." + actor + "meta-link", { href: "https://www.linkedin.com/in/x" }, [
        el("span." + actor + "title", {}, [el("span." + actor + "single-line-truncate", {}, [twice(author)])]),
        el("span." + actor + "supplementary-actor-info", {}, ["• 2nd"]), el("span." + actor + "description", {}, [twice("Head of Headlines")])]),
      el("a.update-components-mini-update-v2__link-to-details-page", { href: "/feed/update/urn:li:activity:" + id + "/" }, [
        el("div.update-components-text.update-components-update-v2__commentary", {}, [el("span.break-words", {}, [el("span", {}, [words])])])]),
      el("button.feed-shared-inline-show-more-text__see-more-less-toggle", {}, ["…see more"])]);
  };
  const row = (cid) => {
    const list = threads[cid];
    const last = list[list.length - 1];
    const name = page.rowText[cid]?.name || (convs[cid].conversationParticipants || []).slice(1).map((p) => p.participantType.member.firstName.text + " " + p.participantType.member.lastName.text).join(", ");
    const shown = page.rowText[cid] || {};
    const card = "msg-conversation-card__";
    return el("li.msg-conversation-listitem", {}, [el("div.msg-conversation-listitem__link", {}, [
      el("h3." + card + "participant-names", {}, [name]), el("p." + card + "message-snippet", {}, [shown.snippet || last.body.text]),
      el("time." + card + "time-stamp", {}, [shown.time || "Dec 29"]), ...(shown.pill ? [el("span." + card + "pill", {}, [shown.pill])] : []),
      ...(shown.unread ? [el("span." + card + "unread-count", {}, ["1"])] : [])], { click: () => go(cid) }),
      // Every row has a menu of its own, under the same class names as the open conversation's.
      el("button.msg-thread-actions__control", { "aria-expanded": String(page.rowMenu === cid) }, [], { click: () => { page.rowMenu = page.rowMenu === cid ? "" : cid; } }),
      ...(page.rowMenu === cid ? ["Archive", "Mark as unread", "Mute", "Delete conversation"].map((words) =>
        el("div.msg-thread-actions__dropdown-option", { role: "button" }, [words], { click: () => assert.fail("pressed " + words + " on a row in the list") })) : [])]);
  };
  // The search of his messages (live, 2027-01-01). Only Enter coming back up runs it, or with no words ends it; the page
  // then draws a new box, and the phrase is in its address while the results have the list's place. ``page.results`` are
  // the conversations it finds, each with a message that needn't be the one that matched. Opening one searches again.
  page.results = [];
  const drawSearchBox = (words) => {
    const box = el("input.msg-cross-pillar-search-form__search-field", { placeholder: "Search messages" }, [], { keyup: (e) => {
      if (e.key !== "Enter" || box !== page.searchBox) return;
      const term = box.value ? "?searchTerm=" + encodeURIComponent(box.value) : "";
      if (term === (location.search || "")) return;
      location.search = term;
      drawSearchBox(box.value);
      if (term && !quirks.noSearch) answerSearch();
    } });
    box.value = words;
    page.searchBox = box;
  };
  drawSearchBox("");
  const answerSearch = () => later(quirks.searchTakes || 300, () => emit("conversations", { data: { messengerConversationsBySearchCriteria: { elements: page.results } } }));
  const hitRow = (conv) => {
    const { firstName, lastName } = conv.conversationParticipants[1].participantType.member;
    const card = "msg-conversation-card__";
    const cid = conv.entityUrn.split(",")[1].slice(0, -1);
    const open = () => { go(cid); if (page.onOpen) page.onOpen(); answerSearch(); };
    return el("li.msg-conversation-listitem", {}, [el("div.msg-conversation-listitem__link", {}, [el("h3." + card + "participant-names", {}, [(page.rowText[cid] || {}).name || firstName.text + " " + lastName.text]),
      el("p." + card + "message-snippet", {}, [conv.messages.elements[0].body.text]), el("time." + card + "time-stamp", {}, ["Mar 3, 2019"]),
      ...((page.rowText[cid] || {}).unread ? [el("span." + card + "unread-count", {}, ["1"])] : [])], { click: open })]);
  };
  const menu = () => {
    const cid = at_();
    const items = { "Move to Other": null, [page.archived[cid] ? "Unarchive" : "Archive"]: () => {
        if (quirks.stuck) return;
        page.archived[cid] = !page.archived[cid];
        changed("?action=" + (page.archived[cid] ? "addCategory" : "removeCategory"), JSON.stringify({ conversationUrns: [convUrn(quirks.other || cid)], category: quirks.category || "ARCHIVE" }));
        if (quirks.undone) later(3000, () => { page.archived[cid] = !page.archived[cid]; });
        if (quirks.leaves) location.pathname = "/messaging/thread/2-bob==/";
      },
      "Mark as unread": () => { page.markedUnread = cid; }, [page.muted[cid] ? "Unmute" : "Mute"]: () => { if (!quirks.stuck) page.muted[cid] = !page.muted[cid]; }, "Report / Block": () => assert.fail("pressed Report"),
      "Delete conversation": () => { page.asking = true; } };
    if (quirks.noDelete) delete items["Delete conversation"]; // a kind (a Sponsored ad) whose menu offers no delete
    if (quirks.noArchive) { delete items.Archive; delete items.Unarchive; } // neither remove-from-inbox control
    if (quirks.deleteDrawsLate && page.now < (page.menuOpenedAt || 0) + 300) delete items["Delete conversation"]; // drawn a poll late
    if (page.markedUnread === cid) { items["Mark as read"] = () => { if (!quirks.stuck) page.markedUnread = ""; }; delete items["Mark as unread"]; }
    if (quirks.noMarks) { delete items["Mark as read"]; delete items["Mark as unread"]; }
    return Object.entries(items).map(([words, press]) => el("div.msg-thread-actions__dropdown-option", { role: "button" }, [" " + words + "\n"],
      { click: () => { page.pressed = words; page.menuOpen = false; if (press) press(); } }));
  };
  // The New message form (live, 2026-12-31): who it is to, the search field, and the box, or Premium instead of it.
  // ``page.compose`` is {name, premium, stray}, ``stray`` a conversation it shows though nobody is picked.
  const field = el("input.msg-connections-typeahead__search-field", { role: "combobox" }, [], { input: () => {
    (page.looked = page.looked || []).push(field.value);
    if (field.value && !quirks.noSearch) later(300, () => search(quirks.otherName || field.value));
  }, keydown: () => assert.fail("a key pressed in the search field picks whoever is first") });
  const composeForm = () => el("div.msg-compose-container", {}, [
    ...(page.compose.premium ? [el("div.msg-premium-upsell-presenter", {}, ["Message with Premium"])] : [
      el("div.msg-connections-typeahead__added-recipients", {}, [...[].concat(page.compose.name || []).map((n) => el("button.artdeco-pill.artdeco-pill--dismiss", { "aria-label": "Remove " + n }, [n])), field]),
      ...(page.compose.stray ? [el("div.msg-s-message-list", {}, threads[page.compose.stray].map(bubble))] : []), form])]);
  function search(name) {
    const xhr = new window.XMLHttpRequest();
    xhr.open("GET", "/voyager/api/graphql?includeWebMetadata=true&variables=(keyword:" + encodeURIComponent(name) + ",types:List(CONNECTIONS,GROUP_THREADS,PEOPLE,COWORKERS))&queryId=voyagerMessagingDashMessagingTypeahead.0f");
    xhr.responseType = "blob";
    Object.defineProperty(xhr, "responseText", { get: () => { throw new Error("InvalidStateError"); } });
    xhr.response = new Blob([JSON.stringify({ data: { data: { found: { elements: page.people || [] } } } })]);
    xhr.send();
    xhr.load();
  }
  function body() {
    const cid = at_();
    if (page.compose) return el("body", {}, [...(page.floats || []).map((f) => (f.el = f.el || floating(f))), composeForm()]);
    const kids = [...(page.floats || []).map((f) => (f.el = f.el || floating(f))), page.searchBox,
      el("ul", {}, location.search ? page.results.map(hitRow) : Object.keys(convs).filter((c) => !page.archived[c] && !page.unlisted[c]).map(row))];
    const drawn = page.pane || cid; // the pane can still show the conversation before
    const inside = [];
    if (drawn && threads[drawn] && quirks.spinmail) inside.push(el("div.msg-spinmail-thread-presenter", {}, [])); // an InMail: no message list, no urns
    else if (drawn && threads[drawn]) inside.push(Object.assign(el("div.msg-s-message-list", {}, drawnOf(drawn).map(bubble).concat(page.top || [])), { scrollHeight: 900, scrollTop: 0, on: { scroll: () => scrolled(drawn, inside.find((e) => "scrollTop" in e).scrollTop) } }));
    // LinkedIn fills the menu only when its fade-in's transition starts; a tab that isn't drawing (hidden, or with
    // quirks.menuNeedsNudge: visible but unfocused) never starts it on its own and leaves the open menu empty.
    const fill = (e) => { if (e.propertyName === "visibility" && e.bubbles && page.menuOpen) page.menuFilled = true; };
    inside.push(form, el("button.msg-thread-actions__control", { "aria-expanded": String(!!page.menuOpen) }, [],
      { click: () => { page.menuOpen = !page.menuOpen; if (page.menuOpen) page.menuOpenedAt = page.now; page.menuFilled = !page.hidden && !quirks.menuNeedsNudge; }, transitionstart: fill }));
    if (page.menuOpen) inside.push(el("div.artdeco-dropdown__content", {}, page.menuFilled ? menu() : [], { transitionstart: fill }));
    kids.push(el("div.msg-pane", {}, inside));
    // One keyboard for every message: filled on first use, and hidden, not emptied, when it is shut.
    if (page.reactWith && !page.emojis) page.emojis = ["👍", "❤️", "😂"].map((e) => el("li", {}, [el("button", {}, [e], { click: () => { page.reactWith(e)(); page.keyboardOn = ""; } })]));
    kids.push(el("div", { id: "message-box-keyboard", "aria-hidden": "false" }, [el("button", {}, ["😂"], { click: wrong("emoji for the message box") })]),
      el("div", { id: "reaction-keyboard", "aria-hidden": String(!page.keyboardOn) }, page.emojis || []));
    if (page.asking) {
      const answer = (yes) => () => { page.asking = false; if (yes) { if (!quirks.unasked) changed("?ids=List(" + encodeURIComponent(convUrn(cid)) + ")"); page.deleted.push(cid); location.pathname = "/messaging/"; } };
      kids.push(el("div", { role: "alertdialog" }, ["Delete this conversation?", el("button", {}, ["Cancel"], { click: answer(false) }),
        el("button", {}, [quirks.oddAnswer || "Delete"], { click: answer(true) })]));
    }
    return el("body", {}, kids);
  }

  // -- the page's own data, through the real observer
  const window = { location, listeners: [] };
  // The page's own change to a conversation. LinkedIn answers with nothing but whether it took it.
  const changed = (query, body) => { window.fetch("/voyager/api/voyagerMessagingDashMessengerConversations" + query, { method: "POST", body }); };
  const answer = () => new Promise((resolve) => { later(2000, () => { page.acceptedAt = page.now; resolve({ ok: !quirks.undone }); }); });
  function emit(kind, json) {
    const urls = { messages: "/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerMessages.1", conversations: "/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerConversations.1",
      created: "/voyager/api/voyagerMessagingDashMessengerMessages?action=createMessage", marked: "/voyager/api/voyagerMessagingDashMessengerConversations?ids=List(x)" };
    const xhr = new window.XMLHttpRequest();
    xhr.open(kind === "messages" || kind === "conversations" ? "GET" : "POST", urls[kind]);
    xhr.responseText = kind === "marked" ? "" : JSON.stringify(json);
    xhr.send(kind === "marked" ? JSON.stringify(json) : null);
    xhr.load();
  }
  page.emit = emit;
  class XMLHttpRequest {
    constructor() { this.on = {}; this.status = 200; }
    open() {}
    send() {}
    addEventListener(type, fn) { this.on[type] = fn; }
    load() { if (this.on.load) this.on.load(); }
    progress(text) { this.responseText = (this.responseText || "") + text; if (this.on.progress) this.on.progress(); }
  }
  const stream = () => { const x = new window.XMLHttpRequest(); x.open("GET", "https://www.linkedin.com/realtime/connect?rc=1"); x.send(); return x; };
  function go(cid) {
    page.opened.push(cid);
    location.pathname = "/messaging/thread/" + cid + "/";
    if (page.slow[cid] > 0) { // loads too late for whoever asked
      page.slow[cid]--;
      page.pane = "2-ann==";
      return;
    }
    page.pane = "";
    page.top = el("div.msg-s-message-list__top-of-list");
    page.top.getBoundingClientRect = () => ({});
    new window.IntersectionObserver((entries) => { if (entries[0].isIntersecting) loadOlder(cid); }).observe(page.top);
    const held = page.long[cid];
    if (held && held.cached && held.heard) return; // drawn again from what the page kept, with no new request
    if (held) held.drawn = PAGE;
    if (held && held.unheard) return; // drawn, but its data never reaches Bento
    later((held && held.late) || 300, () => { if (held) held.heard = true; emit("messages", { data: { elements: drawnOf(cid) } }); });
  }
  // A long conversation (page.long) shows its newest page, and one more each time it is scrolled to the top.
  function drawnOf(cid) {
    return page.long[cid] ? threads[cid].slice(-page.long[cid].drawn) : threads[cid];
  }
  // Live: it loads them when the top of the list comes into view, which Chrome never tells a hidden tab (a2968).
  function scrolled(cid, top) {
    page.scrolled?.(top);
    if (top === -900 && !page.hidden && !page.covered) loadOlder(cid);
  }
  function loadOlder(cid) {
    const held = page.long[cid];
    if (!held || held.drawn >= threads[cid].length || held.stuck) return;
    later(300, () => {
      const older = threads[cid].slice(0, -held.drawn).slice(-PAGE);
      held.drawn += PAGE;
      held.asked = (held.asked || 0) + 1;
      if (held.unheardAbove) return;
      emit("messages", { data: { elements: older } });
    });
  }
  page.go = go;
  page.location = location;

  const document = { get hidden() { return !!page.hidden; },
    get body() { return body(); }, documentElement: {}, hasFocus: () => page.focused, get activeElement() { return page.active || null; },
    addEventListener: (type, fn) => { if (type === "keydown") page.touch = () => fn({ isTrusted: true }); },
    querySelectorAll: (s) => body().querySelectorAll(s), querySelector: (s) => body().querySelector(s),
    getElementById: (id) => body().querySelector("[id='" + id + "']"),
    execCommand: (what, _ui, words) => {
      if (what === "insertText") page.box.own += quirks.garbles ? words.slice(1) : words;
      if (what === "insertParagraph" && !quirks.losesBreaks) page.box.own += "\n"; // "insertLineBreak" is lost (a2933)
      if (what === "delete") page.box.own = "";
    }
  };
  class FakeEvent { constructor(type, init) { Object.assign(this, init, { type }); } }
  Object.assign(window, { XMLHttpRequest, document, IntersectionObserver: class { observe() {} }, WeakRef,
    requestAnimationFrame: (draw) => { if (!page.hidden && !page.covered) later(16, draw); }, performance: { now: () => page.now }, navigator: { get onLine() { return page.online; } },
    addEventListener: (type, fn) => window.listeners.push(fn),
    postMessage: (data) => { page.posts?.push(data); window.listeners.forEach((fn) => fn({ source: page.self, data: JSON.parse(JSON.stringify(data)) })); },
    getSelection: () => ({ selectAllChildren: () => undefined, collapseToEnd: () => undefined }) });
  const chrome = {
    runtime: { id: "x", lastError: undefined, getManifest: () => ({ version: "1" }),
      onMessage: { addListener: (fn) => page.listeners.push(fn) },
      sendMessage: (m, cb) => {
        if (m.type === "BENTO_BG_TICK") { later(m.ms, () => cb({ ok: true })); return; }
        if (m.type === "BENTO_BATCH") {
          if (page.down) { cb({ ok: false }); return; }
          page.sent.push(...m.messages);
          cb({ ok: true, stored: m.messages.length });
          return;
        }
        if (m.type === "BENTO_LI_VISIT") page.asked = (page.asked || []).concat(m.cid);
        if (m.type === "BENTO_LOOKBACK") { cb(page.lookback); return; }
        if (m.type === "BENTO_LI_TYPING") { page.typing = (page.typing || []).concat({ id: m.id, box: page.box.own }); if (quirks.ownerTypes) page.box.own = "owner words"; if (quirks.workerGone) { cb(); return; } }
        if (m.type === "BENTO_DIAG") page.diags.push(m.diag);
        if (m.type === "BENTO_INBOX_TRUTH") { page.truths.push(m.ids); page.places.push(m.places); }
        if (cb) cb({ ok: true });
      } },
    storage: { local: { get: async (k) => ({ [k]: page.store[k] }), set: async (o) => { Object.assign(page.store, JSON.parse(JSON.stringify(o))); }, remove: async (keys) => { keys.forEach((k) => delete page.store[k]); } } }
  };
  class FakeDate extends Date { constructor(...a) { super(...(a.length ? a : [page.now])); } static now() { return page.now; } }
  const warned = [];
  const context = vm.createContext(Object.assign(window, { window, chrome, AbortSignal, btoa, Date: FakeDate, TextDecoder, URLSearchParams, KeyboardEvent: FakeEvent, MouseEvent: FakeEvent, TransitionEvent: FakeEvent, Event: FakeEvent,
    MutationObserver: class { observe() {} disconnect() {} }, fetch: (url) => (/MessengerConversations/.test(url) ? answer() : /licdn/.test(url) ? Promise.resolve({ ok: false }) : new Promise(() => undefined)),
    console: { ...console, warn: (...a) => warned.push(a.join(" ")) },
    setTimeout: (fn, ms) => { const t = { at: page.now + (ms || 0), fn }; page.timers.push(t); return t; },
    clearTimeout: (t) => { page.timers = page.timers.filter((x) => x !== t); } }));
  page.self = vm.runInContext("window", context); // the page's own view of itself
  const scripts = ["search-mode.js", "linkedin-graphql.js", "common.js", "linkedin-content.js", "linkedin-actions.js"];
  scripts.slice(quirks.before ? 1 : 0).forEach((f) => vm.runInContext(read(f), context, { filename: f }));
  page.warned = warned;

  // Let ``ms`` pass, one timer at a time.
  page.pass = async (ms) => {
    const end = page.now + ms;
    for (;;) {
      await new Promise(setImmediate); // everything already promised happens first
      const due = page.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      page.timers = page.timers.filter((t) => t !== due);
      page.now = Math.max(page.now, due.at);
      due.fn();
    }
    page.now = end;
  };
  page.poke = (m) => { let answer; page.listeners.forEach((fn) => fn(m, {}, (r) => { answer = r; })); return () => answer; };
  page.run = async (job) => {
    let at = 0;
    let answer;
    page.listeners.forEach((fn) => fn({ type: "BENTO_LI_RUN", job }, {}, (r) => { answer = r; at = page.now; }));
    await page.pass(90000);
    page.answeredAt = at;
    return { ...answer };
  };
  page.rows = (cid, kind) => Object.values(Object.fromEntries(page.sent.filter((r) => r.source_thread_id === cid && r.source_message_id[0] === kind).map((r) => [r.source_message_id, r])));
  page.last = (cid, kind) => page.sent.filter((r) => r.source_thread_id === cid && r.source_message_id[0] === kind).pop();
  page.smid = (cid, words) => page.rows(cid, "M").find((r) => r.body_text === words).source_message_id;
  page.realtime = stream();
  emit("conversations", { data: { elements: Object.values(convs) } });
  emit("messages", { data: { elements: threads["2-ann=="] } });
  await page.pass(2000);
  return page;
}

const send = (cid, body, more) => ({ draft: { id: 1, thread_id: "linkedin:" + cid, body, reply_to_message_id: "", ...more } });
const act = (action, more) => ({ action: { id: 1, action, thread_id: "linkedin:2-ann==", ...more } });

// ---- Reading ------------------------------------------------------------------------------------------------
test("look reports signed-in on the messaging page (a2850 S8)", async () => {
  // The content script only runs on /messaging; an authwall/login/checkpoint path would read signed-out, but
  // the harness page is the real messaging page, so the LI_LOOK reply reports signed-in.
  const page = await openPage();
  assert.equal(page.poke({ type: "BENTO_LI_LOOK" })().signedIn, true);
});

test("his own messages are labelled his, and everyone else's by name", async () => {
  const page = await openPage();
  const [hello, hi] = ["Hello there", "Hi Ann"].map((words) => page.rows("2-ann==", "M").find((r) => r.body_text === words));
  assert.deepEqual([hello.from_name, hello.from_address], ["Ann Archer", ""]);
  assert.deepEqual([hi.from_name, hi.from_address, hi.to], ["me", "self", "Ann Archer"]);
  assert.equal(page.diags.filter((d) => d.type === "linkedin-scrape").pop().selfProven, true);
});

test("a conversation whose people aren't known yet waits, and is never filed as a note to himself", async () => {
  const page = await openPage({ unknown: "2-bob==" });
  assert.equal(page.rows("2-bob==", "L").length + page.rows("2-bob==", "M").length, 0);
  assert.ok(page.rows("2-ann==", "L").length > 0);
});

test("someone LinkedIn once sends without a name keeps the one it gave before, or gets it when it comes", async () => {
  const page = await openPage();
  const bare = (id) => { const p = person(id, "x y"); Object.assign(p.participantType.member, { firstName: null, lastName: null }); return p; };
  const again = (cid, who) => ({ data: { elements: [{ entityUrn: convUrn(cid), conversationParticipants: [person(ME, "Owen Keller"), who] }] } });
  const seen = () => { page.sent.length = 0; page.emit("messages", { data: { elements: [message("2-ann==", "z" + page.now, "ann", "Now " + page.now, page.now)] } }); };
  page.emit("conversations", again("2-ann==", bare("ann")));
  seen();
  await page.pass(1000);
  assert.equal(page.last("2-ann==", "L").from_name, "Ann Archer");
  PEOPLE.new = "Nia New";
  const hers = conversation("2-new==", ["new"], message("2-new==", "n1", "new", "Hey", page.now));
  hers.conversationParticipants[1] = bare("new");
  page.emit("conversations", { data: { elements: [hers] } });
  await page.pass(1000);
  assert.equal(page.last("2-new==", "L").from_name, "LinkedIn Member");
  page.emit("conversations", again("2-new==", person("new", "Nia New")));
  await page.pass(1000);
  assert.equal(page.last("2-new==", "L").from_name, "Nia New");
});

test("a message to a conversation nobody has open arrives by the realtime stream, unread, once", async () => {
  const page = await openPage();
  const said = message("2-bob==", "b3", "bob", "Are you there?", page.now);
  const event = JSON.stringify({ "com.linkedin.realtimefrontend.DecoratedEvent": { payload: { data: { result: said } } } });
  // Cut anywhere, with a heartbeat between: only whole lines count.
  page.realtime.progress('data: {"com.linkedin.realtimefrontend.Heartbeat":{}}\n\ndata: ' + event.slice(0, 40));
  await page.pass(1000);
  assert.equal(page.rows("2-bob==", "M").some((r) => r.body_text === "Are you there?"), false);
  page.realtime.progress(event.slice(40) + "\n\n");
  await page.pass(1000);
  assert.equal(page.rows("2-bob==", "M").filter((r) => r.body_text === "Are you there?").length, 1);
  const top = page.last("2-bob==", "L");
  assert.deepEqual([top.snippet, top.unread, top.ts], ["Are you there?", true, Math.floor(said.deliveredAt / 1000)]);
});

test("reading it on LinkedIn, here or on his phone, clears unread in Bento", async () => {
  const page = await openPage();
  assert.equal(page.last("2-cat==", "L").unread, true);
  page.emit("marked", { entities: { [convUrn("2-cat==")]: { patch: { $set: { read: true } } } } });
  await page.pass(1000);
  assert.equal(page.last("2-cat==", "L").unread, false);
  page.realtime.progress("data: " + JSON.stringify({ result: { entityUrn: convUrn("2-cat=="), unreadCount: 1, read: false } }) + "\n");
  await page.pass(1000);
  assert.equal(page.last("2-cat==", "L").unread, true);
  page.realtime.progress("data: " + JSON.stringify({ result: { entityUrn: convUrn("2-cat=="), unreadCount: 0, read: true } }) + "\n");
  await page.pass(1000);
  const row = page.last("2-cat==", "L");
  assert.deepEqual([row.unread, row.from_name, row.snippet], [false, "Cat Cole", "Are you free"]); // the update said nothing else
});

test("with the stream unheard, a changed list row still brings the new line, at the time it was seen", async () => {
  const page = await openPage();
  page.rowText["2-bob=="] = { snippet: "Bob: Running late", time: "3:01 PM", unread: true };
  page.poke({ type: "BENTO_SCRAPE_NOW", manual: true });
  await page.pass(0); // the enrich (photo) pass runs before the batch is sent, so let that microtask settle
  const row = page.last("2-bob==", "L");
  assert.deepEqual([row.snippet, row.from_name, row.unread, row.ts], ["Running late", "Bob Baker", true, Math.floor(page.now / 1000)]);
  delete page.rowText["2-bob=="].unread;
  page.poke({ type: "BENTO_SCRAPE_NOW", manual: true });
  await page.pass(0);
  assert.equal(page.last("2-bob==", "L").unread, false);
  assert.equal(page.last("2-bob==", "L").source_message_id, row.source_message_id);
});

test("an image drawn in a LinkedIn bubble is captured to media; the sender avatar is not (a2850 S14)", async () => {
  const page = await openPage();
  const CDN = "https://media.licdn.com/dms/image/";
  // Stand in for the capture plumbing (enrichPhotos/capturePhoto are covered in common/slack tests): record
  // the opts and fill photos from the refs the content script collected. This exercises the REAL work --
  // scraping the bubble's images, leaving the avatar out, and re-keying from event urn to source_message_id.
  page.self.Bento.enrichPhotos = (rows, opts) => {
    page.enrichOpts = opts;
    rows.forEach((r) => (opts.refs[r.source_message_id] || []).slice(0, opts.maxPerMsg).forEach((img, i) => {
      if (opts.cdn.test(img.src)) (r.photos = r.photos || []).push({ id: opts.mediaId(r.source_message_id, i), mime: "image/png", data: "QUJD" });
    }));
    return Promise.resolve();
  };
  // A new message with a CDN attachment image, a sender avatar, AND an image off LinkedIn's CDN (an inline
  // tracker, say): only the first is capturable, the avatar is excluded by the profile-link selector, and the
  // off-CDN image is rejected by Bento.photoSrc and counted as skipped.
  page.threads["2-ann=="].push(message("2-ann==", "a3", "ann", "Look at this", page.now,
    { images: [CDN + "one.png", "https://tracker.example.com/pixel.png"], avatar: CDN + "face.png" }));
  page.emit("messages", { data: { elements: page.threads["2-ann=="] } });
  await page.pass(2000);
  const row = page.rows("2-ann==", "M").find((r) => r.body_text === "Look at this");
  assert.ok(row, "the image message was sent");
  assert.equal(page.enrichOpts.diagType, "linkedin-photos");
  assert.ok(page.enrichOpts.cdn.test(CDN + "x.png"));
  assert.ok(!page.enrichOpts.cdn.test("https://tracker.example.com/pixel.png")); // the CDN gate rejects off-CDN origins
  // Only the CDN attachment reached the capture refs: the avatar was excluded and the off-CDN image rejected,
  // and the off-CDN rejection was counted as skipped for the diag.
  assert.equal(page.enrichOpts.refs[row.source_message_id].length, 1);
  assert.ok(page.enrichOpts.skipped >= 1, "the off-CDN image is counted as skipped");
  assert.deepEqual(row.photos, [{ id: liMediaId(row.source_message_id, 0), mime: "image/png", data: "QUJD" }]);
  assert.ok(!row.photos[0].id.includes(":")); // a media id must be colon-free (/api/media keys split at the first colon)
});

const ROOT = "https://media.licdn.com/dms/image/v2/abc/messaging-";
const vectorImage = { rootUrl: ROOT, artifacts: [{ width: 200, height: 100, fileIdentifyingUrlPathSegment: "small" }, { width: 1600, height: 800, fileIdentifyingUrlPathSegment: "large" }] };

test("a picture comes at its largest from the message's data, and again once it is drawn (a2913)", async () => {
  const page = await openPage();
  const batches = [];
  page.self.Bento.enrichPhotos = (rows, opts) => { batches.push(JSON.parse(JSON.stringify(rows.filter((r) => r.source_message_id[0] === "M").map((r) => [r.body_text, (opts.refs[r.source_message_id] || []).map((i) => i.src)])))); return Promise.resolve(); };
  // In a conversation nobody has open: nothing is drawn.
  page.emit("messages", { data: { elements: [message("2-bob==", "b9", "bob", "", page.now, { renderContent: [{ vectorImage }] })] } });
  await page.pass(1000);
  assert.deepEqual(batches.flat().filter(([body]) => body === "[Photo]"), [["[Photo]", [ROOT + "large"]]]);
  // Heard before it is drawn, with no address LinkedIn's image servers would answer to.
  batches.length = 0;
  const late = message("2-ann==", "a9", "ann", "Look", page.now, { renderContent: [{ vectorImage: { rootUrl: "https://elsewhere.example/x" } }] });
  page.threads["2-ann=="].push(late);
  page.emit("messages", { data: { elements: [late] } });
  await page.pass(1000);
  late.images = [ROOT + "drawn"];
  for (let i = 0; i < 3; i++) { page.poke({ type: "BENTO_SCRAPE_NOW" }); await page.pass(1000); }
  assert.deepEqual(batches.flat().filter(([body]) => body.startsWith("Look")), [["Look\n[Photo]", []], ["Look\n[Photo]", [ROOT + "drawn"]]]);
});

test("a picture LinkedIn keeps on its own site reaches Bento, drawn or not, asked for as its page does (a2935)", async () => {
  // As LinkedIn serves them today: the whole address is the root, there is no list of sizes, and it answers 401
  // to a request without the sign-in.
  const at = (name) => "https://www.linkedin.com/dms/prv/image/v2/" + name + "/messaging-image-720/0/1?m=1&v=beta&t=x";
  const page = await openPage();
  const asked = [];
  page.self.fetch = async (url, opts) => {
    asked.push([url, opts.credentials]);
    const ok = opts.credentials === "same-origin";
    return { ok, status: ok ? 200 : 401, blob: async () => ({ type: "image/png", size: 9, url }) };
  };
  page.self.FileReader = class { readAsDataURL(blob) { this.result = "data:image/png;base64,of " + blob.url.split("/")[7]; this.onload(); } };
  const picture = (name) => ({ renderContent: [{ vectorImage: { rootUrl: at(name), artifacts: [] } }] });
  const drawn = message("2-ann==", "a9", "ann", "Look", page.now, { ...picture("open"), images: [at("open")] });
  page.threads["2-ann=="].push(drawn);
  page.emit("messages", { data: { elements: [drawn, message("2-bob==", "b9", "bob", "", page.now, picture("closed"))] } });
  await page.pass(2000);
  for (const [cid, words, name] of [["2-ann==", "Look\n[Photo]", "open"], ["2-bob==", "[Photo]", "closed"]]) {
    const row = page.rows(cid, "M").find((r) => r.body_text === words);
    assert.deepEqual(JSON.parse(JSON.stringify(row.photos || [])), [{ id: liMediaId(row.source_message_id, 0), mime: "image/png", data: "of " + name }], name);
  }
  // Nothing else on LinkedIn's site, nor one that only looks like it, is ever asked for.
  asked.length = 0;
  const others = ["https://www.linkedin.com/feed/x", "https://www.linkedin.com.example.net/dms/prv/x", "http://www.linkedin.com/dms/prv/x"];
  page.emit("messages", { data: { elements: others.map((rootUrl, i) => message("2-bob==", "c" + i, "bob", "No " + i, page.now, { renderContent: [{ vectorImage: { rootUrl } }] })) } });
  await page.pass(2000);
  assert.ok(page.rows("2-bob==", "M").some((r) => r.body_text === "No 2\n[Photo]"));
  assert.deepEqual(asked, []);
});

test("the list's own wording for a picture is not a second message, and a new line after it is (a2913)", async () => {
  for (const [body, told] of [["Look", "Ann: Look"], ["", "Ann sent a photo"], ["", "Ann: IMG_2041.jpg"]]) {
    const page = await openPage();
    page.rowText["2-ann=="] = { snippet: "You: Hi Ann", time: "Dec 29" };
    await page.pass(1000);
    const at = page.now;
    const sent = message("2-ann==", "a9", "ann", body, at, { renderContent: [{ vectorImage }] });
    page.threads["2-ann=="].push(sent);
    const time = new Date(at).toLocaleString("en-US", { hour: "numeric", minute: "2-digit" });
    page.rowText["2-ann=="] = { snippet: told, time };
    page.emit("messages", { data: { elements: [sent] } });
    await page.pass(1000);
    const words = [body, "[Photo]"].filter(Boolean);
    const row = page.last("2-ann==", "L");
    assert.deepEqual([row.snippet, row.ts], [words.join(" "), Math.floor(at / 1000)], told); // the server hides it behind the message itself
    page.rowText["2-ann=="] = { snippet: "Ann: What do you think?", time };
    page.poke({ type: "BENTO_SCRAPE_NOW", manual: true });
    await page.pass(1000);
    assert.equal(page.last("2-ann==", "L").snippet, "What do you think?", told);
  }
});

test("a message heard again without its picture keeps its words and its id (a2913)", async () => {
  const page = await openPage();
  const sent = message("2-ann==", "a9", "ann", "Look", page.now, { renderContent: [{ vectorImage }] });
  for (const each of [sent, { ...sent, renderContent: [] }, sent]) {
    page.emit("messages", { data: { elements: [each] } });
    await page.pass(1000);
  }
  assert.deepEqual(page.rows("2-ann==", "M").filter((r) => r.body_text.startsWith("Look")).map((r) => r.body_text), ["Look\n[Photo]"]);
});

test("a Sponsored InMail is in the inbox, keeps its chip; InMail and Other too; an archived one isn't put back", async () => {
  // a2883: LinkedIn shows a Sponsored InMail in Focused, so Bento keeps it in the inbox like any other
  // conversation (a2820 used to force every 'Sponsored' row out as an ad); it still carries its chip.
  const page = await openPage();
  const extra = (cid, who, more) => conversation(cid, [who], message(cid, cid.slice(2, 5), who, "Hey " + cid, page.now), more);
  Object.assign(PEOPLE, { adv: "Ad Vert", rec: "Rae Cruiter", oth: "Otto Ther", arc: "Archie Ved" });
  page.emit("conversations", { data: { elements: [extra("2-adv==", "adv", { conversationTypeText: { text: "Sponsored" } }), extra("2-rec==", "rec", { conversationTypeText: { text: "InMail" } }),
    extra("2-oth==", "oth", { categories: ["INBOX", "SECONDARY_INBOX"] }), extra("2-arc==", "arc", { categories: ["ARCHIVE"] })] } });
  await page.pass(1000);
  assert.deepEqual(["2-adv==", "2-rec==", "2-oth==", "2-ann=="].map((c) => page.last(c, "L").chip), ["Sponsored", "InMail", "Other", "DM"]);
  const inbox = page.truths.pop().join(" ");
  assert.deepEqual(["2-adv==", "2-arc==", "2-rec==", "2-oth=="].map((c) => inbox.includes(c)), [true, false, true, true]);
});

test("one archived or moved back on LinkedIn, here or on his phone, is told to Bento, once", async () => {
  const page = await openPage();
  const told = () => Object.assign({}, ...page.places.splice(0));
  assert.deepEqual(told(), { "2-ann==": "inbox", "2-bob==": "inbox", "2-cat==": "inbox" });
  const move = async (...categories) => {
    page.realtime.progress("data: " + JSON.stringify({ result: { entityUrn: convUrn("2-bob=="), categories } }) + "\n");
    await page.pass(1000);
    return told();
  };
  assert.deepEqual(await move("ARCHIVE"), { "2-bob==": "away" });
  assert.deepEqual(await move("ARCHIVE"), {});
  assert.deepEqual(await move("INBOX", "PRIMARY_INBOX"), { "2-bob==": "inbox" });
});

test("one that is only missing from a list LinkedIn sends stays in the inbox", async () => {
  const page = await openPage();
  page.places.length = page.truths.length = 0;
  page.emit("conversations", { data: { elements: [conversation("2-ann==", ["ann"], message("2-ann==", "a9", "ann", "Only me", page.now))] } });
  await page.pass(1000);
  assert.ok(page.truths.length);
  assert.deepEqual(Object.assign({}, ...page.places), {}, "nothing is said to have moved");
  assert.ok(page.truths.pop().some((id) => id.includes("2-bob==")), "and it is still listed");
});

test("files, posts, links, replies and system lines show as what they are", async () => {
  const page = await openPage();
  const say = (id, body, more) => message("2-ann==", id, "ann", body, page.now, more);
  page.emit("messages", { data: { elements: [
    say("f", "", { renderContent: [{ file: { name: "plan.pdf" }, audio: null }] }), say("p", "Look", { renderContent: [{ hostUrnData: { type: "FEED_UPDATE" } }] }),
    say("n", "", { renderContent: [{ somethingNew: { a: 1 } }] }), say("x", "", { messageBodyRenderFormat: "RECALLED" }),
    say("q", "Yes!", { renderContent: [{ repliedMessageContent: { originalMessage: say("a2", "Hi Ann", { sender: undefined }) } }] }),
    say("j", "Ann joined the conversation", { messageBodyRenderFormat: "SYSTEM" })] } });
  await page.pass(1000);
  const rows = page.rows("2-ann==", "M");
  const by = (words) => rows.find((r) => r.body_text === words);
  ["[File: plan.pdf]", "Look\n[Shared post]", "[Attachment]", "[Message deleted]"].forEach((words) => assert.ok(by(words), words));
  assert.equal(by("Yes!").reply_to, "Hi Ann");
  assert.equal(rows.filter((r) => r.body_text === "Hi Ann").length, 1); // the quoted copy isn't a message
  assert.equal(by("Ann joined the conversation").from_name, "LinkedIn");
});

const FILE_AT = "https://www.linkedin.com/dms/prv/document/plan?t=1";
const pdf = { name: "plan.pdf", mediaType: "application/pdf", byteSize: 9, url: FILE_AT };

test("a file goes to Bento by name with its address, under an id that outlives the address (a2924)", async () => {
  const page = await openPage();
  const hear = async (...parts) => {
    page.emit("messages", { data: { elements: [message("2-ann==", "f1", "ann", "Here", page.now, { createdAt: 1, deliveredAt: page.opened, renderContent: parts })] } });
    await page.pass(1000);
    return page.rows("2-ann==", "M").find((r) => r.body_text.startsWith("Here"));
  };
  page.opened = page.now;
  const row = await hear({ file: pdf }, { file: { ...pdf, name: "x.exe", url: "https://www.linkedin.com.example.net/x" } });
  assert.deepEqual(JSON.parse(JSON.stringify(row.files)), [
    { id: row.source_message_id + "_0", name: "plan.pdf", mime: "application/pdf", size: 9, url: FILE_AT },
    { id: row.source_message_id + "_1", name: "x.exe", mime: "application/pdf", size: 9, url: "" }]);
  assert.match(row.files[0].id, /^M[A-Za-z0-9_=-]+$/); // what the server takes
  // Heard again without them, it still has them, and is not another message.
  const thinner = await hear();
  assert.deepEqual([thinner.source_message_id, thinner.files.length], [row.source_message_id, 2]);
  assert.equal(page.rows("2-ann==", "M").filter((r) => r.body_text.startsWith("Here")).length, 1);
});

test("the tab fetches a file as LinkedIn's own page does, and hands over only a file (a2924)", async () => {
  const page = await openPage();
  const asked = [];
  const reply = (bytes, type, url = FILE_AT, ok = true) => ({ ok, status: ok ? 200 : 403, url, headers: { get: () => type }, arrayBuffer: async () => new Uint8Array(bytes).buffer });
  const get = async (answer, file = { url: FILE_AT, mime: "application/pdf" }) => {
    page.self.fetch = async (url, opts) => { asked.push([url, opts.credentials]); return answer; };
    const told = page.poke({ type: "BENTO_LI_FILE", file });
    await page.pass(0);
    return { ...told() };
  };
  assert.deepEqual(await get(reply([104, 105, 255], "application/pdf")), { data: Buffer.from([104, 105, 255]).toString("base64") });
  assert.deepEqual(asked, [[FILE_AT, "same-origin"]]);
  assert.match((await get(reply([60], "text/html; charset=utf-8"))).error, /a page/);
  assert.match((await get(reply([1], "application/pdf", "https://elsewhere.example/x"))).error, /a page/);
  assert.match((await get(reply([1], "application/pdf", FILE_AT, false))).error, /HTTP 403/);
  const sized = (size) => get({ ...reply([], "application/pdf"), arrayBuffer: async () => new ArrayBuffer(size) });
  assert.equal(Buffer.from((await sized(25 * 1024 * 1024)).data, "base64").length, 25 * 1024 * 1024); // the most the server keeps
  assert.match((await sized(25 * 1024 * 1024 + 1)).error, /too big/);
  asked.length = 0;
  for (const url of ["https://elsewhere.example/x", "http://www.linkedin.com/x", "https://www.linkedin.com.example.net/x", undefined]) {
    assert.match((await get(reply([1], ""), { url })).error, /not a LinkedIn file/);
  }
  assert.deepEqual(asked, []);
});

test("a shared post shows whose it is, what it says and where, in the message it came with", async () => {
  const page = await openPage();
  const shared = message("2-ann==", "p1", "ann", "Look", page.now, { renderContent: [{ hostUrnData: { type: "FEED_UPDATE", hostUrn: "urn:li:activity:77" } }] });
  const hear = async () => { page.emit("messages", { data: { elements: [shared] } }); await page.pass(1000); };
  const link = "https://www.linkedin.com/feed/update/urn:li:activity:77/";
  await hear();
  const [bare] = page.rows("2-ann==", "M").filter((r) => r.body_text.startsWith("Look"));
  assert.equal(bare.body_text, "Look\n[Shared post]\n" + link); // its card isn't drawn yet
  shared.card = { author: "Dee Dunn", words: "Ten rules " + "x".repeat(400), id: 77 };
  page.threads["2-ann=="].push(shared);
  await page.poke({ type: "BENTO_SCRAPE_NOW" });
  await page.pass(1000);
  const full = page.last("2-ann==", "M");
  assert.match(full.body_text, /^Look\n\[Shared post by Dee Dunn: Ten rules x+…\]\nhttps:\S+77\/$/);
  assert.ok(full.body_text.length < 420);
  assert.equal(full.source_message_id, bare.source_message_id);
  assert.equal(page.rows("2-ann==", "L").some((r) => r.snippet.includes("Dee")), false); // or the chat would resurface
  page.threads["2-ann=="].pop();
  const sent = page.sent.length;
  await hear(); // heard again with the card off the screen
  assert.deepEqual(page.sent.slice(sent).filter((r) => r.source_message_id === bare.source_message_id && r.body_text !== full.body_text), []);
  assert.deepEqual([page.diags.at(-1).posts, page.diags.at(-1).postsNamed], [1, 1]);
  assert.doesNotMatch(JSON.stringify(page.diags), /Dee|Ten rules|activity|77/);
});

test("nothing it logs holds a name, a word of a message or an id", async () => {
  const page = await openPage();
  await page.run(send("2-ann==", "secret words"));
  const logged = JSON.stringify(page.diags) + page.warned.join();
  assert.doesNotMatch(logged, /Ann|Bob|Hello|Lunch|secret|ACoAA|urn:|2_?-?ann/);
  assert.ok(page.diags.some((d) => d.type === "linkedin-keys"));
});

// ---- Sending ------------------------------------------------------------------------------------------------
for (const [how, quirks] of [["Enter to send", {}], ["a Send button", { button: true }], ["Enter unheard, so the form is asked", { enter: "dead" }]]) {
  test("a message is sent once, line breaks and all: " + how, async () => {
    const page = await openPage(quirks);
    assert.deepEqual(await page.run(send("2-ann==", "First line\nSecond\n\nLast")), { ok: true, retry: false, error: "" });
    assert.deepEqual(page.posted.map((p) => [p.cid, p.words]), [["2-ann==", "First line\nSecond\n\nLast"]]);
    const row = page.rows("2-ann==", "M").find((r) => r.body_text.startsWith("First"));
    assert.deepEqual([row.from_address, row.to], ["self", "Ann Archer"]);
  });
}

test("a send nobody confirms says so, and is never pressed twice", async () => {
  const page = await openPage({ offline: true });
  const answer = await page.run(send("2-ann==", "Hello?"));
  assert.deepEqual([answer.ok, answer.retry], [false, false]);
  assert.match(answer.error, /couldn't confirm it was sent; check LinkedIn before trying again$/);
  assert.equal(answer.maybe_sent, true);
  assert.equal(page.submits, undefined);
});

for (const lateClear of [1000, 1500, 3000]) {
  test("Enter taken, the words leaving the box only " + lateClear + " ms later: posted once", async () => {
    const page = await openPage({ lateClear, undrawn: true });
    const answer = await page.run(send("2-ann==", "Hello"));
    assert.deepEqual([page.posted.length, page.submits], [1, undefined]);
    assert.deepEqual([answer.ok, answer.maybe_sent], [true, undefined]);
  });
}

test("Enter taken and nothing coming of it: the form isn't asked too, and it may have gone out", async () => {
  const page = await openPage({ enter: "ignored" });
  const answer = await page.run(send("2-ann==", "Hello"));
  assert.deepEqual([answer.ok, answer.retry, answer.maybe_sent, page.submits], [false, false, true, undefined]);
});

test("words he types just before Bento would are left alone, and the message waits", async () => {
  const page = await openPage({ ownerTypes: true });
  const answer = await page.run(send("2-ann==", "Hello"));
  assert.deepEqual([answer.ok, answer.retry, answer.maybe_sent, page.box.own, page.posted], [false, true, undefined, "owner words", undefined]);
});

test("words he adds to Bento's are not cleared away, and nothing is sent", async () => {
  const page = await openPage();
  const job = page.poke({ type: "BENTO_LI_RUN", job: send("2-ann==", "Hello") });
  while (!page.box.own) await page.pass(50);
  page.box.own += " and mine";
  await page.pass(60000);
  assert.deepEqual([job().ok, job().retry, job().maybe_sent, page.box.own, page.posted], [false, false, undefined, "Hello and mine", undefined]);
  assert.match(job().error, /not sent$/);
});

test("words the box doesn't take whole are cleared and not sent", async () => {
  const page = await openPage({ garbles: true });
  assert.match((await page.run(send("2-ann==", "Hello"))).error, /not sent$/);
  assert.deepEqual([page.posted, page.box.own], [undefined, ""]);
});

test("a box that loses a line break is cleared and not sent (a2933)", async () => {
  const page = await openPage({ losesBreaks: true });
  const answer = await page.run(send("2-ann==", "First line\n\nSecond"));
  assert.deepEqual([answer.ok, answer.retry, answer.maybe_sent, page.posted, page.box.own], [false, false, undefined, undefined, ""]);
  assert.match(answer.error, /lost the message's line breaks; not sent$/);
});

test("the wrong conversation open: nothing is typed", async () => {
  const page = await openPage();
  const answer = await page.run(send("2-bob==", "For Bob"));
  assert.equal(answer.ok, false);
  assert.deepEqual([page.posted, page.box.own], [undefined, ""]);
});

test("the address names the conversation but the pane still shows another: nothing is typed or pressed", async () => {
  const page = await openPage();
  page.emit("messages", { data: { elements: page.threads["2-bob=="] } });
  page.pane = "2-bob==";
  const answer = await page.run(send("2-ann==", "For Ann"));
  assert.deepEqual([answer.ok, answer.retry, page.posted, page.typing], [false, false, undefined, undefined]);
  assert.match(answer.error, /not sent$/);
  const archive = await page.run(act("archive"));
  assert.deepEqual([archive.ok, archive.retry, page.pressed], [false, true, undefined]); // not done, so tried again
});

test("the worker hears of a message before its first word is typed, and unheard nothing is typed", async () => {
  const page = await openPage();
  await page.run(send("2-ann==", "Hello"));
  assert.deepEqual(page.typing, [{ id: 1, box: "" }]);
  const alone = await openPage({ workerGone: true });
  assert.match((await alone.run(send("2-ann==", "Hello"))).error, /not sent$/);
  assert.deepEqual([alone.posted, alone.box.own], [undefined, ""]);
});

test("while he is using the tab, or has words in its box, a job waits", async () => {
  const page = await openPage();
  page.focused = true;
  page.touch();
  assert.equal((await page.run(send("2-ann==", "x"))).retry, true);
  page.now += 61000; // the tab still in front, but he has walked away
  assert.equal((await page.run(send("2-ann==", "y"))).ok, true);
  page.box.own = "half a thou";
  assert.equal((await page.run(send("2-ann==", "z"))).retry, true);
  assert.equal(page.box.own, "half a thou");
});

test("a reply quotes the message it answers", async () => {
  const page = await openPage();
  const answer = await page.run(send("2-ann==", "Hello yourself", { reply_to_message_id: page.smid("2-ann==", "Hello there") }));
  assert.equal(answer.ok, true);
  assert.equal(page.posted[0].quoted, "Hello there");
  assert.match((await page.run(send("2-ann==", "To what?", { reply_to_message_id: "M2-ann==_gone" }))).error, /not sent$/);
  assert.equal(page.posted.length, 1);
});

// ---- Reactions and the menu ------------------------------------------------------------------------------------
for (const [where, emoji] of [["beside the message", "👏"], ["in the emoji keyboard", "❤"]]) {
  test("a reaction " + where + " goes on, is his in Bento, and comes off", async () => {
    const page = await openPage();
    const on = { source_message_id: page.smid("2-ann==", "Hello there"), emoji };
    assert.equal((await page.run(act("react", on))).ok, true);
    const pills = () => JSON.parse(page.sent.filter((r) => r.source_message_id === on.source_message_id).pop().reactions || "[]");
    assert.deepEqual([pills()[0].emoji.replace("\uFE0F", ""), pills()[0].mine], [emoji, true]);
    assert.equal((await page.run(act("react", on))).ok, true); // already there: not pressed again
    assert.equal(pills().length, 1);
    assert.equal((await page.run(act("react", { ...on, remove: true }))).ok, true);
    assert.deepEqual(pills(), []);
  });
}

test("a second reaction from the keyboard goes on the message it is for, not the one before", async () => {
  const page = await openPage();
  const [hello, hi] = page.threads["2-ann=="].map((m) => m.entityUrn);
  assert.equal((await page.run(act("react", { source_message_id: page.smid("2-ann==", "Hello there"), emoji: "👍" }))).ok, true);
  assert.equal((await page.run(act("react", { source_message_id: page.smid("2-ann==", "Hi Ann"), emoji: "😂" }))).ok, true);
  assert.deepEqual([page.reactions[hello], page.reactions[hi], page.wrong], [["👍"], ["😂"], undefined]);
});

test("a new reaction replaces his last one like Slack: new on first, then the old off (a2915)", async () => {
  const page = await openPage();
  const hello = page.threads["2-ann=="][0].entityUrn;
  const smid = page.smid("2-ann==", "Hello there");
  assert.equal((await page.run(act("react", { source_message_id: smid, emoji: "👍" }))).ok, true);
  // Picking ❤ replaces the 👍: ❤ goes on, then 👍 comes off, so he ends with ❤ alone.
  assert.equal((await page.run(act("react", { source_message_id: smid, emoji: "❤", replaces: ["👍"] }))).ok, true);
  assert.deepEqual(page.reactions[hello].map((e) => e.replace("\uFE0F", "")), ["❤"]);
  // A rerun of the same replace is harmless: ❤ is already on and 👍 already off.
  assert.equal((await page.run(act("react", { source_message_id: smid, emoji: "❤", replaces: ["👍"] }))).ok, true);
  assert.deepEqual(page.reactions[hello].map((e) => e.replace("\uFE0F", "")), ["❤"]);
});

test("a replacement LinkedIn won't show leaves the old reaction on (a2915)", async () => {
  const page = await openPage({ noReact: true });
  const hello = page.threads["2-ann=="][0].entityUrn;
  page.reactions[hello] = ["👍"]; // his from before; noReact means no click takes on the new ❤
  const smid = page.smid("2-ann==", "Hello there");
  assert.equal((await page.run(act("react", { source_message_id: smid, emoji: "❤", replaces: ["👍"] }))).ok, false);
  assert.deepEqual(page.reactions[hello], ["👍"]); // the old one is untouched, not lost with the new
});

test("a reaction pill that names its reactors stores the names, read-only (a2878)", async () => {
  const page = await openPage();
  const urn = page.threads["2-ann=="][0].entityUrn; // Ann's "Hello there", with a 👍 from two people
  page.reactors[urn] = { emoji: "👍", names: ["Ann Archer", "Bob Baker"] };
  page.emit("messages", { data: { elements: page.threads["2-ann=="] } }); // a fresh scrape reads the drawn pill
  await page.pass(2000);
  const smid = page.smid("2-ann==", "Hello there");
  const pill = JSON.parse(page.sent.filter((r) => r.source_message_id === smid).pop().reactions || "[]")[0];
  assert.deepEqual([pill.emoji.replace("️", ""), pill.count, pill.reactors], ["👍", 2, ["Ann Archer", "Bob Baker"]]);
  assert.equal(pill.mine, undefined); // others' reaction: not his, and the pill was never clicked
  assert.deepEqual([page.reactions[urn], page.wrong], [undefined, undefined]); // nothing reacted or actuated
});

test("a reaction pill that exposes no names stores no reactors (a2878)", async () => {
  const page = await openPage();
  const urn = page.threads["2-ann=="][0].entityUrn;
  page.reactors[urn] = { emoji: "😂", names: [] }; // a pill with just a count, nobody named
  page.emit("messages", { data: { elements: page.threads["2-ann=="] } });
  await page.pass(2000);
  const smid = page.smid("2-ann==", "Hello there");
  const pill = JSON.parse(page.sent.filter((r) => r.source_message_id === smid).pop().reactions || "[]")[0];
  assert.deepEqual([pill.emoji.replace("️", ""), pill.reactors], ["😂", undefined]);
});

test("the tab reports whether it can actually show its open conversation, not just hold its address (a3040)", async () => {
  const page = await openPage();
  // 2-ann==: its messages were observed on load, so the tab genuinely shows it.
  assert.equal(page.poke({ type: "BENTO_LI_LOOK" })().shown, true);
  // A conversation begun AFTER the tab loaded: drawn at its own address, but the page never fetched its
  // messages, so Bento has observed nothing of it. The URL names it, yet the tab cannot show it. This is why a
  // reaction on it was held forever ("waiting for the conversation to open in LinkedIn"): run() needs showing(cid).
  page.threads["2-new=="] = [message("2-new==", "n1", "ann", "Just started", START - 60000)];
  page.location.pathname = "/messaging/thread/2-new==/";
  assert.equal(page.poke({ type: "BENTO_LI_LOOK" })().open, "2-new==");
  assert.equal(page.poke({ type: "BENTO_LI_LOOK" })().shown, false);
});

test("a reaction LinkedIn doesn't show, or doesn't offer, is reported as failed", async () => {
  const deaf = await openPage({ noReact: true });
  const on = { source_message_id: deaf.smid("2-ann==", "Hello there"), emoji: "👏" };
  assert.equal((await deaf.run(act("react", on))).ok, false);
  assert.match((await deaf.run(act("react", { ...on, emoji: "🦄" }))).error, /doesn't offer/);
});

test("a reaction or an archive LinkedIn takes back before saving it is never called done", async () => {
  const page = await openPage({ undone: true });
  const on = { source_message_id: page.smid("2-ann==", "Hello there"), emoji: "👏" };
  assert.equal((await page.run(act("react", on))).ok, false);
  assert.equal((await page.run(act("archive"))).ok, false);
});

for (const [how, quirks] of [["stays in", {}], ["leaves", { leaves: true }]]) {
  test("an archive is done only once LinkedIn accepts it, when it " + how + " the pane", async () => {
    const page = await openPage(quirks);
    assert.equal((await page.run(act("archive"))).ok, true);
    assert.ok(page.answeredAt >= page.acceptedAt, String(page.answeredAt - page.acceptedAt));
    for (const no of [{ undone: true }, { other: "2-bob==" }, { category: "STARRED" }]) {
      assert.equal((await (await openPage({ ...quirks, ...no })).run(act("archive"))).ok, false, JSON.stringify(no));
    }
  });
}

test("read is answered only once LinkedIn has had 5 seconds to save it", async () => {
  const page = await openPage();
  const asked = page.now;
  assert.equal((await page.run(act("read"))).ok, true);
  assert.ok(page.answeredAt - asked >= 5000);
});

test("read presses Mark as read in an open conversation marked unread, and nothing in one already read (a2913)", async () => {
  const page = await openPage();
  assert.equal((await page.run(act("read"))).ok, true);
  assert.equal(page.pressed, undefined);
  assert.equal((await page.run(act("unread"))).ok, true);
  assert.equal(page.markedUnread, "2-ann==");
  assert.deepEqual(await page.run(act("read")), { ok: true, retry: false, error: "" });
  assert.deepEqual([page.pressed, page.markedUnread], ["Mark as read", ""]);
});

test("a read LinkedIn doesn't show is reported as failed, and a kind with no such mark is read by opening it (a2913)", async () => {
  const stuck = await openPage({ stuck: true });
  stuck.markedUnread = "2-ann==";
  const answer = await stuck.run(act("read"));
  assert.deepEqual([answer.ok, stuck.pressed], [false, "Mark as read"]);
  const plain = await openPage({ noMarks: true });
  assert.equal((await plain.run(act("read"))).ok, true);
  plain.emit("conversations", { data: { elements: [{ entityUrn: convUrn("2-ann=="), unreadCount: 1, read: false }] } });
  assert.equal((await plain.run(act("read"))).ok, false); // LinkedIn says it is still unread
});

test("nothing is called done in a conversation LinkedIn did not open and does not list", async () => {
  const page = await openPage(); // LinkedIn opened Ann's instead
  const lost = { thread_id: "linkedin:2-lost==" };
  for (const verb of ["archive", "delete", "unread"]) {
    const answer = await page.run(act(verb, lost));
    assert.deepEqual([answer.ok, answer.retry], [false, false], verb);
  }
  assert.equal((await page.run(send("2-lost==", "Hi"))).ok, false);
  assert.deepEqual([page.pressed, page.posted], [undefined, undefined]);
  // One LinkedIn still lists only hasn't opened yet.
  const slow = await page.run(act("archive", { thread_id: "linkedin:2-bob==" }));
  assert.deepEqual([slow.ok, slow.retry], [false, true]);
});

test("archive, unarchive and mark unread press exactly that item, and a second time change nothing", async () => {
  const page = await openPage();
  assert.equal((await page.run(act("archive"))).ok, true);
  assert.deepEqual([page.pressed, page.archived["2-ann=="]], ["Archive", true]);
  assert.equal((await page.run(act("archive"))).ok, true);
  assert.equal(page.archived["2-ann=="], true);
  assert.equal((await page.run(act("unarchive"))).ok, true);
  assert.equal(page.archived["2-ann=="], false);
  assert.equal((await page.run(act("unread"))).ok, true);
  assert.equal(page.markedUnread, "2-ann==");
  const stuck = await openPage({ stuck: true });
  assert.equal((await stuck.run(act("archive"))).ok, false);
});

test("the menu works in a background tab, where the page leaves an open one empty", async () => {
  const page = await openPage();
  page.hidden = true;
  for (const verb of ["unread", "archive", "unarchive", "delete"]) assert.equal((await page.run(act(verb))).ok, true, verb);
  assert.deepEqual(page.deleted, ["2-ann=="]);
});

test("delete answers LinkedIn's own question, and cancels one it doesn't know", async () => {
  const page = await openPage();
  assert.equal((await page.run(act("delete"))).ok, true);
  assert.deepEqual(page.deleted, ["2-ann=="]);
  const odd = await openPage({ oddAnswer: "Report and leave" });
  assert.match((await odd.run(act("delete"))).error, /nothing was deleted/);
  assert.deepEqual([odd.deleted, odd.asking], [[], false]); // it pressed Cancel
  const unasked = await openPage({ unasked: true }); // the page moved on, and LinkedIn was never asked
  assert.equal((await unasked.run(act("delete"))).ok, false);
});

test("a kind whose menu has no Delete is archived instead, and says so (a2888)", async () => {
  const page = await openPage({ noDelete: true });
  const r = await page.run(act("delete"));
  assert.equal(r.ok, true); // archive takes it out of the inbox just as the delete asked
  assert.match(r.error, /archived it instead/);
  assert.equal(page.archived["2-ann=="], true);
  assert.deepEqual(page.deleted, []); // there was no Delete to press, so nothing was deleted
});

test("Delete drawn a poll late is waited for, not mistaken for a missing one (a2888)", async () => {
  const page = await openPage({ deleteDrawsLate: true }); // the menu opens without Delete, which draws in one poll later
  const r = await page.run(act("delete"));
  assert.equal(r.ok, true); // it waited for Delete to appear rather than settling and falling back to archive
  assert.deepEqual([page.deleted, page.archived["2-ann=="]], [["2-ann=="], undefined]);
});

test("a menu offering neither Delete nor Archive fails terminally and removes nothing (a2888)", async () => {
  const page = await openPage({ noDelete: true, noArchive: true });
  const r = await page.run(act("delete"));
  assert.equal(r.ok, false);
  assert.equal(r.retry, false); // terminal: Bento rolls back rather than holding forever
  assert.match(r.error, /neither delete nor archive/);
  assert.deepEqual([page.deleted, page.archived["2-ann=="]], [[], undefined]);
});

test("an archive fallback LinkedIn never confirms is reported failed, not as a delete (a2888)", async () => {
  const page = await openPage({ noDelete: true, stuck: true }); // Archive is offered but clicking it changes nothing
  const r = await page.run(act("delete"));
  assert.equal(r.ok, false);
  assert.match(r.error, /didn't confirm archiving/);
  assert.deepEqual([page.deleted, page.archived["2-ann=="]], [[], undefined]);
});

test("a visible but unfocused window, its open menu left empty, is nudged so the delete goes through (a2888)", async () => {
  const page = await openPage({ menuNeedsNudge: true }); // not hidden, but LinkedIn draws no items until the fade-in starts
  const r = await page.run(act("delete"));
  assert.equal(r.ok, true); // the nudge now fires whenever the open menu is empty, not only in a hidden tab
  assert.deepEqual(page.deleted, ["2-ann=="]);
});

test("an InMail drawn with no message list is still recognised as open and deleted (a2888)", async () => {
  const page = await openPage({ spinmail: true }); // LinkedIn draws it in .msg-spinmail-thread-presenter
  const r = await page.run(act("delete"));
  assert.equal(r.ok, true); // showing() now finds the sponsored-mail pane, so the menu is driven
  assert.deepEqual(page.deleted, ["2-ann=="]);
});

test("an archived conversation leaves Bento's inbox list and comes back when it is moved back", async () => {
  const page = await openPage();
  const listed = async () => { await page.pass(5000); return page.truths.at(-1).includes(page.last("2-ann==", "L").source_message_id); };
  assert.equal(await listed(), true);
  await page.run(act("archive"));
  assert.equal(await listed(), false);
  page.archived["2-ann=="] = false; // the menu says "Archive" again, though LinkedIn has it archived
  assert.equal((await page.run(act("unarchive"))).ok, false);
  page.archived["2-ann=="] = true;
  await page.run(act("unarchive"));
  assert.equal(await listed(), true);
});

// ---- Another chat on the same page ------------------------------------------------------------------------------
// Every job, with a chat to someone else open in front of the right one, and its window's class names known or not.
for (const [which, cls] of [["LinkedIn's floating window", ".msg-overlay-conversation-bubble"], ["a window of unknown name", ".something-new"]]) {
  for (const blank of [false, true]) {
    test("every job stays out of " + which + (blank ? ", with a new message started in it" : ""), async () => {
      const page = await openPage();
      page.emit("messages", { data: { elements: page.threads["2-cat=="] } });
      page.floats = [{ cid: "2-cat==", cls, blank }];
      const hello = page.smid("2-ann==", "Hello there");
      assert.equal((await page.run(send("2-ann==", "For Ann only"))).ok, true);
      assert.equal((await page.run(send("2-ann==", "And this", { reply_to_message_id: hello }))).ok, true);
      assert.deepEqual(page.posted.map((p) => [p.cid, p.words]), [["2-ann==", "For Ann only"], ["2-ann==", "And this"]]);
      assert.equal((await page.run(act("react", { source_message_id: hello, emoji: "👍" }))).ok, true);
      assert.equal((await page.run(act("react", { source_message_id: hello, emoji: "👍", remove: true }))).ok, true);
      for (const verb of ["unread", "archive", "unarchive", "delete"]) assert.equal((await page.run(act(verb))).ok, true, verb);
      assert.deepEqual([page.wrong, page.floatBox.own, page.deleted], [undefined, "", ["2-ann=="]]);
    });
  }
}

test("a conversation shown only in a floating window is not the open one: nothing is typed", async () => {
  const page = await openPage();
  page.emit("messages", { data: { elements: page.threads["2-cat=="] } });
  page.floats = [{ cid: "2-ann==", cls: ".msg-overlay-conversation-bubble" }];
  page.pane = "2-cat==";
  assert.match((await page.run(send("2-ann==", "For Ann"))).error, /not sent$/);
  assert.deepEqual([page.posted, page.wrong, page.floatBox.own, page.box.own], [undefined, undefined, "", ""]);
});

test("words he is writing in a floating window hold a job back", async () => {
  const page = await openPage();
  page.floats = [{ cid: "2-cat==", cls: ".msg-overlay-conversation-bubble" }];
  page.floatBox.own = "half a thou";
  assert.equal((await page.run(send("2-ann==", "x"))).retry, true);
  assert.equal(page.floatBox.own, "half a thou");
});

test("if the message box doesn't take the cursor, nothing is typed anywhere", async () => {
  const page = await openPage({ focusStolen: true });
  assert.match((await page.run(send("2-ann==", "Hello"))).error, /not sent$/);
  assert.deepEqual([page.posted, page.box.own], [undefined, ""]);
});

test("a message he sends from a floating window is never filed under the conversation behind it", async () => {
  const page = await openPage();
  page.floats = [{ cid: "2-cat==", cls: ".msg-overlay-conversation-bubble" }];
  const made = message("2-cat==", "f1", ME, "Meant for Cat", page.now);
  page.emit("created", { value: { ...made, sender: undefined, conversation: undefined } });
  await page.pass(1000);
  assert.equal(page.sent.some((r) => r.body_text === "Meant for Cat"), false); // nor under one made up from its own id
  page.emit("messages", { data: { elements: [made] } }); // the page's own data then says where it went
  await page.pass(1000);
  assert.equal(page.rows("2-cat==", "M").filter((r) => r.body_text === "Meant for Cat").length, 1);
});

// ---- The history walk -------------------------------------------------------------------------------------------
// The worker tells one tab to walk (linkedin-worker.test.js). The poke every tab gets starts none.
const startWalk = (page, before = page.now + 2000) => page.poke({ type: "BENTO_LI_WALK", before })();

test("the poke every tab gets doesn't start a walk, nor does word that comes too late", async () => {
  const page = await openPage();
  page.poke({ type: "BENTO_SCRAPE_NOW" });
  await page.pass(60000);
  assert.equal(startWalk(page, page.now - 1).started, false); // a tab Chrome had frozen: another has been picked
  await page.pass(60000);
  assert.deepEqual(page.opened, []);
  assert.equal(startWalk(page).started, true);
});

test("the walk collects a read conversation, never opens an unread one, and goes back", async () => {
  const page = await openPage();
  startWalk(page);
  await page.pass(120000);
  assert.deepEqual(page.opened, ["2-bob==", "2-ann=="]);
  assert.ok(page.rows("2-bob==", "M").some((r) => r.body_text === "Older note"));
  startWalk(page);
  await page.pass(120000);
  assert.equal(page.opened.length, 2); // collected already
});

// Conversations the page's data holds, each {who, more, listed}; all read, with one message.
function addConversations(page, list) {
  list.forEach(({ cid, who, name, listed, more }, i) => {
    PEOPLE[who] = name;
    page.threads[cid] = [message(cid, cid.slice(2, 5), who, "Hey " + cid, page.now - (i + 1) * 1000)];
    page.convs[cid] = conversation(cid, [who], page.threads[cid][0], more);
    if (!listed) page.unlisted[cid] = true;
  });
  page.emit("conversations", { data: { elements: list.map((c) => page.convs[c.cid]) } });
}
const pass = async (page) => { startWalk(page); await page.pass(120000); };

test("the walk counts a conversation of a single message as collected, and doesn't open it again", async () => {
  const page = await openPage();
  addConversations(page, [{ cid: "2-one==", who: "one", name: "Una Uno", listed: true }]);
  await pass(page);
  assert.equal(page.opened.filter((c) => c === "2-one==").length, 1);
  assert.equal(page.store[MARKS]["2-one=="].whole, true);
  assert.deepEqual([page.diags.filter((d) => d.type === "linkedin-walk").pop()].map((d) => [d.opened, d.missed]), [[3, 0]]); // with Bob's and the one already open
  await pass(page);
  assert.equal(page.opened.filter((c) => c === "2-one==").length, 1);
});

test("conversations with no row in the list don't use up the walk's turns, and the inbox goes first", async () => {
  const page = await openPage();
  const away = (n) => ({ cid: "2-ar" + n + "==", who: "ar" + n, name: "Archie " + "abcd"[n], more: { categories: ["ARCHIVE"] } });
  addConversations(page, [away(0), away(1), away(2), { ...away(3), listed: true }]);
  await pass(page);
  assert.deepEqual(page.opened.slice(0, 3), ["2-bob==", "2-ann==", "2-ar3=="]); // newest, but put away on LinkedIn
  assert.equal(page.diags.filter((d) => d.type === "linkedin-walk").pop().missed, 0);
});

// ---- Archived conversations ---------------------------------------------------------------------------------------
// They have no row in the list. The page names one to the worker, which loads the tab on it and tells it to walk there.
const ARCHIVED = { categories: ["ARCHIVE"] };

// A page with Old Olga's archived conversation of ``count`` messages, and nothing else left to collect.
async function archivedPage(count, more) {
  const page = await openPage();
  addConversations(page, [{ cid: "2-old==", who: "old", name: "Olga Old", more: { ...ARCHIVED, ...more } }]);
  const newest = page.threads["2-old=="][0];
  page.threads["2-old=="] = Array.from({ length: count - 1 }, (_, i) =>
    message("2-old==", "o" + i, i % 2 ? ME : "old", "Old line " + i, newest.deliveredAt - (count - 1 - i) * 3600000)).concat(newest);
  page.long["2-old=="] = { drawn: PAGE };
  await pass(page);
  page.visit = async (ms = 120000) => {
    page.go("2-old==");
    page.poke({ type: "BENTO_LI_WALK", cid: "2-old==", before: page.now + 2000 });
    await page.pass(ms);
  };
  return page;
}

test("an archived conversation's whole history is collected, one visit to it, then it is left alone", async () => {
  const page = await archivedPage(44); // LinkedIn gives it as 20, 20 and 4
  assert.equal(page.rows("2-old==", "M").length, 1);
  assert.deepEqual(page.asked, ["2-old=="]);
  await page.visit();
  assert.deepEqual([page.rows("2-old==", "M").length, page.store[MARKS]["2-old=="].whole], [44, true]);
  assert.equal(page.opened.at(-1), "2-old=="); // the worker takes the tab back, not the page
  assert.deepEqual(page.store.bentoLinkedinArchivedTries, {});
  const inbox = new Set(page.truths.flat());
  assert.equal(page.sent.some((r) => r.source_thread_id === "2-old==" && inbox.has(r.source_message_id)), false);
  await pass(page);
  assert.equal(page.asked.length, 1);
});

test("an archived conversation that is unread, spam or an ad is never asked for", async () => {
  for (const more of [{ unreadCount: 1, read: false }, { categories: ["ARCHIVE", "SPAM"] }, { conversationTypeText: { text: "Sponsored" } }]) {
    assert.equal((await archivedPage(5, more)).asked, undefined, JSON.stringify(more));
  }
});

test("an archived conversation that never comes up is given a rest after three visits, over page loads", async () => {
  const page = await archivedPage(5);
  page.slow["2-old=="] = 99;
  for (let i = 0; i < 5; i++) {
    const asked = page.asked.length;
    await pass(page);
    if (page.asked.length > asked) await page.visit();
  }
  assert.equal(page.store.bentoLinkedinArchivedTries["2-old=="].n, 3);
  const asked = page.asked.length;
  await pass(page);
  assert.equal(page.asked.length, asked);
  await page.pass(24 * 3600 * 1000);
  await pass(page);
  assert.equal(page.asked.length, asked + 1);
});

test("a visit gives way to something he asked for, and the tab says when he has used it or a chat is unread", async () => {
  const page = await archivedPage(200);
  await page.visit(6000);
  const look = (more) => page.poke({ type: "BENTO_LI_LOOK", ...more })();
  assert.deepEqual([look().walking, look().touched, look({ about: "2-cat==" }).unread, look({ about: "2-ann==" }).unread], [true, false, true, false]);
  look({ wanted: true });
  await page.pass(15000);
  assert.deepEqual([look().busy, page.store[MARKS]["2-old=="]?.whole || false], ["", false]);
  page.touch();
  assert.equal(look().touched, true);
});

test("the walk scrolls to the oldest message, in a list the page draws from the bottom up", async () => {
  const page = await openPage();
  const tops = [];
  page.scrolled = (top) => tops.push(top);
  await pass(page);
  assert.ok(tops.length && tops.every((top) => top === -900), String(tops));
});

test("a conversation that is slow to open is tried on later passes, but only so often", async () => {
  const page = await openPage();
  page.slow["2-bob=="] = 1;
  await pass(page);
  assert.equal(page.store[MARKS]?.["2-bob=="], undefined);
  assert.equal(page.opened.pop(), "2-ann=="); // and the tab isn't left there
  await pass(page);
  assert.ok(page.store[MARKS]["2-bob=="]);
  const never = await openPage();
  never.slow["2-bob=="] = 99;
  for (let i = 0; i < 6; i++) await pass(never);
  assert.equal(never.opened.filter((c) => c === "2-bob==").length, 3);
});

test("the walk never opens an unread conversation: not by a namesake's row, nor one written to meanwhile", async () => {
  const page = await openPage(); // Cat's is unread, and its row doesn't say so
  addConversations(page, [{ cid: "2-cta==", who: "cta", name: "Cat Cole", more: { categories: ["ARCHIVE"] } }]);
  await pass(page);
  assert.equal(page.opened.includes("2-cat=="), false);
  const late = await openPage();
  addConversations(late, [{ cid: "2-one==", who: "one", name: "Una Uno", listed: true }]);
  startWalk(late);
  await late.pass(3000);
  assert.deepEqual(late.opened, ["2-one=="]);
  late.realtime.progress("data: " + JSON.stringify({ result: message("2-bob==", "b9", "bob", "New!", late.now) }) + "\n");
  await late.pass(120000);
  assert.equal(late.opened.includes("2-bob=="), false);
});

// Bob's conversation made ``count`` messages long, one every ``hours``; his is the only one the walk has to do.
async function longPage(count, { hours = 1, ...held } = {}) {
  const page = await openPage();
  const newest = page.threads["2-bob=="].at(-1);
  page.threads["2-bob=="] = Array.from({ length: count - 1 }, (_, i) =>
    message("2-bob==", "h" + i, i % 2 ? ME : "bob", "Line " + i, newest.deliveredAt - (count - 1 - i) * hours * 3600000)).concat(newest);
  page.long["2-bob=="] = { drawn: PAGE, ...held };
  page.unlisted["2-ann=="] = true;
  page.bobs = () => page.rows("2-bob==", "M").length;
  page.visits = () => page.opened.filter((c) => c === "2-bob==").length;
  return page;
}

for (const cached of [false, true]) {
  test("a conversation longer than one pass is carried on where the last one stopped" + (cached ? ", when the page kept what it had" : ""), async () => {
    const page = await longPage(170, { cached });
    await pass(page);
    assert.deepEqual([page.bobs(), page.store[MARKS]["2-bob=="].whole], [80, false]);
    await pass(page);
    assert.deepEqual([page.bobs(), page.store[MARKS]["2-bob=="].whole], [140, false]);
    await pass(page);
    assert.deepEqual([page.bobs(), page.store[MARKS]["2-bob=="].whole], [170, true]);
    await pass(page);
    assert.equal(page.visits(), 3); // nothing left to collect
    const rows = page.rows("2-bob==", "M");
    assert.equal(rows.some((r) => r.unread), false);
    const inbox = new Set(page.truths.flat());
    assert.equal(rows.some((r) => inbox.has(r.source_message_id)), false);
    // The conversation open before is still known when the page draws it again from what it kept.
    page.long["2-ann=="] = { drawn: PAGE, cached: true, heard: true };
    page.go("2-ann==");
    assert.equal((await page.run(send("2-ann==", "Still here"))).ok, true);
  });
}

for (const count of [PAGE, 2 * PAGE, 4 * PAGE]) {
  test("a conversation of exactly " + count + " messages, ending where a page does, is collected whole", async () => {
    const page = await longPage(count);
    for (let i = 0; i < 3; i++) await pass(page);
    assert.deepEqual([page.bobs(), page.store[MARKS]["2-bob=="].whole], [count, true]);
    assert.ok(page.visits() <= 2, String(page.visits()));
  });
}

test("a walk cut short leaves no mark that it is done, and the next one finishes", async () => {
  const page = await longPage(50);
  startWalk(page);
  await page.pass(6000);
  page.touch(); // he is back at the tab
  await page.pass(120000);
  const mark = page.store[MARKS]?.["2-bob=="];
  assert.ok(page.bobs() < 50);
  assert.equal(!!(mark && mark.whole), false);
  await pass(page);
  assert.deepEqual([page.bobs(), page.store[MARKS]["2-bob=="].whole], [50, true]);
});

test("what Bento couldn't store isn't marked as collected, and is sent again", async () => {
  const page = await longPage(50, { cached: true });
  page.down = true;
  await pass(page);
  assert.equal(page.store[MARKS]?.["2-bob=="], undefined);
  page.down = false;
  await pass(page);
  assert.deepEqual([page.bobs(), page.store[MARKS]["2-bob=="].whole], [50, true]);
});

test("older messages stop at the account's lookback, and go on if it is made longer", async () => {
  const page = await longPage(100, { hours: 24 });
  page.lookback = 30;
  await pass(page);
  assert.equal(page.bobs(), 40); // the page that reaches 30 days back is the last
  await pass(page);
  assert.equal(page.visits(), 1);
  page.lookback = 0;
  await pass(page);
  assert.equal(page.bobs(), 100);
});

test("with no lookback to go by, Bento being down, nothing is opened", async () => {
  const page = await longPage(50);
  page.lookback = null;
  await pass(page);
  assert.deepEqual(page.opened, []);
});

test("a new message in a collected conversation is caught up with, not walked all the way back again", async () => {
  const page = await longPage(70);
  await pass(page);
  await pass(page);
  assert.equal(page.store[MARKS]["2-bob=="].whole, true);
  const before = page.long["2-bob=="].asked;
  const said = message("2-bob==", "n1", ME, "One more", page.now);
  page.threads["2-bob=="].push(said);
  page.realtime.progress("data: " + JSON.stringify({ result: said }) + "\n");
  await page.pass(1000);
  await pass(page);
  assert.equal(page.long["2-bob=="].asked, before);
  assert.deepEqual([page.bobs(), page.store[MARKS]["2-bob=="].whole], [71, true]);
  const visits = page.visits();
  await pass(page);
  assert.equal(page.visits(), visits);
});

test("a list that never gives the older messages it had before isn't taken for the start of the conversation", async () => {
  const page = await longPage(170);
  await pass(page);
  page.long["2-bob=="].stuck = true;
  await pass(page);
  assert.equal(page.store[MARKS]["2-bob=="].whole, false);
  page.long["2-bob=="].stuck = false;
  for (let i = 0; i < 2; i++) await pass(page);
  assert.deepEqual([page.bobs(), page.store[MARKS]["2-bob=="].whole], [170, true]);
});

test("with the network gone, no older messages coming isn't taken for the start of the conversation", async () => {
  const page = await longPage(50);
  Object.assign(page.long["2-bob=="], { stuck: true });
  page.online = false;
  await pass(page);
  assert.equal(page.store[MARKS]["2-bob=="].whole, false);
  page.online = true;
  page.long["2-bob=="].stuck = false;
  await pass(page);
  assert.deepEqual([page.bobs(), page.store[MARKS]["2-bob=="].whole], [50, true]);
});

const lastWalk = (page) => page.diags.filter((d) => d.type === "linkedin-walk").pop();

test("a conversation isn't marked while a message on screen is unknown to Bento, and the walk counts it", async () => {
  const page = await longPage(20, { unheard: true });
  await pass(page);
  assert.equal(page.store[MARKS]?.["2-bob=="], undefined);
  assert.deepEqual([lastWalk(page).opened, lastWalk(page).unheard], [1, 1]);
  page.long["2-bob=="].unheard = false;
  await pass(page);
  assert.deepEqual([page.bobs(), page.store[MARKS]["2-bob=="].whole, lastWalk(page).unheard], [20, true, 0]);
});

test("one that never becomes known is tried on a few passes, and doesn't take the others' turns for good", async () => {
  const page = await longPage(20, { unheard: true });
  for (let i = 0; i < 6; i++) await pass(page);
  assert.equal(page.visits(), 3);
});

test("messages drawn before their data arrives are waited for", async () => {
  const page = await longPage(20, { late: 8000 });
  await pass(page);
  assert.deepEqual([page.bobs(), page.store[MARKS]["2-bob=="].whole, lastWalk(page).unheard], [20, true, 0]);
});

test("an unknown page further up stops the walk there, and what was marked below it stands", async () => {
  const page = await longPage(60, { unheardAbove: true });
  await pass(page);
  const mark = page.store[MARKS]["2-bob=="];
  assert.deepEqual([page.bobs(), mark.whole, lastWalk(page).unheard], [20, false, 1]);
  page.long["2-bob=="].unheardAbove = false;
  await pass(page);
  assert.deepEqual([page.bobs(), page.store[MARKS]["2-bob=="].whole], [60, true]);
});

test("with the conversation gone from the page, another chat's words are never taken for proof of a send", async () => {
  const page = await openPage({ silent: true, undrawn: true });
  page.floats = [{ cid: "2-cat==", cls: ".msg-overlay-conversation-bubble" }];
  const job = page.poke({ type: "BENTO_LI_RUN", job: send("2-ann==", "Same words") });
  while (!page.posted) await page.pass(100);
  page.pane = "2-none==";
  page.threads["2-cat=="].push(message("2-cat==", "9same", ME, "Same words", page.now));
  page.floats = [{ cid: "2-cat==", cls: ".msg-overlay-conversation-bubble" }];
  await page.pass(60000);
  assert.equal(job().ok, false);
});

test("a job's answer says whether he used the tab meanwhile", async () => {
  const page = await openPage();
  page.touch();
  await page.pass(61000); // long enough ago: the tab is free
  assert.equal((await page.run(send("2-ann==", "Untouched"))).touched, undefined);
  const job = page.poke({ type: "BENTO_LI_RUN", job: send("2-ann==", "Touched") });
  await page.pass(100);
  page.touch();
  await page.pass(60000);
  assert.equal(job().touched, true);
});

test("two identical messages in one second are both kept, whichever is heard of first", async () => {
  const at = START - 5000;
  const twins = [message("2-ann==", "t1", "ann", "Ha", at), message("2-ann==", "t2", "ann", "Ha", at + 300)];
  const ids = async (order) => {
    const page = await openPage();
    for (const twin of order) {
      page.emit("messages", { data: { elements: [twin] } });
      await page.pass(5000);
    }
    return page.rows("2-ann==", "M").filter((r) => r.body_text === "Ha").map((r) => r.source_message_id).sort();
  };
  const [alone] = await ids([twins[1]]);
  const both = await ids(twins);
  assert.equal(both.length, 2);
  assert.ok(both.includes(alone), "one of them keeps the id it has when it is the only one");
  assert.deepEqual(await ids([twins[1], twins[0]]), both);
  assert.equal((await ids([twins[0], message("2-ann==", "t1-again", "ann", "Ha", at)])).length, 1, "one message under two names");
});

test("a still-sending own bubble is skipped until it settles, so a send stores once, not twice (a2874)", async () => {
  const at = START - 5000;
  // The render LinkedIn draws the instant Scott hits Send: his own words, but no settled msg_message urn
  // yet and no deliveredAt. The settled bubble that replaces it carries both; harvesting the optimistic one
  // too stored the message twice (the a2874 duplicate). "Fresh send" is not in openPage's default thread.
  const optimistic = { body: { text: "Fresh send" }, createdAt: at,
    sender: { hostIdentityUrn: "urn:li:fsd_profile:" + ME }, conversation: { entityUrn: convUrn("2-ann==") }, reactionSummaries: [] };
  const settled = message("2-ann==", "sent1", ME, "Fresh send", at + 3000);
  const own = async (order) => {
    const page = await openPage();
    for (const node of order) { page.emit("messages", { data: { elements: [node] } }); await page.pass(5000); }
    return page.rows("2-ann==", "M").filter((r) => r.body_text === "Fresh send" && r.from_address === "self");
  };
  assert.equal((await own([optimistic])).length, 0, "the optimistic still-sending render is not stored");
  assert.equal((await own([optimistic, settled])).length, 1, "once it settles, exactly one copy is stored");
  assert.equal((await own([settled])).length, 1, "a settled send stores normally");
});

test("a send is one message in Bento though LinkedIn's answer to it gives a later time than its own data (a2934)", async () => {
  // Live, 2027-01-01: the answer to the send said .969, and the page's stream and every later read said .698. Here the
  // two fall either side of a second, which is when the id, made from the second, came out different.
  const at = START - 5000;
  const real = message("2-ann==", "fwd1", ME, "Forwarded from Bob", at + 900);
  const answer = { ...real, sender: undefined, deliveredAt: at + 1171 };
  const sentRows = async (...told) => {
    const page = await openPage();
    for (const [kind, json] of told) { page.emit(kind, json); await page.pass(5000); }
    // Every id Bento was ever handed, since the server keeps each one.
    return [...new Set(page.sent.filter((r) => r.source_message_id.startsWith("M") && r.body_text === "Forwarded from Bob")
      .map((r) => r.source_message_id + " " + r.ts))];
  };
  const created = ["created", { value: answer }];
  const data = ["messages", { data: { elements: [real] } }];
  const alone = await sentRows(data);
  assert.equal(alone.length, 1);
  assert.deepEqual(await sentRows(created, data), alone, "the answer heard first");
  assert.deepEqual(await sentRows(data, created), alone, "the answer heard last");
});

test("skip is narrow: a delivered own bubble and any incoming bubble are never dropped (a2874)", async () => {
  const at = START - 5000;
  // Skip ONLY the pre-ack own render. A delivered own bubble (deliveredAt set, even without a urn) must still
  // store -- a sent message is never lost -- and an incoming bubble is never Scott's send, so never skipped.
  const deliveredNoUrn = { body: { text: "Landed ok" }, deliveredAt: at,
    sender: { hostIdentityUrn: "urn:li:fsd_profile:" + ME }, conversation: { entityUrn: convUrn("2-ann==") }, reactionSummaries: [] };
  const incomingNoUrn = { body: { text: "From Ann now" }, createdAt: at,
    sender: { hostIdentityUrn: "urn:li:fsd_profile:ann" }, conversation: { entityUrn: convUrn("2-ann==") }, reactionSummaries: [] };
  const rowsFor = async (node, body) => {
    const page = await openPage();
    page.emit("messages", { data: { elements: [node] } });
    await page.pass(5000);
    return page.rows("2-ann==", "M").filter((r) => r.body_text === body);
  };
  assert.equal((await rowsFor(deliveredNoUrn, "Landed ok")).length, 1, "a delivered own bubble is stored");
  assert.equal((await rowsFor(incomingNoUrn, "From Ann now")).length, 1, "an incoming bubble is stored");
});

test("a send is still confirmed after many others in the same tab", async () => {
  const page = await openPage();
  for (let i = 0; i < 30; i++) page.emit("created", { value: message("2-bob==", "many" + i, ME, "Again", page.now + i) });
  assert.equal((await page.run(send("2-ann==", "Once more"))).ok, true);
  const unproven = await openPage({ silent: true, undrawn: true }); // neither shown as sent nor said to be
  for (let i = 0; i < 30; i++) unproven.emit("created", { value: message("2-ann==", "old" + i, ME, "Once more", unproven.now + i) });
  const job = unproven.poke({ type: "BENTO_LI_RUN", job: send("2-ann==", "Once more") });
  while (!unproven.posted) await unproven.pass(100);
  await unproven.pass(60000);
  assert.equal(job().ok, false, "earlier ones are no proof of this one");
});

test("mute and unmute press exactly that, count only once the menu shows it, and aren't pressed when already so", async () => {
  const page = await openPage();
  for (const [action, words, muted] of [["mute", "Mute", true], ["unmute", "Unmute", false]]) {
    assert.equal((await page.run(act(action))).ok, true, action);
    assert.deepEqual([page.pressed, !!page.muted["2-ann=="]], [words, muted]);
    page.pressed = "";
    assert.equal((await page.run(act(action))).ok, true, action + " again");
    assert.equal(page.pressed, "");
  }
  const stuck = await openPage({ stuck: true });
  assert.equal((await stuck.run(act("mute"))).ok, false);
  assert.equal(stuck.pressed, "Mute");
});

test("the marks of earlier builds are cleared away", async () => {
  const page = await longPage(20);
  Object.assign(page.store, { bentoLinkedinWalked: { "2-bob==": 9e9 }, bentoLinkedinCollected: { "2-bob==": 9e9 },
    bentoLinkedinHistory: { "2-bob==": { at: 9e9, back: 0, whole: true } } });
  await pass(page);
  assert.deepEqual(Object.keys(page.store), [MARKS]);
  assert.equal(page.visits(), 1);
});

test("the walk doesn't start in front of him, and gives way to something he asked for", async () => {
  const page = await openPage();
  page.focused = true;
  startWalk(page);
  await page.pass(60000);
  assert.deepEqual(page.opened, []);
  page.focused = false;
  startWalk(page);
  await page.pass(1000);
  assert.equal(startWalk(page).started, false); // one at a time
  const look = page.poke({ type: "BENTO_LI_LOOK" })();
  assert.deepEqual([look.walking, look.front], [true, false]);
  assert.match(look.busy, /still running/);
  await page.pass(5000);
  assert.equal(page.poke({ type: "BENTO_LI_LOOK" })().walking, true); // only asked: it goes on
  page.poke({ type: "BENTO_LI_LOOK", wanted: true });
  await page.pass(15000);
  assert.equal(page.poke({ type: "BENTO_LI_LOOK" })().busy, "");
});

// ---- A message to someone new (a2869) -----------------------------------------------------------------------
const found = (type, id, title, headline) => ({ type, targetEntityViewModel: { title: { text: title }, subtitle: { text: headline },
  entity: id ? { "*profile": "urn:li:fsd_profile:" + id } : { conversation: convUrn("2-grp==") } } });
const PICKED = { thread_id: "linkedin:new:ACoAdee", to: "Dee Dunn" };

// The page as the worker leaves it for a new message: LinkedIn's form, opened on one person's profile id.
async function openForm(compose, quirks, id = "ACoAdee") {
  const page = await openPage(quirks);
  page.compose = compose;
  Object.assign(page.location, { pathname: "/messaging/compose/", search: id ? "?recipient=" + id : "" });
  return page;
}

test("people search: who LinkedIn finds is handed back in its order, and nobody is picked or written to", async () => {
  const page = await openForm({}, {}, "");
  page.people = [found("GROUP_THREADS", "", "Dee, Bob, and Owen", "Group Message"), found("CONNECTIONS", "ACoAdee", "Dee Dunn \u2022 1st", "Baker"),
    found("PEOPLE", "ACoAother", "Dee Dunn \u2022 3rd+", "Surgeon"), found("PEOPLE", ME, "Owen Keller", "Himself"), found("COWORKERS", "ACoAdee", "Dee Dunn \u2022 1st", "Baker")];
  const answer = await page.run({ people: "Dee Dunn" });
  assert.deepEqual(JSON.parse(JSON.stringify(answer)), { ok: true, retry: false, error: "", people: [
    { id: "ACoAdee", name: "Dee Dunn", headline: "Baker", connected: true }, { id: "ACoAother", name: "Dee Dunn", headline: "Surgeon", connected: false }] });
  assert.deepEqual(page.looked, ["Dee Dunn", ""]); // typed, then cleared
  assert.equal(page.posted, undefined);
});

test("people search: an answer to another name isn't taken for this one, and silence is said", async () => {
  for (const quirks of [{ otherName: "Dee" }, { noSearch: true }]) {
    const page = await openForm({}, quirks, "");
    page.people = [found("CONNECTIONS", "ACoAdee", "Dee Dunn \u2022 1st", "Baker")];
    const answer = await page.run({ people: "Dee Dunn" });
    assert.deepEqual([answer.ok, answer.retry, answer.people], [false, false, undefined]);
    assert.match(answer.error, /didn't answer/);
  }
});

test("a new message goes to the person picked, once, and is proven by LinkedIn's answer", async () => {
  const page = await openForm({ name: "Dee Dunn" });
  const answer = await page.run(send("", "Hello Dee", PICKED));
  assert.equal(answer.ok, true, answer.error);
  assert.deepEqual(page.posted, [{ cid: "2-new==", words: "Hello Dee", quoted: undefined, to: "Dee Dunn" }]);
  assert.equal(page.typing.length, 1);
});

test("a new message is never typed unless the form is to that one person, by id and by name", async () => {
  const wrong = {
    "nobody picked, with some other conversation under it": [{ stray: "2-bob==" }],
    "someone else drawn": [{ name: "Dee Dunning" }],
    "a second recipient": [{ name: ["Dee Dunn", "Bob Baker"] }],
    "opened on another id": [{ name: "Dee Dunn" }, "ACoAother"],
  };
  for (const [why, [compose, id]] of Object.entries(wrong)) {
    const page = await openForm(compose, {}, id);
    const answer = await page.run(send("", "Hello Dee", PICKED));
    assert.deepEqual([answer.ok, answer.retry, page.posted, page.typing, page.box.own], [false, false, undefined, undefined, ""], why);
    assert.match(answer.error, /didn't bring up the person you picked; not sent/, why);
  }
});

// The form as the worker leaves it for a group: opened on everyone's profile id, in the order Scott named them.
const GROUP = { thread_id: "linkedin:new:ACoAdee,ACoAbob", to: "Dee Dunn, MBA, Bob Baker" };
const openedOn = (...ids) => "?recipients=" + encodeURIComponent("List(" + ids.map((id) => "urn:li:fsd_profile:" + id).join(",") + ")");
async function openGroupForm(compose, search = openedOn("ACoAdee", "ACoAbob")) {
  const page = await openForm(compose);
  page.location.search = search;
  return page;
}

test("a message to two people picked starts one group, once, in whatever order LinkedIn draws them (a2937)", async () => {
  for (const name of [["Dee Dunn, MBA", "Bob Baker"], ["Bob Baker", "Dee Dunn, MBA"]]) {
    const page = await openGroupForm({ name, cid: "2-grp==" });
    const answer = await page.run(send("", "Hello both", GROUP));
    assert.equal(answer.ok, true, answer.error);
    assert.deepEqual(page.posted, [{ cid: "2-grp==", words: "Hello both", quoted: undefined, to: name }]);
  }
});

test("a group message is never typed unless the form is to exactly those people, by id and by name (a2937)", async () => {
  const both = ["Dee Dunn, MBA", "Bob Baker"];
  const wrong = {
    "one of them missing": [{ name: "Dee Dunn, MBA" }],
    "someone else in place of one": [{ name: ["Dee Dunn, MBA", "Bob Barker"] }],
    "a third person": [{ name: [...both, "Cat Cole"] }],
    "one of them twice": [{ name: ["Bob Baker", "Bob Baker"] }],
    "nobody, with some other conversation under it": [{ stray: "2-bob==" }],
    "opened on another id": [{ name: both }, openedOn("ACoAdee", "ACoAother")],
    "opened on only one": [{ name: both }, "?recipient=ACoAdee"],
  };
  for (const [why, [compose, search]] of Object.entries(wrong)) {
    const page = await openGroupForm(compose, search);
    const answer = await page.run(send("", "Hello both", GROUP));
    assert.deepEqual([answer.ok, answer.retry, page.posted, page.typing, page.box.own], [false, false, undefined, undefined, ""], why);
    assert.match(answer.error, /didn't bring up the people you picked; not sent/, why);
  }
});

test("a new message to someone he isn't connected to says why it can't go", async () => {
  const page = await openForm({ premium: true });
  const answer = await page.run(send("", "Hello Dee", PICKED));
  assert.equal(answer.ok, false);
  assert.match(answer.error, /only lets you write to your connections.*not sent/);
});

test("a new message nothing proves is reported as maybe sent, never as sent or tried again", async () => {
  const page = await openForm({ name: "Dee Dunn" }, { offline: true });
  const answer = await page.run(send("", "Hello Dee", PICKED));
  assert.deepEqual([answer.ok, answer.retry, answer.maybe_sent], [false, false, true]);
});

test("the New message form is no conversation: nothing is filed under it", async () => {
  const page = await openPage();
  page.location.pathname = "/messaging/thread/new/";
  assert.equal(page.poke({ type: "BENTO_LI_LOOK" })().open, "");
});

// ---- Searching his old messages (a2968) -----------------------------------------------------------------------
const YEARS = 3 * 365 * 24 * 60; // minutes
// One conversation the search finds. As LinkedIn answers, it comes with its latest message, not the one that matches;
// that one is its first, under ``newer`` others.
function result(page, cid, name, { newer = 1, words = "the harvest moon plan", ...more } = {}) {
  const who = cid.replace(/\W/g, "");
  PEOPLE[who] = name;
  const at = (i) => START - YEARS * 60000 + i * 60000;
  page.threads[cid] = [message(cid, who + "0", who, words, at(0))];
  for (let i = 1; i <= newer; i++) page.threads[cid].push(message(cid, who + i, who, "talk " + i, at(i)));
  if (newer >= PAGE) page.long[cid] = {};
  const conv = conversation(cid, [who], page.threads[cid][newer], { createdAt: at(0), categories: ["ARCHIVE"], ...more });
  page.results.push(conv);
  return conv;
}
const search = (page, query = "harvest moon") => page.poke({ type: "BENTO_SEARCH", query });
async function searched(page, ms = 110000) {
  const answer = search(page);
  await page.pass(ms);
  return answer();
}
const threadsOf = (rows) => Array.from(rows, (r) => r.source_thread_id).sort();
const leftOut = (answer) => Array.from(answer.unchecked, (c) => [c.name, c.unread]);

test("a search opens the conversations LinkedIn lists and brings back the old messages that match", async () => {
  const page = await openPage();
  result(page, "2-dot==", "Dot Dale");
  result(page, "2-eve==", "Eve East", { newer: 70 }); // four pages up
  const answer = await searched(page);
  assert.equal(answer.error, "");
  assert.deepEqual(Array.from(answer.rows, (r) => [r.source_thread_id, r.from_name, r.body_text]).sort(),
    [["2-dot==", "Dot Dale", "the harvest moon plan"], ["2-eve==", "Eve East", "the harvest moon plan"]]);
  assert.deepEqual(leftOut(answer), []);
  assert.equal(page.location.search, ""); // the list is back
  assert.deepEqual([answer.home, answer.at], ["2-ann==", "2-eve=="]); // for the worker to take the tab back
});

for (const [where, set, logged] of [["a hidden tab", { hidden: true }, [1, 0]], ["a covered window, which Chrome calls visible", { covered: true }, [0, 0]],
  ["a tab being looked at", {}, [0, 1]]]) test("a search goes up long conversations to their start in " + where + " (a2968)", async () => {
  const page = Object.assign(await openPage(), set);
  page.posts = [];
  result(page, "2-dot==", "Dot Dale", { newer: 47 });
  result(page, "2-eve==", "Eve East", { newer: 70 });
  const answer = await searched(page);
  assert.deepEqual([threadsOf(answer.rows), leftOut(answer)], [["2-dot==", "2-eve=="], []]);
  assert.equal(page.long["2-eve=="].asked, 3); // one page each time
  const modes = page.posts.filter((m) => m.bento === "bento-search-mode" && "ms" in m).map((m) => m.ms);
  assert.deepEqual(modes, [150000, 0]);
  assert.equal(page.posts.some((m) => m.seen), !logged[1]); // a page that loads by itself isn't told
  const said = page.diags.find((d) => d.type === "linkedin-search");
  assert.deepEqual([said.hidden, said.drawn, said.rows, said.opened, said.older, said.tops], [...logged, 2, 2, 5, 1]);
});

test("search mode ends when LinkedIn never answers the search, too", async () => {
  const page = await openPage({ noSearch: true });
  page.posts = [];
  page.hidden = true;
  const answer = await searched(page);
  assert.notEqual(answer.error, "");
  assert.deepEqual(page.posts.filter((m) => m.bento === "bento-search-mode").map((m) => m.ms), [150000, 0]);
});

test("in a hidden tab open since before this update, a long conversation counts as not checked (a2968)", async () => {
  const page = await openPage({ before: true }); // search-mode.js comes with the page, so this tab hasn't got it
  page.hidden = true;
  result(page, "2-dot==", "Dot Dale");
  result(page, "2-eve==", "Eve East", { newer: 47 }); // the match is past the newest page
  const answer = await searched(page);
  assert.deepEqual([threadsOf(answer.rows), leftOut(answer)], [["2-dot=="], [["Eve East", false]]]);
});

test("a search never opens an unread result: it is named, with its link, as not checked", async () => {
  const unread = {
    "by LinkedIn's data": (page) => result(page, "2-eve==", "Eve East", { read: false, unreadCount: 1 }),
    "by its row": (page) => { result(page, "2-eve==", "Eve East"); page.rowText["2-eve=="] = { unread: true }; },
    "written to since": (page) => { result(page, "2-eve==", "Eve East"); page.onOpen = () => Object.assign(page.results[1], { read: false, unreadCount: 1 }); },
  };
  for (const [why, add] of Object.entries(unread)) {
    const page = await openPage();
    result(page, "2-dot==", "Dot Dale");
    add(page);
    const answer = await searched(page);
    assert.deepEqual(page.opened, ["2-dot=="], why);
    assert.deepEqual(threadsOf(answer.rows), ["2-dot=="], why);
    assert.deepEqual(Array.from(answer.unchecked, (c) => [c.name, c.url]), [["Eve East", "https://www.linkedin.com/messaging/thread/2-eve==/"]], why);
    if (why !== "by its row") assert.equal(answer.unchecked[0].unread, true, why);
  }
});

test("two results of one name are both read, but neither is opened when one of them is unread", async () => {
  const page = await openPage();
  result(page, "2-sam==", "Sam Same");
  result(page, "2-sam2==", "Sam Same");
  assert.deepEqual(threadsOf((await searched(page)).rows), ["2-sam2==", "2-sam=="]);

  const other = await openPage();
  result(other, "2-sam==", "Sam Same");
  result(other, "2-sam2==", "Sam Same", { read: false, unreadCount: 1 });
  const answer = await searched(other);
  assert.deepEqual(other.opened, []);
  assert.deepEqual(leftOut(answer), [["Sam Same", false], ["Sam Same", true]]);
});

// A group as the list names it: first names, in LinkedIn's words.
function groupResult(page, cid, row, members, more) {
  const conv = result(page, cid, members[0], more);
  members.slice(1).forEach((name, i) => { PEOPLE["g" + i] = name; conv.conversationParticipants.push(person("g" + i, name)); });
  page.rowText[cid] = { name: row };
}

test("a group is opened by the first names LinkedIn draws for it, unless another it could be is unread", async () => {
  for (const row of ["Dot, Eve, and you", "Dot and Eve", "Dot, Eve, and 2 others"]) {
    const page = await openPage();
    groupResult(page, "2-grp==", row, ["Dot Dale", "Eve East", "Fay Fox", "Gil Gray"]);
    const answer = await searched(page);
    assert.deepEqual([threadsOf(answer.rows), answer.unchecked.length], [["2-grp=="], 0], row);
  }
  const page = await openPage();
  groupResult(page, "2-grp==", "Dot, Eve, and you", ["Dot Dale", "Eve East"]);
  groupResult(page, "2-grp2==", "Dot, Eve, and you", ["Dot Dunn", "Eve Ewing"], { read: false, unreadCount: 1 });
  groupResult(page, "2-grp3==", "Dot, Hal, and you", ["Dot Dale", "Eve East"]); // a name nobody in it has
  const answer = await searched(page);
  assert.deepEqual([page.opened, answer.unchecked.length], [[], 3]);
});

test("only ten results are opened, and the rest are counted as not checked", async () => {
  const page = await openPage();
  for (let i = 0; i < 12; i++) result(page, "2-p" + i + "==", "Person " + "abcdefghijkl"[i]);
  const answer = await searched(page);
  assert.deepEqual([page.opened.length, answer.rows.length, answer.unchecked.length], [10, 10, 2]);
});

test("a result read to its start without the phrase counts as checked, one too long or stuck doesn't", async () => {
  const page = await openPage();
  result(page, "2-dot==", "Dot Dale", { words: "the moon after the harvest" }); // LinkedIn matches the words apart
  result(page, "2-old==", "Ola Old", { words: "the moon after the harvest", createdAt: START - 2 * YEARS * 60000 }); // its first messages are gone
  result(page, "2-eve==", "Eve East", { newer: 400 }); // the match is past the pages Bento goes up
  const answer = await searched(page);
  assert.equal(answer.rows.length, 0);
  assert.equal(page.long["2-eve=="].asked, 15);
  assert.deepEqual(leftOut(answer), [["Eve East", false]]);

  const stuck = await openPage(); // LinkedIn stops giving older ones, as it did in a hidden tab (live)
  result(stuck, "2-eve==", "Eve East", { newer: 40 });
  stuck.long["2-eve=="].stuck = true;
  const none = await searched(stuck);
  assert.deepEqual([none.rows.length, leftOut(none)], [0, [["Eve East", false]]]);

  const offline = await openPage();
  result(offline, "2-eve==", "Eve East", { newer: 10, createdAt: START - 2 * YEARS * 60000 });
  offline.online = false;
  offline.threads["2-eve=="][0].body.text = "nothing";
  assert.deepEqual(leftOut(await searched(offline)), [["Eve East", false]]);
});

test("a search opens nothing in a tab he is using or has unsent words in, and says what it left out", async () => {
  const using = {
    "in front of him": (page) => { page.focused = true; page.touch(); },
    "unsent words": (page) => { page.box.own = "Dear Ann"; },
  };
  for (const [why, set] of Object.entries(using)) {
    const page = await openPage();
    result(page, "2-dot==", "Dot Dale");
    set(page);
    const answer = await searched(page);
    assert.deepEqual(page.opened, [], why);
    assert.deepEqual([leftOut(answer), answer.home], [[["Dot Dale", false]], ""], why);
  }
});

test("a search stops opening results when he comes to the tab or the worker has a job for it", async () => {
  const come = { "he touched it": (page) => page.touch(), "a job waits": (page) => page.poke({ type: "BENTO_LI_LOOK", wanted: true }) };
  for (const [why, now] of Object.entries(come)) {
    const page = await openPage();
    for (const name of ["Dot Dale", "Eve East", "Fay Fox"]) result(page, "2-" + name.slice(0, 3).toLowerCase() + "==", name);
    const answer = search(page);
    while (!page.opened.length) await page.pass(400);
    assert.equal(page.poke({ type: "BENTO_LI_LOOK" })().walking, true, why); // what makes the worker ask
    now(page);
    await page.pass(20000);
    assert.deepEqual([page.opened.length, answer().rows.length, answer().unchecked.length], [1, 1, 2], why);
    assert.equal(answer().home, why === "a job waits" ? "2-ann==" : "", why); // his tab is left where he has it
  }
});

// Ann, whose latest message Bento knows, listed with an old one.
const oldOfAnn = (page) => page.results.push(conversation("2-ann==", ["ann"], message("2-ann==", "a0", "ann", "the harvest moon plan", START - YEARS * 60000)));

test("what a search finds never passes for a new message, a recent conversation or one in the inbox", async () => {
  for (const quirks of [{}, { searchTakes: 15000 }]) { // also when the answer comes after Bento gave up on it
    const page = await openPage(quirks);
    oldOfAnn(page);
    result(page, "2-dot==", "Dot Dale");
    page.sent.length = page.truths.length = page.places.length = 0;
    search(page);
    for (let i = 0; i < 40; i++) { page.poke({ type: "BENTO_SCRAPE_NOW" }); await page.pass(500); }
    assert.deepEqual(page.sent.filter((r) => /harvest/.test(r.body_text)), []);
    assert.ok(!JSON.stringify([page.truths, page.places]).includes("2-dot=="));
  }
});

test("a search Scott runs himself in the tab doesn't turn its matches into new messages either", async () => {
  const page = await openPage();
  oldOfAnn(page);
  page.searchBox.value = "harvest moon";
  page.searchBox.dispatchEvent({ type: "keyup", key: "Enter" });
  await page.pass(3000);
  page.poke({ type: "BENTO_SCRAPE_NOW" });
  await page.pass(3000);
  assert.equal(page.last("2-ann==", "L").body_text, "Hi Ann");
});

test("a search waits for a walk to give way, holds off other jobs, and says busy behind one that won't end", async () => {
  const page = await openPage();
  result(page, "2-dot==", "Dot Dale");
  startWalk(page);
  await page.pass(1000);
  const answer = search(page);
  await page.pass(1000);
  assert.equal(page.location.search || "", ""); // not beside the walk, which reads the list
  while (!page.location.search && page.now < START + 60000) await page.pass(400);
  assert.match(page.poke({ type: "BENTO_LI_LOOK" })().busy, /search is still running/);
  await page.pass(20000);
  assert.equal(answer().rows.length, 1);
  assert.equal(page.poke({ type: "BENTO_LI_LOOK" })().busy, "");

  page.self.BentoLinkedin.yieldTab = () => false;
  const refused = search(page);
  await page.pass(30000);
  assert.equal(refused().error, "busy"); // the worker asks again
});
