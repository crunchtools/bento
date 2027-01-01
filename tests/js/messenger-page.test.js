"use strict";

// The real Messenger content script on a simulated page, for the row-menu actions. The menu and the delete
// dialog are drawn as the live client draws them (a2795 M24): the menu about 150ms after its button, the dialog
// about 90ms after its item, and every dialog button beside a disabled twin of itself.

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
// An image as Messenger draws it: where it comes from, and how wide it is on the page.
function picture(src, wide, alt = "") {
  return Object.assign(new Node("img", { alt }), { src, wide });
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
    const real = this.heard.includes("pointerdown") && this.heard.includes("mouseup");
    this.heard = [];
    this.press(real);
  }
}

function openPage({ menuMs = 147, dialogMs = 88, goneMs = 400, realOnly = false, stubborn = false, focused = false, sweeps = false,
  storageFails = false, open = null, kept = {}, session = {}, at = "/", archived = ["90"], archivedMs = 0, unarchives = true, archives = true, sentMs = 300, requests = { know: [], spam: [] }, dress = null,
  blindPane = false, paneSettleMs = 0, blindUrl = false, archivedUnarchive = true, below = [], recycled = [], e2ee = [] } = {}) {
  const page = { now: 1e12, timers: [], listeners: [], stored: {}, cancelled: 0, pressed: [], diags: [], unread: new Set(), marked: [],
    kept, broken: { get: storageFails }, visits: [], opened: [], sent: [], batched: [], typing: true };
  const later = (ms, fn) => page.gone || page.timers.push({ at: page.now + (ms || 0), fn });
  page.later = later;
  const button = (label, press, attrs = {}) => new Node("div", { role: "button", ...attrs }, [label], press);
  const body = new Node("body");
  const grid = body.add(new Node("div", { role: "grid", "aria-label": "Chats" }));
  page.body = body;
  page.listed = () => grid.kids.map((row) => row.querySelector("a").attrs.href.split("/")[2]);

  page.openDialog = (cid) => {
    const dialog = new Node("div", { role: "dialog" });
    const cancel = () => { page.cancelled++; dialog.remove(); };
    const confirm = (real) => {
      if (realOnly && !real) return;
      page.pressed.push(cid);
      dialog.remove();
      if (!stubborn) later(goneMs, () => page.drop(cid));
    };
    [button("Close", cancel), button("Delete chat", confirm, { "aria-disabled": "true" }), button("Cancel", cancel),
      button("Delete chat", confirm), button("Cancel", cancel, { "aria-disabled": "true" })].forEach((b) => dialog.add(b));
    return body.add(dialog);
  };
  // A dialog that shows one set of buttons after another, each until its last one is pressed; ``page.steps`` names them for each menu item that opens one.
  page.walk = (screens) => {
    const dialog = body.add(new Node("div", { role: "dialog" }));
    const draw = (left) => {
      dialog.kids = [];
      if (!left.length) { dialog.remove(); return; }
      dialog.add(button("Close", () => { page.cancelled++; dialog.remove(); }));
      left[0].forEach((label) => dialog.add(label.says ? new Node("div", {}, [label.says]) : button(label, () => {
        page.pressed.push(label);
        if (label === "Submit" && page.ignoresSubmit) return;
        if (label === "Mute" && !page.deaf) page.muted = true;
        if (label === left[0].at(-1)) later(200, () => draw(left.slice(1)));
      })));
    };
    later(dialogMs, () => draw(screens));
  };
  page.drop = (cid) => grid.kids.filter((row) => {
    const a = row.querySelector("a");
    return a && (a.attrs.href === `/t/${cid}` || a.attrs.href === `/archived/t/${cid}/`);
  }).forEach((row) => row.remove());
  page.archivedChats = new Set();
  // Archiving KEEPS the row in the Chats list (live: Messenger drops it only on a reload) and flips its menu item to
  // "Unarchive chat" -- that flip is the done signal, not the row leaving (a2884). With ``archives`` off the archive
  // never takes: the menu stays "Archive chat". ``onArchived`` lets a test simulate a reply arriving right after.
  page.archive = (cid) => {
    const row = grid.kids.find((r) => r.querySelector(`a[href="/t/${cid}"]`));
    if (archives) { page.archivedChats.add(cid); page.saved.push(cid); }
    if (page.onArchived) page.onArchived(row);
  };
  const chatRow = (cid) => {
    const more = button("", () => {
      more.attrs["aria-expanded"] = "true";
      later(menuMs, () => {
        const close = () => { more.attrs["aria-expanded"] = "false"; if (menu.parentElement) menu.remove(); };
        const item = (label, press) => new Node("div", { role: "menuitem" }, [label], () => { close(); press(); });
        const mark = page.unread.has(cid)
          ? item("Mark as read", () => { page.marked.push("read " + cid); if (!page.deaf) page.unread.delete(cid); })
          : item("Mark as unread", () => { page.marked.push("unread " + cid); if (!page.deaf) page.unread.add(cid); });
        // Muted, the chat's menu offers "Unmute notifications" in place of the other.
        const walked = Object.keys(page.steps || {}).map((label) => (page.muted && label.startsWith("Mute")
          ? item("Unmute notifications", () => { page.marked.push("unmute " + cid); page.muted = !!page.deaf; })
          : item(label, () => page.walk(page.steps[label]))));
        // The archive item flips to "Unarchive chat" once the chat is archived, as it does live.
        const archiveItem = page.archivedChats.has(cid)
          ? item("Unarchive chat", () => { page.archivedChats.delete(cid); page.unarchived.push(cid); })
          : item("Archive chat", () => page.archive(cid));
        // An archived chat still listed offers only "Unarchive chat" and "Delete chat".
        const menu = new Node("div", { role: "menu" }, [...(page.archivedChats.has(cid) ? [] : [mark, ...walked]), archiveItem,
          item("Delete chat", () => { if (!page.noDialog) later(dialogMs, () => page.openDialog(cid)); })]);
        body.add(menu);
        page.closeMenu = close;
        if (page.onMenu) page.onMenu();
      });
    }, { "aria-label": "More options for Someone", "aria-expanded": "false" });
    // Live hrefs carry a trailing slash, and an end-to-end-encrypted chat's path is /e2ee/t/<cid>/ (a2884 live).
    const href = e2ee.includes(cid) ? "/e2ee/t/" + cid + "/" : "/t/" + cid;
    const link = new Node("a", { href, "aria-label": "Someone " + cid }, ["Someone"], () => page.open(cid));
    return new Node("div", { role: "row" }, [new Node("div", { role: "gridcell" }, [link, more])]);
  };
  ["41", "42", "43"].forEach((cid) => grid.add(chatRow(cid)));
  // Virtualization: rows named in ``below`` are NOT drawn until the list is paged down -- Messenger renders only a
  // ~21-row window, so a row below it has no DOM until the list scrolls to it. Crucially the live list is moved ONLY
  // by scrollIntoView() on a real row element; setting scrollTop does NOT move it (a2795 B05). So each deep row is
  // revealed when the LAST drawn row's scrollIntoView is called, never by a scrollTop write -- the exact shape that
  // broke scrollRowIntoView's downward hunt live while the list-walk's scrollIntoView-based scroll worked (a2884).
  if (below.length) {
    grid.clientHeight = 400;
    grid.scrollHeight = 400 * (below.length + 2); // looks scrollable so nearestScroller picks the grid
    const deep = below.map(chatRow);
    let shown = 0;
    const wireLast = () => {
      const links = grid.all.filter((n) => n.tag === "a");
      const last = links[links.length - 1];
      if (last) last.scrollIntoView = () => { if (shown < deep.length) { grid.add(deep[shown++]); wireLast(); } };
    };
    wireLast();
  }

  // The live list keeps the same number of rows drawn however far down it is: paging to the ones in ``recycled``
  // takes as many off the top as it adds at the bottom (a2899). Scrolling to the top puts the first ones back.
  if (recycled.length) {
    const rows = [...grid.kids, ...recycled.map(chatRow)];
    const size = grid.kids.length;
    let from = 0;
    const draw = (top) => {
      from = Math.max(0, Math.min(top, rows.length - size));
      grid.kids.forEach((row) => { row.parentElement = null; });
      grid.kids = [];
      rows.slice(from, from + size).forEach((row) => grid.add(row));
      rows.forEach((row) => { row.querySelector("a").scrollIntoView = () => undefined; });
      grid.kids.at(-1).querySelector("a").scrollIntoView = () => later(300, () => draw(from + size - 1));
    };
    page.drop = (cid) => {
      const i = rows.findIndex((row) => row.querySelector(`a[href="/t/${cid}"]`));
      if (i !== -1) { rows.splice(i, 1); draw(from); }
    };
    grid.clientHeight = 400;
    grid.scrollHeight = 400 * rows.length;
    let top = 0;
    Object.defineProperty(grid, "scrollTop", { get: () => top, set: (to) => { top = to; if (to === 0) draw(0); } });
    draw(0);
  }

  // The open conversation: its row is the current one, and the pane is named for it.
  const main = body.add(new Node("div", { role: "main" }));
  // Mark ``cid``'s list row the current one -- what the identity proof reads. ``blindPane`` never marks it (the
  // pane stays mid-switch forever); ``paneSettleMs`` marks it only after that long (the URL leads the pane, as
  // live), so the article+URL are there before the pane proves which chat it is (a2879).
  const markCurrent = (cid) => {
    grid.querySelectorAll("a").forEach((a) => { delete a.attrs["aria-current"]; });
    const a = grid.querySelector(`a[href="/t/${cid}"]`);
    if (a) a.attrs["aria-current"] = "page";
  };
  page.show = (cid) => {
    main.kids = [];
    const log = main.add(new Node("div", { role: "log", "aria-label": "Messages in conversation with Someone " + cid }));
    log.add(new Node("div", { role: "article" }));
    (page.said[cid] || []).forEach((bubble) => log.add(bubble));
    main.add(page.composer(cid));
    if (blindPane) return;
    if (paneSettleMs) later(paneSettleMs, () => markCurrent(cid)); else markCurrent(cid);
  };
  page.open = (cid) => {
    page.opened.push(cid);
    context.location.pathname = "/t/" + cid;
    page.show(cid);
  };
  // What he has said in each chat. A sent message is drawn at once under a passing id, and gets its lasting one when
  // Messenger has it, ``sentMs`` later (never, with ``sentMs`` null).
  page.said = {};
  page.bubble = (id, text, { from = "You", at = page.now } = {}) => {
    const clock = new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    return new Node("div", { role: "article", "data-message-id": id }, [new Node("div", { "aria-label": `At ${clock}, ${from}: ${text}` })]);
  };
  page.say = (to, text) => {
    const bubble = page.bubble(String(900 + page.sent.length), text);
    (page.said[to] = page.said[to] || []).push(bubble);
    const log = main.querySelector('[role="log"]');
    if (log) log.add(bubble);
    if (sentMs !== null) later(sentMs, () => { bubble.attrs["data-message-id"] = "mid.sent" + page.sent.length; });
  };
  page.composer = (to) => {
    const box = new Node("div", { role: "textbox", contenteditable: "true" }, [""]);
    Object.defineProperty(box, "innerText", { get: () => box.words });
    // As Messenger's editor does (checked against the real Lexical, a2933): text given whole loses its line breaks, one
    // asked for by its own event is kept and drawn as a <br>, and what execCommand alone deletes comes back.
    Object.defineProperty(box, "childNodes", { get: () => (box.words || "").split("\n").flatMap((line, i) => [...(i ? [{ tagName: "BR" }] : []), { textContent: line }]) });
    box.put = (words) => { box.words = (box.picked ? "" : box.words) + words; box.picked = false; };
    box.focus = () => { page.box = box; };
    box.dispatchEvent = (e) => {
      if (e.type === "beforeinput" && !page.deaf) {
        box.put(e.inputType === "insertText" ? e.data.replace(/\n/g, "") : e.inputType === "insertLineBreak" && !page.losesBreaks ? "\n" : "");
      }
      if (e.type !== "keydown" || e.key !== "Enter" || !box.words || !main.kids.includes(box)) return;
      if (page.ignoresEnter) return;
      page.sent.push([to, box.words]);
      page.say(to, box.words);
      box.words = "";
      if (page.onSent) page.onSent(box);
    };
    return box;
  };
  // Messenger's own routes: the Archived list, whose rows are drawn a while after it, and back to the Chats list.
  // With ``reloads`` set, going there ends this page, as it does live. An unarchived row leaves the list at once but
  // is saved 3 seconds later, and only if the page is still there. Deleting an archived chat opens the same confirm
  // dialog the Chats list does, and its row leaves the archived list once confirmed.
  const archivedRow = (cid) => {
    const more = button("", () => {
      more.attrs["aria-expanded"] = "true";
      const close = () => { more.attrs["aria-expanded"] = "false"; if (menu.parentElement) menu.remove(); };
      const items = archivedUnarchive
        ? [new Node("div", { role: "menuitem" }, ["Unarchive chat"], () => {
          close();
          page.unarchived.push(cid);
          if (unarchives) later(goneMs, () => row.remove());
          const visits = page.visits.length;
          later(3000, () => page.visits.length === visits && page.saved.push(cid));
        })]
        : []; // ``archivedUnarchive`` off: the menu lacks "Unarchive chat", as a drifted Messenger menu might
      const menu = body.add(new Node("div", { role: "menu" }, [...items,
        new Node("div", { role: "menuitem" }, ["Delete chat"], () => { close(); if (!page.noDialog) later(dialogMs, () => page.openDialog(cid)); }),
      ]));
      page.closeMenu = close;
    }, { "aria-label": "More options for Someone", "aria-expanded": "false" });
    const row = new Node("div", { role: "row" }, [new Node("div", { role: "gridcell" },
      [new Node("a", { href: `/archived/t/${cid}/` }, ["Someone"]), more])]);
    return row;
  };
  page.addArchived = (cid) => grid.add(archivedRow(cid));
  // A long archived list draws three rows, from ``page.archivedFrom``, and moves only as its first or last one is scrolled to.
  page.drawArchived = (from) => {
    if (from < 0 || from > archived.length - 3) return;
    grid.kids = [];
    archived.slice(from, from + 3).forEach((cid) => grid.add(archivedRow(cid)));
    grid.kids.at(0).querySelector("a").scrollIntoView = () => later(300, () => page.drawArchived(from - 1));
    grid.kids.at(-1).querySelector("a").scrollIntoView = () => later(300, () => page.drawArchived(from + 1));
  };
  page.unarchived = [];
  page.fetched = [];
  page.requestsRead = [];
  page.inboxTruth = [];
  page.saved = [];
  page.go = (where) => {
    page.visits.push(where);
    if (page.reloads) { page.timers.length = 0; page.gone = true; return; }
    if (where.startsWith("/t/")) { // a direct conversation URL renders that chat (open-by-URL), unless the pane is blind
      context.location.pathname = where;
      if (!blindUrl) page.show(where.split("/")[2]);
      return;
    }
    context.location.pathname = where;
    grid.remove();
    grid.attrs["aria-label"] = where.startsWith("/archived") ? "Archived chats" : "Chats";
    page.rows = page.rows || grid.kids;
    grid.kids = where.startsWith("/archived") ? [] : page.rows;
    if (where.startsWith("/requests")) page.requestTabs();
    if (where.startsWith("/archived")) later(archivedMs, () => {
      if (page.archivedFrom !== undefined) { page.drawArchived(page.archivedFrom); return; }
      archived.forEach((cid) => grid.add(archivedRow(cid)));
      if (page.archiveLoads) grid.add(new Node("div", { "data-visualcompletion": "loading-state" }));
      if (!archived.length && page.saysEmpty) grid.add(new Node("div", { role: "row" }, ["No archived chats"]));
    });
    body.add(grid);
  };
  // The Requests page as it is live: a "Loading..." bar that is never seen and never goes, and tabs whose rows come two
  // at a time, each time the last one is scrolled to, with placeholders after them for as long as there are more.
  page.requestTabs = () => {
    grid.attrs["aria-label"] = "Requests";
    body.add(new Node("div", { role: "progressbar", "aria-valuetext": "Loading..." }));
    const draw = (ids) => {
      const shown = [];
      const more = () => {
        shown.push(...ids.slice(shown.length, shown.length + 2));
        grid.kids = [];
        let asked = false;
        shown.forEach((cid) => {
          const link = new Node("a", { href: `/requests/t/${cid}/` }, ["Someone left the group."]);
          link.scrollIntoView = () => { if (cid === shown.at(-1) && !asked) { asked = true; later(2500, more); } };
          grid.add(new Node("div", { role: "row" }, [link]));
        });
        if (!ids.length) grid.add(new Node("div", { role: "row" }, ["No message requests"]));
        if (shown.length < ids.length) grid.add(new Node("div", { "data-visualcompletion": "loading-state" }));
      };
      grid.kids = [];
      later(600, more);
    };
    const tabs = [["You may know", requests.know], ["Spam", requests.spam]].map(([label, ids]) => {
      const tab = new Node("div", { role: "tab", "aria-selected": "false" }, [label], () => {
        tabs.forEach((t) => { t.attrs["aria-selected"] = String(t === tab); });
        draw(ids);
      });
      return tab;
    });
    body.add(new Node("div", { role: "tablist" }, tabs));
    tabs[0].click();
  };
  // The open chat, drawn as the live client draws it: its list row is the current one, and the log names it too.
  if (open) {
    const row = grid.kids.find((r) => r.querySelector(`a[href="/t/${open.cid}"]`));
    Object.assign(row.querySelector("a").attrs, { "aria-current": "page", "aria-label": open.name });
    row.querySelector("a").kids = [];
    row.querySelector("a").words = "";
    row.querySelector("a").add(new Node("span", { dir: "auto" }, [open.name]));
    main.kids = [];
    [
      new Node("div", { role: "button", "aria-label": "Conversation information about " + open.name }),
      new Node("div", { role: "log", "aria-label": "Messages in conversation with " + open.name },
        open.bubbles.map((b) => new Node("div", { role: "article", "data-message-id": b.id },
          [new Node("div", { "aria-label": `At 3:04 PM, ${b.from}: ${b.text}` }), ...(b.parts || [])]))),
    ].forEach((n) => main.add(n));
  }

  const document = Object.assign(new Node("html", {}, [body]), {
    body, documentElement: body, visibilityState: "visible", hasFocus: () => focused, addEventListener: () => undefined,
    getElementById: () => null, dispatchEvent: (e) => { if (e.key === "Escape" && page.closeMenu) page.closeMenu(); },
    createElement: (tag) => { const el = new Node(tag, {}, [], () => page.go(el.href)); el.style = {}; return el; },
    createRange: () => ({ selectNodeContents: (box) => { box.picked = true; } }),
    execCommand: (command, ui, words) => { if (!page.deaf && command === "insertText") page.box.put(words.replace(/\n/g, "")); },
  });
  body.appendChild = (el) => body.add(el);
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [page.now])); }
    static now() { return page.now; }
  }
  class FakeEvent { constructor(type, init) { Object.assign(this, init, { type }); } }
  const storage = (kept) => ({ getItem: (k) => kept[k] ?? null, setItem: (k, v) => { kept[k] = String(v); }, removeItem: (k) => { delete kept[k]; } });
  const context = vm.createContext({
    console, URL, document, Date: FakeDate, Event: FakeEvent, MouseEvent: FakeEvent, PointerEvent: FakeEvent, KeyboardEvent: FakeEvent, InputEvent: FakeEvent,
    location: { hostname: "www.messenger.com", host: "www.messenger.com", pathname: open ? "/t/" + open.cid : "/", search: "" },
    localStorage: storage(page.stored), sessionStorage: storage(session),
    setTimeout: (fn, ms) => later(ms, fn), clearTimeout: () => undefined, setInterval: () => 0,
    // Only Messenger's image servers answer; the server's long poll never does.
    fetch: (url, how) => {
      if (url.startsWith("blob:")) {
        if (!page.blobs || !(url in page.blobs)) return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.resolve({ ok: true, blob: () => Promise.resolve({ type: "application/octet-stream", size: page.blobs[url], url }) });
      }
      if (!/fbcdn/.test(url)) return new Promise(() => undefined);
      page.fetched.push([url, how && how.credentials, how && how.referrerPolicy]);
      const size = /huge/.test(url) ? 3e6 : 30;
      return Promise.resolve({ ok: true, blob: () => Promise.resolve({ type: "image/jpeg", size, url }) });
    },
    FileReader: class { readAsDataURL(blob) { this.result = "data:image/jpeg;base64,bytes of " + blob.url.split("/").pop(); this.onload(); } },
    getSelection: () => ({ removeAllRanges: () => undefined, addRange: () => undefined }),
    MutationObserver: function () { this.observe = this.disconnect = () => undefined; },
    chrome: { runtime: { id: "bento", getManifest: () => ({ version: "1" }), onMessage: { addListener: (fn) => page.listeners.push(fn) },
      sendMessage: (m, reply) => {
        if (m.type === "BENTO_BG_TICK") { later(m.ms, () => reply({ ok: true })); return; }
        if (m.type === "BENTO_MSGR_TYPING") {
          if (page.onTyping) page.onTyping();
          reply(page.typing ? { ok: true } : undefined);
          return;
        }
        if (m.type === "BENTO_MSGR_BACKFILL_CLAIM") { reply({ granted: sweeps }); return; }
        if (m.diag) page.diags.push(m.diag);
        if (m.type === "BENTO_INBOX_TRUTH") page.inboxTruth.push({ threads: m.authoritative_threads, complete: m.complete, floored: m.floor !== undefined,
          observed_at: m.observed_at, view: m.view, postedAt: page.now });
        if (m.request_classes) page.requestsRead.push([{ ...m.request_classes }, m.complete]);
        if (m.type === "BENTO_BATCH") page.batched.push(...m.messages);
        if (reply) reply({ ok: true, stored: (m.messages || []).length });
      } } },
  });
  // The extension's own storage outlives the page: pass one page's ``kept`` to the next to reload it.
  const reach = (what, fn) => (page.broken[what] ? Promise.reject(new Error("storage is gone")) : Promise.resolve().then(fn));
  context.chrome.storage = { local: {
    get: (key) => reach("get", () => (key in kept ? { [key]: JSON.parse(kept[key]) } : {})),
    set: (items) => reach("set", () => { Object.entries(items).forEach(([k, v]) => { kept[k] = JSON.stringify(v); }); }),
  } };
  context.window = context;
  if (dress) dress(body);
  if (at !== "/") { page.go(at); page.visits.length = 0; }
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
  page.apply = async (action, ms = 30000) => {
    let reply;
    const sent = { id: 484, messenger_thread_id: "42", dry_run: false, ...action };
    page.listeners.forEach((fn) => fn({ type: "BENTO_APPLY_ACTIONS", actions: [sent] }, null, (r) => { reply = r; page.savedByReply = [...page.saved]; }));
    await page.run(ms);
    return reply ? { ...reply.results[0] } : null;
  };
  page.send = async (draft, ms = 30000) => {
    let reply;
    const sent = { id: 7, thread_id: "messenger:42", kind: "reply", to: "", body: "hello", ...draft };
    page.listeners.forEach((fn) => fn({ type: "BENTO_SEND_MESSENGER", draft: sent }, null, (r) => { reply = r; }));
    await page.run(ms);
    return reply && { ...reply };
  };
  return page;
}
const remove = { action: "delete" };

test("delete: the live menu and dialog are waited for, and only the chat asked for goes", async () => {
  const page = openPage();
  assert.deepEqual(await page.apply(remove), { id: 484, ok: true, retry: false, error: "" });
  assert.deepEqual(page.pressed, ["42"]);
  assert.deepEqual(page.listed(), ["41", "43"]);
});

test("delete: a dialog that is late, or answers only a real click, still goes through", async () => {
  for (const quirk of [{ dialogMs: 1500 }, { menuMs: 1500 }, { realOnly: true }]) {
    const page = openPage(quirk);
    assert.equal((await page.apply(remove)).ok, true, JSON.stringify(quirk));
    assert.deepEqual(page.listed(), ["41", "43"]);
  }
});

test("delete: each step that fails says which one, and leaves nothing open", async () => {
  const noDialog = openPage();
  noDialog.noDialog = true;
  assert.match((await noDialog.apply(remove)).error, /confirmation did not appear/);
  const noMenu = openPage({ menuMs: 60000 });
  assert.match((await noMenu.apply(remove)).error, /menu did not open/);
  const odd = openPage({ dialogMs: 1 });
  odd.openDialog = () => odd.body.add(new Node("div", { role: "dialog" },
    [new Node("div", { role: "button" }, ["Cancel"], () => { odd.cancelled++; })]));
  assert.match((await odd.apply(remove)).error, /confirmation did not appear/);
  assert.equal(odd.cancelled, 1);
  [noDialog, noMenu, odd].forEach((page) => assert.deepEqual(page.listed(), ["41", "42", "43"]));
});

test("delete: a confirm that changes nothing is a failure, not a deletion", async () => {
  const page = openPage({ stubborn: true });
  const outcome = await page.apply(remove);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.retry, false);
  assert.match(outcome.error, /still in Messenger's list/);
});

test("delete: when the reply was lost, the same action finds the chat gone and presses nothing more", async () => {
  const page = openPage({ goneMs: 9000 }); // it leaves the list only after the script has given up waiting
  assert.equal((await page.apply(remove)).ok, false);
  assert.deepEqual(page.listed(), ["41", "43"]);
  assert.equal((await page.apply(remove, 60000)).ok, true);
  assert.deepEqual(page.pressed, ["42"]);
});

test("delete: a chat already gone from the whole list is done with nothing pressed; only a delete or an archive is (a2907)", async () => {
  // Scott left or deleted the chat in Messenger himself. The goal of a delete is a chat that is gone.
  const page = openPage();
  const gone = await page.apply({ ...remove, messenger_thread_id: "nope" }, 60000);
  assert.deepEqual([gone.ok, gone.retry, page.pressed], [true, false, []]);
  for (const action of ["mute", "unread"]) {
    const other = await page.apply({ id: 999, action, messenger_thread_id: "nope" }, 60000);
    assert.deepEqual([other.ok, other.retry], [false, true], action);
  }
  // A list not seen to its end proves nothing.
  const deep = openPage({ recycled: Array.from({ length: 200 }, (_, i) => String(100 + i)) });
  const cut = await deep.apply({ ...remove, messenger_thread_id: "nope" }, 30000);
  assert.deepEqual([cut.ok, cut.retry], [false, true]);
});

test("delete: a reload never presses the same delete twice, even when the chat is listed again", async () => {
  // A new page lists chat 42 again, as when someone writes in it after it was deleted.
  const done = openPage();
  assert.equal((await done.apply(remove)).ok, true);
  const after = openPage({ kept: done.kept });
  assert.equal((await after.apply(remove)).ok, true);
  assert.deepEqual([after.pressed, after.listed()], [[], ["41", "42", "43"]]);
  // Pressed, but never seen to go: it is not pressed again either, and says so.
  const unsure = openPage({ stubborn: true });
  await unsure.apply(remove, 1000); // the page goes before the script has its answer
  assert.deepEqual(unsure.pressed, ["42"]);
  const again = openPage({ kept: unsure.kept });
  const outcome = await again.apply(remove);
  assert.deepEqual([outcome.ok, outcome.retry, again.pressed], [false, false, []]);
  assert.match(outcome.error, /still in Messenger's list/);
  // A new delete of the same chat is a new decision, and goes through.
  assert.equal((await again.apply({ ...remove, id: 485 })).ok, true);
  assert.deepEqual(again.pressed, ["42"]);
});

test("delete: with its record out of reach nothing is pressed, and other actions still work", async () => {
  for (const what of ["get", "set"]) {
    const page = openPage();
    page.broken[what] = true;
    const outcome = await page.apply(remove);
    assert.deepEqual([outcome.ok, outcome.retry, page.pressed], [false, false, []], what);
    assert.match(outcome.error, /not pressed/);
    assert.equal(page.body.querySelector('[role="dialog"]'), null, "nothing is left open");
    assert.equal(page.cancelled, what === "set" ? 1 : 0);
    assert.equal((await page.apply({ id: 2, action: "archive" })).ok, true, what);
  }
});

test("delete: a row the list hands to another chat is left alone", async () => {
  const page = openPage();
  page.onMenu = () => { page.body.querySelector('a[href="/t/42"]').attrs.href = "/t/77"; };
  const outcome = await page.apply(remove);
  assert.deepEqual([outcome.ok, outcome.retry], [false, true]);
  assert.deepEqual(page.pressed, []);
});

test("delete: a dialog already open is not confirmed in", async () => {
  const page = openPage();
  page.openDialog("43");
  const outcome = await page.apply(remove);
  assert.deepEqual([outcome.ok, outcome.retry], [false, true]);
  assert.deepEqual(page.pressed, []);
  assert.deepEqual(page.listed(), ["41", "42", "43"]);
});

test("delete: a dry run finds the item and presses nothing", async () => {
  const page = openPage();
  assert.equal((await page.apply({ ...remove, dry_run: true })).ok, true);
  assert.deepEqual(page.pressed, []);
  assert.equal(page.body.querySelector('[role="menu"]'), null);
});

// An archived chat has no Chats-list row but its copy still lives on /archived/, so a delete is done only when it
// is absent from BOTH lists; present on /archived/, it is really deleted there (a2916). A reported done (0) is
// only ever a row seen to leave its list, so ok:true proves the archived copy was actually deleted.
test("delete: an archived chat's copy is found on /archived/ and deleted there, across the page load (a2916)", async () => {
  const session = {};
  const before = openPage({ session });
  before.reloads = true;
  before.drop("42"); // archived: gone from Chats, so the delete must go look on /archived/
  assert.equal(await before.apply(remove), null); // going to /archived/ reloaded the page, losing the reply
  assert.deepEqual(before.visits, ["/archived/"]);
  const after = openPage({ session, at: "/archived/", archived: ["90", "42"], archivedMs: 2000 });
  assert.deepEqual(await after.apply(remove, 60000), { id: 484, ok: true, retry: false, error: "" });
  assert.deepEqual(after.pressed, ["42"]); // its archived row's confirm was pressed, and the row was seen to go
  assert.equal(after.visits.at(-1), "/"); // then the tab went back where it was
});

test("delete: a chat gone from both the Chats and archived lists is done, nothing pressed (a2916)", async () => {
  const page = openPage({ archived: ["90"], archivedMs: 2000 }); // 42 is on neither list
  page.drop("42");
  const outcome = await page.apply(remove, 60000);
  assert.deepEqual([outcome.ok, outcome.retry, page.pressed], [true, false, []]);
  assert.deepEqual(page.visits, ["/archived/", "/"]); // it checked /archived/, found nothing, went home
});

test("delete: an archived list that hasn't loaded is held, never settled as done (a2916)", async () => {
  const page = openPage({ archived: ["42"], archivedMs: 60000 }); // the list draws but its rows never arrive in time
  page.drop("42");
  const outcome = await page.apply(remove);
  assert.deepEqual([outcome.ok, outcome.retry, page.pressed], [false, true, []]);
});

test("delete: a dry run finds the archived copy and presses nothing (a2916)", async () => {
  const page = openPage({ archived: ["90", "42"], archivedMs: 2000 });
  page.drop("42");
  const outcome = await page.apply({ ...remove, dry_run: true }, 60000);
  assert.deepEqual([outcome.ok, page.pressed], [true, []]); // found (handled), but never confirmed -> nothing deleted
  assert.ok(page.visits.includes("/archived/")); // it did go look on /archived/
});

test("delete: an archived delete confirmed but not seen to land is never pressed again (a2916)", async () => {
  const session = { bentoMsgrArchivedNav: "42|" + 1e12, bentoMsgrReturnPath: "/" }; // Bento drove this tab here for 42
  const first = openPage({ session, at: "/archived/", archived: ["90", "42"], archivedMs: 1, stubborn: true });
  await first.apply(remove, 1000); // confirmed, but the page goes before the row is seen to leave
  assert.deepEqual(first.pressed, ["42"]);
  const again = openPage({ session, kept: first.kept, at: "/archived/", archived: ["90", "42"], archivedMs: 1 });
  const outcome = await again.apply(remove, 60000);
  assert.deepEqual([outcome.ok, outcome.retry, again.pressed], [false, false, []]);
  assert.match(outcome.error, /still in Messenger's list/);
});

test("delete: one confirmed before is settled by the loaded archived list, not by Chats or an empty one (a2916)", async () => {
  // A real first try: confirmed on /archived/, and the page goes before the row is seen to leave.
  const session = () => ({ bentoMsgrArchivedNav: "42|" + 1e12, bentoMsgrReturnPath: "/" });
  const first = openPage({ session: session(), at: "/archived/", archived: ["90", "42"], archivedMs: 1, stubborn: true });
  await first.apply(remove, 1000);
  assert.deepEqual(first.pressed, ["42"]);
  const again = async (options) => {
    const page = openPage({ kept: { ...first.kept }, ...options });
    page.drop("42");
    const outcome = await page.apply(remove, 60000);
    assert.deepEqual(page.pressed, []);
    return outcome;
  };
  const listed = /still in Messenger's list/;
  // The archived list's rows come long after its grid: that emptiness is not the chat being gone.
  assert.match((await again({ session: session(), at: "/archived/", archived: ["90", "42"], archivedMs: 9000 })).error, listed);
  // Back on Chats, where an archived chat never shows.
  assert.match((await again({ archived: ["90", "42"], archivedMs: 2000 })).error, listed);
  assert.equal((await again({ archived: ["90"], archivedMs: 2000 })).ok, true);
});

test("delete: the archived list waits while Scott is using the tab or has words typed there (a2916)", async () => {
  const typing = openPage();
  typing.body.querySelector('[role="main"]').add(Object.assign(typing.composer("41"), { words: "half a line" }));
  for (const page of [openPage({ focused: true }), typing]) {
    page.drop("42");
    const outcome = await page.apply(remove, 60000);
    assert.deepEqual([outcome.ok, outcome.retry, page.visits], [false, true, []]);
    assert.match(outcome.error, /not using the Messenger tab/);
  }
});

test("delete: the archived list is searched to its real end, and left only once Messenger has saved the delete (a2916)", async () => {
  const session = () => ({ bentoMsgrArchivedNav: "42|" + 1e12, bentoMsgrReturnPath: "/" });
  // The left rail's Archive link carries a chat's id before any row is drawn: it is no row.
  const rail = openPage({ session: session(), at: "/archived/", archived: ["42"], archivedMs: 9000 });
  rail.body.add(new Node("a", { href: "/archived/t/90/" }, ["Archive"]));
  assert.deepEqual([(await rail.apply(remove, 60000)).ok, rail.pressed], [true, ["42"]]);
  // Rows come as the last one is scrolled to, and only then.
  const deep = openPage({ session: session(), at: "/archived/", archived: ["90", "91"], archivedMs: 500 });
  deep.later(1000, () => {
    const rows = deep.body.querySelectorAll('a[href*="/archived/t/"]');
    rows.at(-1).scrollIntoView = () => { rows.at(-1).scrollIntoView = null; deep.later(1500, () => deep.addArchived("42")); };
  });
  assert.deepEqual([(await deep.apply(remove, 60000)).ok, deep.pressed], [true, ["42"]]);
  // Messenger drops the row, then saves: leaving the page within about 5 seconds can undo it.
  const left = openPage({ session: session(), at: "/archived/", archived: ["90", "42"], archivedMs: 1 });
  await left.apply(remove, 5000);
  assert.deepEqual([left.pressed, left.visits], [["42"], []]);
  await left.run(5000);
  assert.deepEqual(left.visits, ["/"]);
});

test("delete and unarchive: an archived list standing part-way down is searched from its top (a2916)", async () => {
  const session = () => ({ bentoMsgrArchivedNav: "42|" + 1e12, bentoMsgrReturnPath: "/" });
  const archived = ["42", "91", "92", "93", "94", "95"];
  for (const [action, done] of [["delete", "pressed"], ["unarchive", "unarchived"]]) {
    const page = Object.assign(openPage({ session: session(), at: "/archived/", archived, archivedMs: 500 }), { archivedFrom: 3 });
    await page.apply({ ...remove, action }, 60000);
    assert.deepEqual(page[done], ["42"], action);
  }
  // One that is on neither list is still settled, after a look at all of it.
  const gone = Object.assign(openPage({ session: session(), at: "/archived/", archived: archived.slice(1), archivedMs: 500 }), { archivedFrom: 2 });
  assert.deepEqual([(await gone.apply(remove, 60000)).ok, gone.pressed], [true, []]);
});

test("delete: an archived row that is slow to go still gets its whole wait before the page is left (a2916)", async () => {
  const session = { bentoMsgrArchivedNav: "42|" + 1e12, bentoMsgrReturnPath: "/" };
  const page = openPage({ session, at: "/archived/", archived: ["90", "42"], archivedMs: 1, goneMs: 8000 });
  let went = 0;
  const drop = page.drop;
  page.drop = (cid) => { went = page.now; drop(cid); };
  const go = page.visits.push.bind(page.visits);
  let left = 0;
  page.visits.push = (where) => { left = page.now; return go(where); };
  assert.equal((await page.apply(remove, 60000)).ok, true);
  assert.ok(went && left - went >= 5000, `left ${left - went}ms after the row went`);
});

test("delete: an archive with nothing in it says so, and that settles a chat in neither list (a2916)", async () => {
  for (const saysEmpty of [true, false]) { // one that is merely empty may still be loading: held
    const page = Object.assign(openPage({ archived: [], archivedMs: 2000 }), { saysEmpty });
    page.drop("42");
    const outcome = await page.apply(remove, 60000);
    assert.deepEqual([outcome.ok, outcome.retry, page.pressed], [saysEmpty, !saysEmpty, []]);
  }
});

test("delete: an archive that stays empty without a word settles on the third look, saying what was seen (a2923)", async () => {
  const kept = {}; // each look may be in another Messenger tab: all they share is the extension's storage
  const look = async () => {
    const page = openPage({ session: {}, kept, archived: [] });
    page.drop("42");
    const outcome = await page.apply(remove, 60000);
    assert.equal(page.visits.at(-1), "/", "it leaves the list, so the next look is at one opened anew");
    return [outcome, page.pressed];
  };
  for (const again of [1, 2]) {
    const [outcome] = await look();
    assert.deepEqual([outcome.ok, outcome.retry], [false, true], "look " + again);
    assert.match(outcome.error, /^waiting: Messenger's archived list came up empty/);
  }
  const [settled, pressed] = await look();
  assert.deepEqual([settled.ok, settled.retry, settled.not_applied, pressed], [true, false, true, []]);
  assert.match(settled.error, /^not applied at source: .*came up empty 3 times$/);
  assert.equal((await openPage({ kept }).apply(remove)).ok, true); // its reply lost: still settled
});

test("delete: a slow archived list is no empty one, and looks that don't follow each other don't add up (a2923)", async () => {
  const held = [false, true];
  const look = async (kept, options = {}, set = () => undefined) => {
    const page = openPage({ kept, archived: [], ...options });
    page.drop("42");
    set(page);
    const outcome = await page.apply(remove, 60000);
    return [outcome, page];
  };
  // Placeholders for rows still to come: however often, that says nothing.
  const slow = {};
  for (let i = 0; i < 4; i++) {
    const [outcome] = await look(slow, {}, (page) => { page.archiveLoads = true; });
    assert.deepEqual([outcome.ok, outcome.retry], held);
    assert.doesNotMatch(outcome.error, /came up empty/);
  }
  // Two empty looks, then the rows come: the archived copy is found and deleted, not taken for gone.
  const late = {};
  await look(late);
  await look(late);
  const [found, page] = await look(late, { archived: ["90", "42"], archivedMs: 9000 });
  assert.deepEqual([found.ok, found.not_applied, page.pressed], [true, undefined, ["42"]]);
  // Two empty looks, and the third long after.
  const apart = {};
  await look(apart);
  await look(apart);
  const [stale] = await look(apart, {}, (p) => { p.now += 2 * 60 * 60 * 1000; });
  assert.deepEqual([stale.ok, stale.retry], held);
});

test("archive: done when the row's menu flips to Unarchive, and the row stays in the list (a2884)", async () => {
  const page = openPage();
  assert.equal((await page.apply({ action: "archive" })).ok, true);
  assert.deepEqual(page.listed(), ["41", "42", "43"]); // live: Messenger keeps the row until a reload
  assert.deepEqual(page.saved, ["42"]);
  assert.ok(page.archivedChats.has("42"));
});

test("archive: a row that merely leaves the rendered window is NOT taken as done (a2884)", async () => {
  // archives off = the archive never takes: the menu keeps offering "Archive chat". Dropping the row (as a
  // virtualized list recycles it) must NOT read as done -- the old row-gone signal's false positive.
  const page = openPage({ archives: false });
  page.onArchived = (row) => row.remove(); // the row leaves the window right after the click, but nothing was archived
  const outcome = await page.apply({ action: "archive" });
  assert.deepEqual([outcome.ok, outcome.retry], [false, true]); // held (menu unreadable), never a false done
});

test("archive: done only once Messenger has saved it, and nothing of ours loads a page before that", async () => {
  const page = openPage();
  page.reloads = true;
  // Move to Inbox on another chat is right behind it, and that one leaves the page.
  const archived = page.apply({ action: "archive" });
  page.apply({ id: 485, action: "unarchive", messenger_thread_id: "90" }, 0);
  assert.equal((await archived).ok, true);
  assert.deepEqual([page.savedByReply, page.saved, page.visits], [["42"], ["42"], ["/archived/"]]);
});

test("archive: a chat Messenger puts back is a failure, unless it is back with a new message", async () => {
  const undone = openPage({ archives: false });
  const outcome = await undone.apply({ action: "archive" });
  assert.deepEqual([outcome.ok, outcome.retry], [false, false]);
  assert.match(outcome.error, /still in Messenger's list/);
  const unread = (row) => { row.querySelector("a").attrs["aria-label"] = "Unread message: hi"; };
  const written = openPage({ archives: false });
  written.onArchived = unread;
  assert.equal((await written.apply({ action: "archive" })).ok, true);
  // One that was unread all along says nothing about a new message.
  const old = openPage({ archives: false });
  unread(old.body.querySelector('a[href="/t/42"]').parentElement.parentElement);
  assert.equal((await old.apply({ action: "archive" })).ok, false);
});

test("archive: a row drawn only after the list is paged down is found, clicked and confirmed (a2884)", async () => {
  // Shape from Prime's live report (978-981): the row sits below the rendered window, which the list reveals ONLY
  // when scrolled by scrollIntoView, never by a scrollTop write. driveRow must page down to it, click Archive and
  // confirm by the flip -- not give up with "messenger row not rendered" (its downward hunt used to write scrollTop,
  // a no-op on the live list, so a deep row was never surfaced).
  const page = openPage({ below: ["75", "76", "77"] }); // three rows below the window, one per scroll
  assert.equal(page.body.querySelector('a[href="/t/77"]'), null, "the deepest row starts undrawn");
  const outcome = await page.apply({ id: 490, action: "archive", messenger_thread_id: "77" }, 60000);
  assert.equal(outcome.ok, true);
  assert.deepEqual(page.saved, ["77"]);
  assert.ok(page.archivedChats.has("77"));
  assert.deepEqual(page.visits, []); // surfaced by scrolling, never by a page-reloading /archived/ visit
});

test("archive: an end-to-end-encrypted row (/e2ee/t/<cid>/) is found by cid and archived (a2884)", async () => {
  // Shape (986-989) from Prime's live report: an e2ee chat's href is /e2ee/t/<cid>/, not /t/<cid>. convAnchor must
  // still match it by cid so a drawn e2ee row is found in the current DOM and archived, not held as "not rendered".
  const page = openPage({ e2ee: ["42"] });
  assert.ok(page.body.querySelector('a[href="/e2ee/t/42/"]'), "the row carries the e2ee href");
  const outcome = await page.apply({ action: "archive", messenger_thread_id: "42" }, 60000);
  assert.equal(outcome.ok, true);
  assert.deepEqual(page.saved, ["42"]);
  assert.ok(page.archivedChats.has("42"));
});

test("archive: a chat already archived is done and nothing is pressed, on its own menu's word alone (a2899)", async () => {
  // Messenger keeps an archived chat listed until a reload. Refusing its archive rolled Bento back, and the chat
  // came back to his inbox (live actions 902-908, 1006).
  const page = openPage();
  page.archivedChats.add("42");
  assert.equal((await page.apply({ action: "archive" })).ok, true);
  assert.deepEqual([page.saved, page.unarchived], [[], []]);
  assert.ok(page.archivedChats.has("42"));
  assert.equal(page.body.querySelector('[role="menu"]'), null, "the menu is closed again");
  // Another chat's menu, left open, says "Unarchive chat": that is not this row's word (a2884).
  const stale = openPage();
  stale.body.add(new Node("div", { role: "menu" }, [new Node("div", { role: "menuitem" }, ["Unarchive chat"])]));
  assert.equal((await stale.apply({ action: "archive" })).ok, false);
  assert.deepEqual(stale.saved, []);
});

test("read: a chat archived in Messenger is settled, saying nothing was cleared; a mark-unread there fails (a2899, a2916)", async () => {
  // Still listed until a reload, and gone from the list after one.
  for (const listed of [true, false]) {
    const page = openPage();
    if (listed) page.archivedChats.add("42");
    else page.drop("42");
    const read = await page.apply({ action: "read" }, 60000);
    assert.deepEqual([read.ok, read.retry, read.not_applied], [true, false, true]);
    assert.match(read.error, /^not applied at source: /);
    const unread = await page.apply({ id: 999, action: "unread" }, 60000);
    assert.deepEqual([unread.ok, page.marked, page.unarchived], [false, [], []]);
  }
});

test("mute: an item missing from the menu is still a failure, archived or not (a2899)", async () => {
  const page = openPage();
  page.archivedChats.add("42");
  const outcome = await page.apply({ action: "mute" });
  assert.deepEqual([outcome.ok, outcome.retry], [false, false]);
  assert.match(outcome.error, /no such item/);
});

test("a chat far down a list that recycles its rows is found, and never passed off as gone (a2899)", async () => {
  // The drawn rows never grow in number, which the hunt took for the end of the list after one page: deletes there
  // were held until they failed (live actions 894-896, 977), and archives were called done with nothing pressed.
  const recycled = Array.from({ length: 24 }, (_, i) => String(100 + i));
  for (const [action, pressed] of [["archive", "saved"], ["delete", "pressed"], ["unread", "marked"]]) {
    const page = openPage({ recycled });
    assert.equal(page.listed().length, 3);
    const outcome = await page.apply({ action, messenger_thread_id: "122" }, 34000);
    assert.deepEqual(outcome, { id: 484, ok: true, retry: false, error: "" }, action);
    assert.deepEqual(page[pressed], [action === "unread" ? "unread 122" : "122"]);
  }
});

test("the hunt for a row answers before the worker stops waiting, and says when it saw it all (a2899)", async () => {
  const deep = openPage({ recycled: Array.from({ length: 200 }, (_, i) => String(100 + i)) });
  const cut = await deep.apply({ action: "archive", messenger_thread_id: "nope" }, 30000);
  assert.deepEqual([cut.ok, cut.retry], [false, true], "a list not seen to its end proves nothing");
  const whole = openPage({ recycled: ["100", "101", "102", "103"] });
  assert.equal((await whole.apply({ action: "archive", messenger_thread_id: "nope" }, 30000)).ok, true);
  assert.equal((await whole.apply({ action: "delete", messenger_thread_id: "nope" }, 30000)).ok, true);
});

test("archive: a chat absent from a fully-walked Chats list is already archived -> done, no nav (a2884)", async () => {
  // Prime live (978-981, 986-989): re-sent archives of chats already archived (gone from Chats) held forever. A
  // complete-list absence -- the walk reached the bottom and the cid wasn't there -- is the done state, reported
  // idempotently, never by a page-reloading /archived/ visit.
  const gone = openPage();
  const done = await gone.apply({ id: 486, action: "archive", messenger_thread_id: "nope" }, 60000);
  assert.deepEqual([done.ok, done.retry], [true, false]);
  assert.deepEqual(gone.visits, []); // never navigated to /archived/ to confirm
});

test("archive: a chat absent only because the hunt hit its cap still holds and retries (a2884)", async () => {
  // A list the hunt could NOT walk to the bottom of (the hop cap hit while rows kept loading) is a PARTIAL walk:
  // an absent cid there is only one we failed to surface, never assumed archived. Hold and retry, never a false done.
  const many = Array.from({ length: 60 }, (_, i) => String(100 + i)); // more rows than the hunt's hop cap
  const page = openPage({ below: many });
  const held = await page.apply({ id: 487, action: "archive", messenger_thread_id: "nope" }, 120000);
  assert.deepEqual([held.ok, held.retry], [false, true]);
  assert.deepEqual(page.visits, []);
});

test("unread: a missing row is held and retried as before (a2884)", async () => {
  // A non-archive action has no idempotent "already done" state from an absence -- it still just holds.
  const unreadable = openPage();
  unreadable.drop("42");
  const heldUnread = await unreadable.apply({ id: 488, action: "unread" }, 60000);
  assert.deepEqual([heldUnread.ok, heldUnread.retry], [false, true]);
});

test("sweep: a small COMPLETE Chats walk still posts the authoritative inbox truth so a short list sweeps (a2884)", async () => {
  // Prime live: a 7-chat inbox never swept because the walk (3 here) was below INBOX_SWEEP_MIN and the payload was
  // never sent. A COMPLETE walk is authoritative at any size, so it posts complete=true and the server drops what
  // Scott deleted. A partial walk still needs the size floor, so it stays gated.
  const page = openPage({ sweeps: true });
  await page.run(80000);
  const truth = page.inboxTruth.find((t) => t.complete);
  assert.ok(truth, "a complete small walk posted the authoritative inbox truth");
  assert.deepEqual([...truth.threads].sort(), ["41", "42", "43"]);
});

test("sweep: the Chats walk stamps observed_at at the walk's START, view 'inbox' (a2985)", async () => {
  // The scrolling enumeration takes many seconds; its inbox-truth must carry WHEN the walk began, so the
  // server ages it from the start and a chat the user touched mid-walk is not overwritten by the stale read.
  const page = openPage({ sweeps: true });
  await page.run(80000);
  const truth = page.inboxTruth.find((t) => t.complete);
  assert.ok(truth, "the complete walk posted its truth");
  assert.match(truth.observed_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(truth.view, "inbox"); // it scrolls the real Chats grid
  // observed_at is the START: strictly before the moment the post fired, not re-stamped at the walk's end.
  assert.ok(new Date(truth.observed_at).getTime() < truth.postedAt, "observed_at is the walk's start, not its end");
});

test("read and unread: press Messenger's own item, and leave a chat already in that state alone", async () => {
  const page = openPage();
  page.unread.add("42").add("43");
  for (const [id, action, unread, marked] of [
    [1, "read", ["43"], ["read 42"]],
    [2, "read", ["43"], ["read 42"]], // already read there: done, and nothing pressed
    [3, "unread", ["43", "42"], ["read 42", "unread 42"]],
    [4, "unread", ["43", "42"], ["read 42", "unread 42"]],
  ]) {
    assert.deepEqual(await page.apply({ id, action }, 3000), { id, ok: true, retry: false, error: "" });
    assert.deepEqual([...page.unread], unread);
    assert.deepEqual(page.marked, marked);
    assert.equal(page.body.querySelector('[role="menu"]'), null, "the menu is closed again");
  }
});

test("read, unread, mute and unmute: a press Messenger ignored is never reported done (a2916)", async () => {
  for (const deaf of [false, true]) {
    for (const [action, before] of [["read", { unread: new Set(["42"]) }], ["unread", {}], ["mute", {}], ["unmute", { muted: true }]]) {
      const page = Object.assign(openPage(), { steps: STEPS, deaf }, before);
      const outcome = await page.apply({ action }, 30000);
      assert.deepEqual([outcome.ok, outcome.retry], [!deaf, false], action);
      if (deaf) assert.match(outcome.error, /didn't make the change/);
      assert.equal(page.body.querySelector('[role="menu"]'), null, "the menu is closed again");
      if (deaf) continue;
      const pressed = [page.marked.length, page.pressed.length];
      assert.equal((await page.apply({ id: 999, action }, 30000)).ok, true);
      assert.deepEqual([page.marked.length, page.pressed.length], pressed, "already so: nothing pressed");
    }
  }
});

test("send: the chat is opened, and the words go to it once", async () => {
  const page = openPage();
  assert.deepEqual(await page.send(), { ok: true, error: "" });
  assert.deepEqual(page.sent, [["42", "hello"]]);
});

test("send: it stops the background reading first, which opens nothing more", async () => {
  for (const lead of [100, 300, 700, 1500, 3000]) {
    const page = openPage({ sweeps: true });
    await page.run(15000 + lead); // the first sweep starts 15s after the page loads
    const outcome = await page.send({}, 60000);
    assert.equal(outcome.ok, true, `${lead}ms into the sweep: ${outcome.error}`);
    assert.deepEqual(page.sent, [["42", "hello"]]);
    assert.equal(page.opened.at(-1), "42");
    assert.deepEqual(page.visits, []);
  }
});

test("send: two at once go one after the other, each to its own chat", async () => {
  const page = openPage();
  const [first, second] = await Promise.all([page.send(), page.send({ id: 8, thread_id: "messenger:43", body: "hi" })]);
  assert.deepEqual([first.ok, second.ok], [true, true]);
  assert.deepEqual(page.sent, [["42", "hello"], ["43", "hi"]]);
});

test("send: nothing is typed unless the worker heard it was about to be, and the chat is still the open one", async () => {
  const unheard = openPage();
  unheard.typing = false;
  const moved = openPage();
  moved.onTyping = () => moved.show("41");
  for (const page of [unheard, moved]) {
    const outcome = await page.send();
    assert.deepEqual([outcome.ok, outcome.retry], [false, true]);
    assert.deepEqual(page.sent, []);
    assert.equal(page.box, undefined);
  }
});

// Run ``patch`` on chat 42's box each time Messenger draws it (the send opens the chat first).
function onBox(page, patch) {
  const show = page.show;
  page.show = (cid) => { show(cid); if (cid === "42") patch(page.body.querySelector('[role="main"] [role="textbox"]')); };
}
// Run ``then`` 200ms after Bento starts on the box, while it is still waiting to press Enter.
const whileTyping = (page, then) => onBox(page, (box) => {
  const focus = box.focus;
  box.focus = () => { focus(); page.later(200, () => then(box)); };
});

test("send: when he opens another chat before Enter, nothing is pressed, and the next try sends it once (a2830)", async () => {
  const page = openPage();
  let left;
  whileTyping(page, (box) => { left = left || box; if (left === box) page.show("41"); });
  const outcome = await page.send();
  assert.deepEqual([outcome.ok, outcome.retry, outcome.maybe_sent], [false, true, undefined]);
  assert.deepEqual(page.sent, []);
  onBox(page, (box) => { if (box !== left) box.words = left.words; }); // Messenger keeps each chat's unsent words
  assert.deepEqual(await page.send(), { ok: true, error: "" });
  assert.deepEqual(page.sent, [["42", "hello"]]);
});

test("send: a box redrawn before Enter is not pressed (a2830)", async () => {
  const page = openPage();
  let drawn = 0;
  whileTyping(page, () => { if (!drawn++) page.show("42"); });
  const outcome = await page.send();
  assert.deepEqual([outcome.ok, outcome.retry, page.sent], [false, true, []]);
});

test("send: a message that went is sent, whatever he types next (a2830)", async () => {
  const page = openPage();
  page.onSent = (box) => page.later(300, () => { box.words = "k"; });
  assert.deepEqual(await page.send(), { ok: true, error: "" });
  assert.deepEqual(page.sent, [["42", "hello"]]);
});

test("send: with no proof it went, it may have gone: never sent, never a plain failure, never retried (a2830)", async () => {
  const away = openPage();
  away.onSent = () => away.show("41"); // he leaves before the message settles
  const stuck = openPage({ sentMs: null }); // still sending when Bento stops looking
  const swallowed = openPage();
  swallowed.say = () => undefined; // the box emptied and no message appeared
  const old = openPage();
  old.say = () => undefined;
  old.said["42"] = [old.bubble("mid.old", "hello")]; // he had said the same thing before
  const theirs = openPage();
  theirs.say = (to) => theirs.body.querySelector('[role="log"]').add(theirs.bubble("mid.new", "hello", { from: "Someone " + to }));
  const late = openPage();
  late.say = () => late.later(500, () => late.body.querySelector('[role="log"]')
    .add(late.bubble("mid.older", "hello", { at: late.now - 3600000 }))); // history drawn late
  const broken = openPage(); // the page can't be read any more
  broken.onSent = () => { broken.body.querySelector('[role="log"]').querySelectorAll = () => { throw new Error("gone"); }; };
  for (const [what, page] of Object.entries({ away, stuck, swallowed, old, theirs, late, broken })) {
    const outcome = await page.send();
    assert.deepEqual([outcome.ok, !!outcome.retry, outcome.maybe_sent], [false, false, true], what);
    assert.match(outcome.error, /may have gone out; check Messenger before retrying$/, what);
    assert.equal(page.sent.length, 1, what);
  }
});

test("send: the same words sent twice are two messages (a2830)", async () => {
  const page = openPage();
  assert.equal((await page.send()).ok, true);
  assert.equal((await page.send({ id: 8 })).ok, true);
  assert.equal(page.sent.length, 2);
});

test("send: a message that talks about sending is not taken for one still on its way (a2830)", async () => {
  const page = openPage();
  assert.deepEqual(await page.send({ body: "I'm sending it now" }), { ok: true, error: "" });
});

test("send: an Enter Messenger ignores is a plain failure, and Bento takes its words back out (a2830)", async () => {
  const page = openPage();
  page.ignoresEnter = true;
  const outcome = await page.send();
  assert.deepEqual([outcome.ok, !!outcome.retry, outcome.maybe_sent, page.box.words], [false, false, undefined, ""]);
  assert.match(outcome.error, /did not accept the send/);
});

const LINES = "Dear Ann,\nsecond line\n\n- last";

test("send: a message of several lines lands with its line breaks, as a reply, a quoted one and a new chat (a2933)", async () => {
  const page = openPage();
  assert.deepEqual(await page.send({ body: LINES }), { ok: true, error: "" });
  assert.deepEqual(page.sent, [["42", LINES]]);
  const quoting = openWithBubbles();
  assert.equal((await quoting.send({ body: LINES.replace(/\n/g, "\r\n"), reply_to_message_id: stored("mid.2") })).ok, true);
  assert.deepEqual(quoting.sent.map(([, words]) => words), [LINES]);
  const fresh = openPage();
  newMessage(fresh, { waves: [[["Sam Rivera", "sam.jpg"]]] });
  assert.equal((await fresh.send({ ...compose, body: LINES })).ok, true);
  assert.deepEqual(fresh.sent, [["new chat", LINES]]);
});

test("send: a box that loses a line break is never sent, and Bento takes its words back out (a2933)", async () => {
  const page = openPage();
  page.losesBreaks = true;
  const outcome = await page.send({ body: LINES });
  assert.deepEqual([outcome.ok, !!outcome.retry, outcome.maybe_sent, page.sent, page.box.words], [false, false, undefined, [], ""]);
  assert.match(outcome.error, /lost the message's line breaks/);
});

test("send: the same words left in the box without their line breaks are typed again with them (a2933)", async () => {
  const page = openPage();
  onBox(page, (box) => { box.words = LINES.replace(/\n/g, ""); });
  assert.deepEqual(await page.send({ body: LINES }), { ok: true, error: "" });
  assert.deepEqual(page.sent, [["42", LINES]]);
});

test("send: words he has in the box are left alone, and the send waits (a2830)", async () => {
  const page = openPage();
  onBox(page, (box) => { box.words = "I was about to say"; });
  const outcome = await page.send();
  assert.deepEqual([outcome.ok, outcome.retry, page.sent], [false, true, []]);
  assert.equal(page.body.querySelector('[role="textbox"]').words, "I was about to say");
  const reply = openWithBubbles();
  const box = reply.body.querySelector('[role="textbox"]');
  box.words = "I was about to say";
  assert.equal((await reply.send({ reply_to_message_id: stored("mid.2") })).retry, true);
  assert.deepEqual([reply.quoted, reply.sent, box.words], [[], [], "I was about to say"], "nor turned into a reply");
});

test("send: what he types while Bento is typing is never sent (a2830)", async () => {
  const alone = openPage(); // Bento's own words never made it into the box
  alone.deaf = true;
  whileTyping(alone, (box) => { box.words = "wai"; });
  const mixed = openPage();
  whileTyping(mixed, (box) => { box.words += " wai"; });
  const [first, second] = [await alone.send(), await mixed.send()];
  assert.deepEqual([first.ok, first.retry, alone.sent, alone.box.words], [false, true, [], "wai"]);
  // Held, it would go out a second time once he sent the two together by hand.
  assert.deepEqual([second.ok, !!second.retry, second.maybe_sent, mixed.sent, mixed.box.words], [false, false, undefined, [], "hello wai"]);
});

const unarchive = { action: "unarchive" };

test("unarchive: going to the Archived list reloads the page, and the next ask finishes there and goes back", async () => {
  const session = {};
  const before = openPage({ session, open: { cid: "41", name: "Pat Lee", bubbles: [] } });
  before.reloads = true;
  assert.equal(await before.apply(unarchive), null); // the page that was asked is gone
  assert.deepEqual(before.visits, ["/archived/"]);
  const after = openPage({ session, at: "/archived/", archived: ["90", "42"], archivedMs: 5000 });
  await after.run(4000);
  assert.deepEqual(after.visits, []); // not taken home while the unarchive is still to come
  assert.deepEqual(await after.apply(unarchive), { id: 484, ok: true, retry: false, error: "" });
  assert.deepEqual([after.unarchived, after.saved, after.pressed, after.visits], [["42"], ["42"], [], ["/t/41"]]);
});

test("unarchive: a list still loading, or a row that stays, is held; a loaded list without the chat is done", async () => {
  const loading = openPage({ archived: ["42"], archivedMs: 60000 });
  const stays = openPage({ archived: ["42"], unarchives: false });
  for (const page of [loading, stays]) {
    const outcome = await page.apply(unarchive);
    assert.deepEqual([outcome.ok, outcome.retry], [false, true]);
  }
  const absent = openPage({ archivedMs: 5000 });
  assert.equal((await absent.apply(unarchive)).ok, true);
  assert.deepEqual([absent.unarchived, absent.visits], [[], ["/archived/", "/"]]);
});

test("unarchive: a tab where Scott is looking at the Archived list stays there", async () => {
  const page = openPage({ at: "/archived/", archived: ["42"], focused: true });
  assert.equal((await page.apply(unarchive)).ok, true);
  assert.deepEqual(page.visits, []);
});

test("send: a chat in neither list is looked for once more, then said to be missing", async () => {
  const page = openPage();
  page.drop("42");
  const first = await page.send();
  assert.deepEqual([first.ok, first.retry], [false, true]);
  assert.equal(page.visits.at(-1), "/"); // back on the chat list, where the next try starts
  const visits = page.visits.length;
  const second = await page.send();
  assert.match(second.error, /can't find this chat in Messenger/);
  assert.ok(!second.retry);
  assert.equal(page.visits.length, visits);
  assert.deepEqual(page.sent, []);
});

test("send: a chat list with no rows yet is waited for", async () => {
  const page = openPage();
  ["41", "42", "43"].forEach(page.drop);
  const outcome = await page.send();
  assert.deepEqual([outcome.ok, outcome.retry, page.visits], [false, true, []]);
});

// --- The row is LISTED but wouldn't open: each why names its stage and fires a content-free diag (a2879) ---
const openStages = (page) => page.diags.filter((d) => d.type === "messenger-open").map((d) => d.stage);

test("send: a listed chat whose pane lags the URL is opened by its own URL, and still sends (a2879)", async () => {
  // The row-click opens the chat (URL + article) but the pane proves it only after a beat -- the a2795 race Scott hit.
  const page = openPage({ paneSettleMs: 500 });
  assert.deepEqual(await page.send(), { ok: true, error: "" });
  assert.deepEqual(page.sent, [["42", "hello"]]);
  assert.deepEqual(openStages(page), []); // it recovered: no failure stage
});

test("send: a listed chat whose row won't open is opened by its own URL instead (a2879)", async () => {
  const page = openPage();
  page.body.querySelector('a[href="/t/42"]').press = null; // clicking the row does nothing
  assert.deepEqual(await page.send(), { ok: true, error: "" });
  assert.deepEqual(page.sent, [["42", "hello"]]);
  assert.ok(page.visits.includes("/t/42"), "it went to the chat's own URL");
});

test("send: a chat that opens but never proves the pane fails, naming the 'unproven' stage (a2879)", async () => {
  const page = openPage({ blindPane: true }); // the pane never switches to the chat, even by URL
  const outcome = await page.send();
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /could not open the conversation to reply/);
  assert.match(outcome.error, /pane/);
  assert.deepEqual(page.sent, []);
  assert.deepEqual(openStages(page), ["unproven"]);
});

test("send: a listed chat whose row and URL both won't open fails, naming the 'noopen' stage (a2879)", async () => {
  const page = openPage({ blindUrl: true });
  page.body.querySelector('a[href="/t/42"]').press = null; // neither the row nor its URL opens the chat
  const outcome = await page.send();
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /could not open the conversation to reply/);
  assert.match(outcome.error, /row wouldn't open/);
  assert.deepEqual(page.sent, []);
  assert.deepEqual(openStages(page), ["noopen"]);
});

test("send: an archived chat whose menu won't unarchive fails, naming the 'unarchive' stage (a2879)", async () => {
  const page = openPage({ archived: ["42"], archivedMs: 1, archivedUnarchive: false });
  page.drop("42"); // off the Chats list, only in Archived, whose row menu lacks "Unarchive chat"
  const outcome = await page.send();
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /could not open the conversation to reply/);
  assert.match(outcome.error, /Archived list/);
  assert.deepEqual(page.sent, []);
  assert.deepEqual(openStages(page), ["unarchive"]);
});

test("send: a loading archived list is held, naming the 'loading' stage (a2879)", async () => {
  const page = openPage({ archivedMs: 60000 }); // the Archived list draws but its rows never arrive in time
  page.drop("42");
  const outcome = await page.send();
  assert.deepEqual([outcome.ok, outcome.retry], [false, true]);
  assert.match(outcome.error, /archived list/);
  assert.ok(openStages(page).includes("loading"));
});

test("send: the generic open failures each fire exactly one content-free diag (a2879)", async () => {
  // Every "could not open" names its stage, and the diag carries the stage and host only -- no name or message text.
  const page = openPage({ blindPane: true });
  await page.send();
  const diag = page.diags.find((d) => d.type === "messenger-open");
  assert.deepEqual(Object.keys(diag).sort(), ["host", "stage", "type"]);
  assert.equal(diag.host, "www.messenger.com");
});

test("react: a chat that won't open to react names its stage too (a2879)", async () => {
  const page = openPage({ blindPane: true }); // chat 42 is listed but its pane never proves open
  let reply;
  const react = { thread_id: "messenger:42", source_message_id: "M42_x", emoji: "\u{1F44D}", dry_run: false, remove: false };
  page.listeners.forEach((fn) => fn({ type: "BENTO_REACT_MESSENGER", react }, null, (r) => { reply = r; }));
  await page.run(20000);
  assert.equal(reply.ok, false);
  assert.match(reply.error, /could not open the conversation to react/);
  assert.match(reply.error, /pane/);
  assert.deepEqual(openStages(page), ["unproven"]);
});

// The New message page as the live client draws it: the matches come in two waves, and only the link inside a
// match picks the person.
function newMessage(page, { waves, opens = true }) {
  const main = page.body.querySelector('[role="main"]');
  page.drop("42");
  page.picked = [];
  page.aborted = 0;
  page.body.add(new Node("div", { role: "button", "aria-label": "Scott Settings, help and more" }, [new Node("image", { "xlink:href": "https://cdn/me.jpg?a=1" })]));
  page.body.add(new Node("div", { role: "button", "aria-label": "Delete message draft" }, [], () => { page.aborted++; }));
  page.body.add(new Node("div", { role: "button", "aria-label": "Start a new message" }, [], () => {
    main.kids = [];
    const field = page.asked = main.add(new Node("input", { role: "combobox", type: "search", "aria-label": "Send message to" }));
    const list = page.body.add(new Node("div", { role: "listbox" }));
    field.focus = () => undefined;
    const option = ([name, photo]) => new Node("li", { role: "option", "aria-label": name }, [
      new Node("a", { role: "none" }, [new Node("image", { "xlink:href": `https://cdn/${photo}?b=2` })], () => {
        page.picked.push(photo);
        list.remove();
        if (!opens) return;
        main.add(new Node("div", { role: "button", "aria-label": `Remove  ${name} ` }));
        main.add(new Node("div", { role: "log", "aria-label": "Messages in conversation with " + name }));
        main.add(page.composer("new chat"));
      })]);
    field.dispatchEvent = () => waves.forEach((people, i) => page.later(400 + i * 900, () => {
      list.kids = [];
      people.forEach((person) => list.add(option(person)));
    }));
  }));
}
const compose = { kind: "compose", thread_id: "", to: "Sam Rivera" };

test("send: a new message to someone whose old chat was deleted starts a new one, his own name included", async () => {
  const page = openPage();
  newMessage(page, { waves: [[["Sam Rivera", "sam.jpg"]], [["Sam Rivera", "sam.jpg"], ["Sam Rivers", "x.jpg"]]] });
  const draft = { ...compose, thread_id: "messenger:42", to: "Sam Rivera (you)" };
  assert.equal((await page.send(draft)).retry, true);
  assert.deepEqual(await page.send(draft), { ok: true, error: "" });
  assert.equal(page.asked.value, "Sam Rivera");
  assert.deepEqual(page.sent, [["new chat", "hello"]]);
});

test("send: a name several people share goes to no one, even when the others are found late", async () => {
  const page = openPage();
  newMessage(page, { waves: [[["Sam Rivera", "sam.jpg"]], [["Sam Rivera", "sam.jpg"], ["Sam Rivera", "other.jpg"]]] });
  assert.match((await page.send(compose)).error, /more than one person/);
  assert.deepEqual([page.picked, page.sent, page.aborted], [[], [], 1]);
});

test("send: among several people with his own name, the one with his account's photo is him", async () => {
  const page = openPage();
  newMessage(page, { waves: [[["Sam Rivera", "x.jpg"], ["Sam Rivera", "me.jpg"], ["Sam Rivera", "y.jpg"]]] });
  assert.equal((await page.send(compose)).ok, true);
  assert.deepEqual([page.picked, page.sent], [["me.jpg"], [["new chat", "hello"]]]);
});

test("send: nothing is typed when picking the person opens no chat", async () => {
  const page = openPage();
  newMessage(page, { waves: [[["Sam Rivera", "sam.jpg"]]], opens: false });
  assert.match((await page.send(compose)).error, /didn't open a chat/);
  assert.deepEqual([page.picked, page.sent, page.aborted], [["sam.jpg"], [], 1]);
});

test("send: a new message he is writing himself is neither typed over nor deleted (a2830)", async () => {
  const page = openPage();
  newMessage(page, { waves: [[["Sam Rivera", "sam.jpg"]]] });
  const composer = page.composer;
  page.composer = (to) => { const box = composer(to); box.words = "his own"; return box; };
  const outcome = await page.send(compose);
  assert.deepEqual([outcome.ok, outcome.retry, page.sent, page.aborted], [false, true, [], 0]);
});

test("send: a new message that may have gone is not cleared away (a2830)", async () => {
  const page = openPage();
  page.say = () => undefined;
  newMessage(page, { waves: [[["Sam Rivera", "sam.jpg"]]] });
  const outcome = await page.send(compose);
  assert.deepEqual([outcome.ok, outcome.maybe_sent, page.sent.length, page.aborted], [false, true, 1, 0]);
});

test("requests visit: its slot is kept where Messenger can't wipe it, and an unreadable slot means no visit", async () => {
  const page = openPage({ sweeps: true });
  await page.run(80000);
  assert.deepEqual(page.visits.filter((where) => where.startsWith("/requests")), ["/requests/"]);
  assert.equal(Object.keys(page.kept).length, 1);
  const unreadable = openPage({ sweeps: true, storageFails: true });
  await unreadable.run(80000);
  assert.ok(unreadable.opened.length);
  assert.ok(!unreadable.visits.some((where) => where.startsWith("/requests")));
});

test("requests visit: both tabs are read to their real end, then the tab goes back", async () => {
  const session = { bentoMsgrWalkPending: "1", bentoMsgrReturnPath: "/t/41" };
  const page = openPage({ session, at: "/requests/", requests: { know: [], spam: ["71", "72", "73", "74", "75"] } });
  await page.run(60000);
  const all = { 71: "spam", 72: "spam", 73: "spam", 74: "spam", 75: "spam" };
  assert.deepEqual(page.requestsRead, [[all, true]]);
  assert.deepEqual(page.visits, ["/t/41"]);
});

test("requests visit: it makes way for a send, and clears nothing it didn't get to", async () => {
  const session = { bentoMsgrWalkPending: "1", bentoMsgrReturnPath: "/t/41" };
  const page = openPage({ session, at: "/requests/", requests: { know: ["70"], spam: ["71", "72", "73", "74", "75"] } });
  await page.run(5500); // two of the five are there
  assert.deepEqual(page.visits, []);
  page.listeners.forEach((fn) => fn({ type: "BENTO_MSGR_PROBE" }, null, () => undefined));
  await page.run(1000);
  assert.deepEqual(page.requestsRead, [[{ 70: "request", 71: "spam", 72: "spam" }, false]]);
  assert.deepEqual(page.visits, ["/t/41"]);
});

test("probe reports signed-in with a conversation grid and signed-out on a login form (a2850 S8)", () => {
  const probe = (page) => { let r; page.listeners.forEach((fn) => fn({ type: "BENTO_MSGR_PROBE" }, null, (x) => { r = x; })); return r; };
  const page = openPage();
  assert.equal(probe(page).signedIn, true); // the conversation grid is drawn -> signed in
  page.body.add(new Node("input", { name: "pass", type: "password" }));
  assert.equal(probe(page).signedIn, false); // a login form means signed-out, even with a grid behind it
});

test("a reply is stored with the message it quotes, and any other bubble without one", async () => {
  const quote = (words) => new Node("div", { role: "button", "aria-label": "Go to replied message" },
    [new Node("div", {}, ["Original message:"]), new Node("span", { dir: "auto" }, [words])]);
  const page = openPage({ open: { cid: "42", name: "Pat Lee", bubbles: [
    { id: "mid.$a", from: "Pat Lee", text: "lunch?" },
    { id: "mid.$b", from: "You", text: "yes", parts: [new Node("span", {}, ["You replied to Pat"]), quote("lunch?")] },
    { id: "mid.$c", from: "Pat Lee", text: "nice one", parts: [quote("Attachment")] },
  ] } });
  await page.run(5000);
  const quotes = page.batched.filter((m) => m.source_message_id.startsWith("M")).map((m) => [m.body_text, m.reply_to]);
  assert.deepEqual(quotes, [["lunch?", undefined], ["yes", "lunch?"], ["nice one", "Attachment"]]);
});

test("pictures: what Messenger shows is read without a login; faces, emoji and quoted pictures are told apart", async () => {
  const cdn = "https://scontent-x.xx.fbcdn.net/";
  const quoted = new Node("div", { role: "button", "aria-label": "Go to replied message" }, ["Original message:", picture(cdn + "quoted.jpg", 90)]);
  const page = openPage({
    open: { cid: "42", name: "Pat Lee", bubbles: [
      { id: "mid.1", from: "Pat Lee", text: "One image attached",
        parts: [picture(cdn + "photo.jpg", 127, "Open photo"), picture(cdn + "pat.jpg", 28, "Pat Lee"), picture(cdn + "seen.jpg", 14, "Seen by Pat Lee"), quoted] },
      { id: "mid.2", from: "Pat Lee", text: "nice \u{1F600}", parts: [picture(cdn + "emoji.png", 32, "\u{1F600}")] },
      { id: "mid.3", from: "Pat Lee", text: "One image attached",
        parts: [picture(cdn + "huge.jpg", 127), picture("https://elsewhere.example/fbcdn.net/x.jpg", 127)] },
    ] },
    dress: (body) => {
      const cells = body.querySelectorAll('[role="gridcell"]');
      cells[0].add(picture(cdn + "chat41.jpg", 56));
      [37, 37].forEach((wide, i) => cells[2].add(picture(cdn + `member${i}.jpg`, wide))); // an unnamed group
    },
  });
  await page.run(10000);
  const batched = JSON.parse(JSON.stringify(page.batched));
  const bubbles = batched.filter((m) => m.source_message_id.startsWith("M"));
  assert.deepEqual(bubbles.map((m) => (m.photos || []).map((p) => p.data)), [["bytes of photo.jpg"], [], []]);
  assert.deepEqual(bubbles.map((m) => m.avatar && m.avatar.data), ["bytes of pat.jpg", undefined, undefined]);
  const rows = Object.fromEntries(batched.filter((m) => m.source_message_id.startsWith("L"))
    .map((m) => [m.source_thread_id, m.avatar && m.avatar.data]));
  assert.deepEqual([rows[41], rows[43]], ["bytes of chat41.jpg", undefined]);
  assert.ok(page.fetched.every(([url, credentials, referrer]) => url.startsWith(cdn) && credentials === "omit" && referrer === "no-referrer"));
  assert.ok(!page.fetched.some(([url]) => /quoted|seen|emoji|member/.test(url)));
});

// A file as the live page draws it: a download link named for it, at a page-local address once Messenger has decrypted it.
const fileLink = (name, url) => new Node("a", { role: "link", target: "_blank", download: name, href: url }, [name]);

test("files: one Messenger has decrypted is named to Bento, and handed over even after the page lets it go (a2936)", async () => {
  const waiting = fileLink("late.txt", "#");
  const page = openPage({ open: { cid: "42", name: "Pat Lee", bubbles: [
    { id: "mid.1", from: "Pat Lee", text: "One file attached, named plan, v2.txt", parts: [fileLink("plan, v2.txt", "blob:https://www.messenger.com/a")] },
    { id: "mid.2", from: "Pat Lee", text: "One file attached, named film.mkv", parts: [fileLink("film.mkv", "blob:https://www.messenger.com/b")] },
    { id: "mid.3", from: "Pat Lee", text: "One file attached, named late.txt", parts: [waiting] },
    { id: "mid.4", from: "Pat Lee", text: "One file attached, named gone.txt", parts: [fileLink("gone.txt", "blob:https://www.messenger.com/gone")] },
  ] } });
  page.blobs = { "blob:https://www.messenger.com/a": 53, "blob:https://www.messenger.com/b": 25 * 1024 * 1024 + 1, "blob:https://www.messenger.com/c": 4 };
  await page.run(5000);
  const read = () => JSON.parse(JSON.stringify(page.batched.filter((m) => m.source_message_id.startsWith("M"))));
  const [plan, film, late, gone] = read();
  const url = "blob:https://www.messenger.com/a";
  assert.deepEqual(plan.files, [{ id: plan.source_message_id + "_0", name: "plan, v2.txt", mime: "application/octet-stream", size: 53, url }]);
  assert.deepEqual(plan.media, [{ kind: "file", url: "", title: "plan, v2.txt" }]);
  assert.equal(film.files[0].size, 25 * 1024 * 1024 + 1); // named, and too big for Bento to ask for
  assert.equal(late.files, undefined);
  assert.deepEqual([gone.files[0].name, gone.files[0].size], ["gone.txt", 0]);

  const ask = (address) => new Promise((resolve) => page.listeners.forEach((fn) => fn({ type: "BENTO_MSGR_FILE", file: { url: address } }, null, resolve)));
  page.blobs = { "blob:https://www.messenger.com/c": 4 }; // another chat was opened, and the page dropped its copies
  assert.deepEqual({ ...(await ask(url)) }, { data: "bytes of a" });
  assert.match((await ask("blob:https://www.messenger.com/b")).error, /no longer/);
  assert.match((await ask("https://www.messenger.com/elsewhere")).error, /no longer/);

  page.batched.length = 0;
  waiting.attrs.href = "blob:https://www.messenger.com/c"; // decrypted since: that bubble alone goes again
  page.listeners.forEach((fn) => fn({ type: "BENTO_SCRAPE_NOW" }, null, () => undefined));
  await page.run(2000);
  assert.deepEqual(read().map((m) => m.files.map((f) => f.name)), [["late.txt"]]);
});

test("files: the page holds a file of the largest size Bento keeps, and not so many that they fill its memory (a3046)", async () => {
  const at = (n) => "blob:https://www.messenger.com/f" + n;
  const numbers = Array.from({ length: 14 }, (_, n) => n);
  const page = openPage({ open: { cid: "42", name: "Pat Lee", bubbles: numbers.map((n) => (
    { id: "mid." + n, from: "Pat Lee", text: "One file attached, named f" + n, parts: [fileLink("f" + n, at(n))] })) } });
  page.blobs = Object.fromEntries(numbers.map((n) => [at(n), 25 * 1024 * 1024]));
  await page.run(5000);
  const ask = (n) => new Promise((resolve) => page.listeners.forEach((fn) => fn({ type: "BENTO_MSGR_FILE", file: { url: at(n) } }, null, resolve)));
  const held = [];
  for (const n of numbers) if ((await ask(n)).data) held.push(n);
  assert.deepEqual(held, numbers.slice(-12)); // 300 MB of them: the newest
});

test("a reaction added while the chat is open is sent, and so is its removal, but a redraw is not", async () => {
  const page = openPage({ open: { cid: "42", name: "Pat Lee", bubbles: [{ id: "mid.1", from: "Pat Lee", text: "hi" }] } });
  const look = async () => {
    page.batched.length = 0;
    page.listeners.forEach((fn) => fn({ type: "BENTO_SCRAPE_NOW" }, null, () => undefined));
    await page.run(2000);
    return page.batched.filter((m) => m.source_message_id.startsWith("M")).map((m) => JSON.parse(m.reactions || "[]").map((r) => r.emoji));
  };
  await page.run(5000);
  const bubble = page.body.querySelector('[role="article"]');
  assert.deepEqual(await look(), []); // sent when the page loaded, and nothing has changed
  const heart = bubble.add(new Node("img", { alt: "\u2764" }));
  assert.deepEqual(await look(), [["\u2764"]]);
  assert.deepEqual(await look(), []);
  heart.remove();
  assert.deepEqual(await look(), [[]]);
});

test("reactions: who reacted is read from the inline label, read-only, one emoji at a time (a2878)", async () => {
  const [thumb, heart, laugh] = ["\u{1F44D}", "❤", "\u{1F606}"];
  const label = (words) => new Node("div", { "aria-label": words });
  const page = openPage({ open: { cid: "42", name: "Pat Lee", bubbles: [
    // One reactor named outright.
    { id: "mid.r1", from: "Pat Lee", text: "lunch?", parts: [label("Sam Rivera reacted with " + thumb)] },
    // A group summary listing several, split on comma and "and".
    { id: "mid.r2", from: "Pat Lee", text: "on my way", parts: [label("Jordan Blake, Alex Mercer and Robin Shaw reacted with " + heart)] },
    // The other phrasing, on an outgoing bubble, and its own title (not just aria-label).
    { id: "mid.r3", from: "You", text: "nice", parts: [new Node("div", { title: laugh + " reaction from Lee Park" })] },
    // Two reactions on one bubble: each name ties to its own emoji, never bleeds onto the other.
    { id: "mid.r4", from: "Pat Lee", text: "deal", parts: [label("Sam Rivera reacted with " + thumb), label("Lee Park reacted with " + heart)] },
    // A plain count pill names nobody: reactors is omitted, emoji still kept.
    { id: "mid.r5", from: "Pat Lee", text: "ok", parts: [label(thumb + " 1 reaction")] },
  ] } });
  await page.run(5000);
  const byText = {};
  page.batched.filter((m) => m.source_message_id.startsWith("M")).forEach((m) => { byText[m.body_text] = JSON.parse(m.reactions || "[]"); });
  assert.deepEqual(byText["lunch?"], [{ emoji: thumb, count: 1, reactors: ["Sam Rivera"] }]);
  assert.deepEqual(byText["on my way"], [{ emoji: heart, count: 1, reactors: ["Jordan Blake", "Alex Mercer", "Robin Shaw"] }]);
  assert.deepEqual(byText["nice"], [{ emoji: laugh, count: 1, reactors: ["Lee Park"] }]);
  // Stored in MESSENGER_REACTIONS order (heart before thumb), each with only its own reactor.
  assert.deepEqual(byText["deal"], [{ emoji: heart, count: 1, reactors: ["Lee Park"] }, { emoji: thumb, count: 1, reactors: ["Sam Rivera"] }]);
  assert.deepEqual(byText["ok"], [{ emoji: thumb, count: 1 }]); // a bare count pill names no one
  // Read-only: no reaction label was ever clicked and no reactions menu was opened.
  page.body.querySelectorAll('[aria-label*="react" i], [title*="react" i]').forEach((n) => assert.ok(!n.heard.includes("click")));
  assert.equal(page.body.querySelector('[role="menu"]'), null);
});

test("a chat is a group when its row shows two faces, not a face and an emoji", async () => {
  const page = openPage({ dress: (body) => {
    const cells = body.querySelectorAll('[role="gridcell"]');
    [picture("https://x.xx.fbcdn.net/a.jpg", 56), picture("https://x.xx.fbcdn.net/e.png", 16, "\u{1F600}")].forEach((i) => cells[0].add(i));
    [picture("https://x.xx.fbcdn.net/b.jpg", 37), picture("https://x.xx.fbcdn.net/c.jpg", 37)].forEach((i) => cells[1].add(i));
  } });
  await page.run(5000);
  assert.deepEqual(page.batched.slice(0, 2).map((m) => [m.source_thread_id, m.chip]), [["41", "DM"], ["42", "Group DM"]]);
});

// A chat's row as Messenger draws it: its name, its last line with each emoji as an image, and its age.
function listed(cells, name, ...line) {
  const link = cells.querySelector("a");
  link.words = "";
  link.kids = [];
  link.attrs["aria-label"] = name;
  const parts = line.map((part) => (/^\p{Extended_Pictographic}/u.test(part)
    ? picture("https://x.xx.fbcdn.net/e.png", 16, part) : new Node("text", {}, [part])));
  [new Node("span", { dir: "auto" }, [name]), new Node("span", { dir: "auto" }, parts), new Node("span", { dir: "auto" }, ["1m"])]
    .forEach((span) => link.add(span));
}

test("a list row's text keeps its emoji, so one emoji note after another is a change", async () => {
  const page = openPage({ dress: (body) => {
    const cells = body.querySelectorAll("[role=gridcell]");
    listed(cells[0], "Pat Lee", "You: ", "\u{1F44D}");
    listed(cells[1], "Pat \u{1F680}", "on: ", "\u{2764}\u{FE0F}", " ok!");
    listed(cells[2], "Sam Roe", "You: plain");
  } });
  await page.run(5000);
  const rows = page.batched.filter((m) => m.source_message_id[0] === "L")
    .map((m) => [m.source_thread_id, m.from_address, m.snippet]);
  assert.deepEqual(rows, [["41", "self", "\u{1F44D}"], ["42", "", "on: \u{2764}\u{FE0F} ok!"], ["43", "self", "plain"]]);
});

const STEPS = {
  Report: [["Something else", "Other"], ["Scam", "Spam"], ["Submit"], [{ says: "Thanks for letting us know" }, "Done"]],
  "Mute notifications": [["Next"], ["For 15 minutes", "Until I turn it back on", "Mute"]],
};

test("report spam and mute: each dialog screen is waited for and only its own button is pressed, in order", async () => {
  for (const [action, pressed] of [["spam", ["Other", "Spam", "Submit"]], ["mute", ["Next", "Until I turn it back on", "Mute"]]]) {
    const page = openPage();
    page.steps = STEPS;
    assert.equal((await page.apply({ action, dry_run: true })).ok, true);
    assert.deepEqual(page.pressed, [], "a dry run presses nothing");
    assert.equal((await page.apply({ action })).ok, true, action);
    assert.deepEqual(page.pressed, pressed);
    assert.equal(page.body.querySelector('[role="dialog"]'), null);
  }
});

test("report spam: a screen without the expected button stops there, closes the dialog and says so", async () => {
  const page = openPage();
  page.steps = { Report: [["Other"], ["Scam", "Nudity"], ["Submit"]] };
  const outcome = await page.apply({ action: "spam" });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /confirmation did not appear/);
  assert.deepEqual([page.pressed, page.cancelled], [["Other"], 1]);
  assert.equal(page.body.querySelector('[role="dialog"]'), null);
});

test("report spam: it is done only once Messenger says it has the report, and never reported twice (a2923)", async () => {
  const kept = { says: "This chat has been reported and sent for review" }; // on the Submit screen, and on the next one too
  const report = (...last) => ({ Report: [["Other"], ["Spam"], [...(last[0] || []).filter((part) => part === kept), "Submit"], ...last] });
  const spam = { action: "spam" };
  const submits = (page) => page.pressed.filter((label) => label === "Submit").length;
  // The dialog just goes, or goes on to something that isn't a thank-you: pressed, but no proof, so it isn't pressed again.
  for (const last of [[], [[kept, "Block"]], [[{ says: "This chat will be reported and sent" }, "Block"]], [[{ says: "Something went wrong. Thanks for your patience." }, "OK"]], [["Block"]]]) {
    const page = Object.assign(openPage(), { steps: report(...last) });
    for (let i = 0; i < 2; i++) {
      const outcome = await page.apply(spam, 60000);
      assert.deepEqual([outcome.ok, outcome.retry, submits(page)], [false, false, 1], JSON.stringify(last));
      assert.match(outcome.error, /didn't say it has the report; check the chat in Messenger: spam$/);
      assert.equal(page.body.querySelector('[role="dialog"]'), null);
    }
    // Nor after a reload; a report he asks for anew is another action, and goes out.
    const reloaded = Object.assign(openPage({ kept: page.kept }), { steps: STEPS });
    assert.deepEqual([(await reloaded.apply(spam)).ok, reloaded.pressed], [false, []]);
    assert.equal((await reloaded.apply({ ...spam, id: 485 })).ok, true);
  }
  // A press Messenger ignored left its screen as it was: that one failed, and the next try may press it.
  const deaf = Object.assign(openPage(), { steps: STEPS, ignoresSubmit: true });
  assert.match((await deaf.apply(spam, 60000)).error, /didn't make the change/);
  deaf.ignoresSubmit = false;
  assert.deepEqual([(await deaf.apply(spam, 60000)).ok, submits(deaf)], [true, 2]);
  // Done, its reply lost: the same action again presses nothing.
  assert.deepEqual([(await deaf.apply(spam)).ok, submits(deaf)], [true, 2]);
  // A notice outside the dialog counts too; one that was there before, or a message in the chat, doesn't.
  for (const [role, early, ok] of [["status", false, true], ["status", true, false], ["article", false, false]]) {
    const page = Object.assign(openPage(), { steps: report() });
    const say = () => page.body.add(new Node("div", { role }, ["Thank you, we received your report"]));
    if (early) say(); else page.later(1500, say);
    assert.equal((await page.apply(spam, 60000)).ok, ok, role + early);
  }
});

test("report spam: with Bento's record out of reach nothing is submitted (a2923)", async () => {
  for (const what of ["get", "set"]) {
    const page = Object.assign(openPage(), { steps: STEPS });
    page.broken[what] = true;
    const outcome = await page.apply({ action: "spam" });
    assert.deepEqual([outcome.ok, page.pressed.includes("Submit")], [false, false], what);
    assert.match(outcome.error, /not pressed/);
    assert.equal(page.body.querySelector('[role="dialog"]'), null);
  }
});

// Two bubbles in the open chat, each with Messenger's own Reply and "React with an emoji" on it. The reaction menu
// ticks the ones that are his, as ``mine`` says, and pressing one toggles it on the bubble.
function openWithBubbles({ controls = true, mine = {}, sticky = false } = {}) {
  const page = openPage({ open: { cid: "42", name: "Pat Lee", bubbles: ["mid.1", "mid.2"].map((id) => ({ id, from: "Pat Lee", text: "hi",
    parts: controls ? [new Node("div", { role: "button", "aria-label": "Reply" }), new Node("div", { role: "button", "aria-label": "React with an emoji" })] : [] })) } });
  const main = page.body.querySelector('[role="main"]');
  main.add(page.composer("42"));
  page.quoted = [];
  page.toggled = [];
  page.bubbles = main.querySelectorAll('[role="article"]');
  if (controls) page.bubbles.forEach((bubble) => {
    const id = bubble.attrs["data-message-id"];
    const pills = bubble.add(new Node("div", { "aria-label": "Reactions" }));
    const draw = () => { pills.attrs["aria-label"] = mine[id] ? mine[id] + " 1 reaction" : ""; };
    draw();
    bubble.querySelector('[aria-label="Reply"]').press = () => page.quoted.push(id);
    bubble.querySelector('[aria-label="React with an emoji"]').press = () => {
      const menu = page.body.add(new Node("div", { role: "menu", "aria-label": "Messages reactions" }, ["\u{1F44D}", "\u{1F606}"].map((emoji) =>
        new Node("div", { role: "menuitemradio", "aria-checked": String(mine[id] === emoji) }, [picture("", 32, emoji)], () => {
          page.toggled.push([id, emoji]);
          if (!sticky) { mine[id] = mine[id] === emoji ? "" : emoji; draw(); }
        }))));
      page.closeMenu = () => { if (menu.parentElement) menu.remove(); };
    };
  });
  return page;
}
const { hash } = require("../../extension/chrome/messenger-content.js");
const stored = (id) => "M42_" + hash(id);

test("direct reply: Messenger's Reply on that very bubble is pressed, then the words are sent", async () => {
  const page = openWithBubbles();
  assert.deepEqual(await page.send({ reply_to_message_id: stored("mid.2") }), { ok: true, error: "" });
  assert.deepEqual([page.quoted, page.sent], [["mid.2"], [["42", "hello"]]]);
});

test("direct reply: without the bubble or its Reply button nothing is sent, not even as a plain reply", async () => {
  for (const [page, id, why] of [[openWithBubbles(), "mid.9", /not rendered/], [openWithBubbles({ controls: false }), "mid.2", /reply control not found/]]) {
    const outcome = await page.send({ reply_to_message_id: stored(id) });
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, why);
    assert.deepEqual([page.quoted, page.sent], [[], []]);
  }
});

test("react: only a change is pressed, on that very bubble, and the menu never stays open", async () => {
  const [thumb, laugh] = ["\u{1F44D}", "\u{1F606}"];
  const react = async (quirks, ask) => {
    const page = openWithBubbles(quirks);
    let reply;
    const sent = { thread_id: "messenger:42", source_message_id: stored("mid.2"), emoji: thumb, dry_run: false, remove: false, ...ask };
    page.listeners.forEach((fn) => fn({ type: "BENTO_REACT_MESSENGER", react: sent }, null, (r) => { reply = r; }));
    await page.run(20000);
    assert.equal(page.body.querySelector('[role="menu"]'), null, "menu left open");
    return [reply.ok, page.toggled];
  };
  const pressed = [["mid.2", thumb]];
  assert.deepEqual(await react({}, {}), [true, pressed]);
  assert.deepEqual(await react({}, { dry_run: true }), [true, []]);
  assert.deepEqual(await react({ mine: { "mid.2": thumb } }, {}), [true, []], "already his");
  assert.deepEqual(await react({ mine: { "mid.2": thumb } }, { remove: true }), [true, pressed]);
  assert.deepEqual(await react({ mine: { "mid.2": laugh } }, { remove: true }), [true, []], "nothing of his to take back");
  assert.deepEqual(await react({ mine: { "mid.2": thumb }, sticky: true }, { remove: true }), [false, pressed], "still shown");
  assert.deepEqual(await react({}, { source_message_id: stored("mid.9") }), [false, []]);
});

test("react: the emoji is picked only from this message's own menu, and done only once it shows there (a2830)", async () => {
  const thumb = "\u{1F44D}";
  const react = async (page) => {
    let reply;
    const sent = { thread_id: "messenger:42", source_message_id: stored("mid.2"), emoji: thumb, dry_run: false, remove: false };
    page.listeners.forEach((fn) => fn({ type: "BENTO_REACT_MESSENGER", react: sent }, null, (r) => { reply = r; }));
    await page.run(20000);
    return reply;
  };
  const picker = (page, i) => page.bubbles[i].querySelector('[aria-label="React with an emoji"]');
  // Another message's menu is open and stays; this message's button opens nothing.
  const other = openWithBubbles();
  picker(other, 0).click();
  other.closeMenu = null;
  picker(other, 1).press = () => undefined;
  assert.equal((await react(other)).ok, false);
  assert.deepEqual(other.toggled, []);
  // A menu Messenger left behind, hidden, is passed over for the one that opens.
  const stale = openWithBubbles();
  picker(stale, 0).click();
  stale.body.querySelector('[role="menu"]').hidden = true;
  stale.closeMenu = null;
  assert.equal((await react(stale)).ok, true);
  assert.deepEqual(stale.toggled, [["mid.2", thumb]]);
  // Two menus appear at once: the button's own name for its menu decides, and without one nothing is picked.
  for (const named of [true, false]) {
    const two = openWithBubbles();
    const [first, second] = [picker(two, 0), picker(two, 1)];
    const open = second.press;
    second.press = () => {
      first.click();
      open();
      const menus = two.body.querySelectorAll('[role="menu"]');
      menus.forEach((menu, i) => { menu.attrs.id = "menu" + i; });
      if (named) second.attrs["aria-controls"] = "menu1";
      two.closeMenu = () => menus.forEach((menu) => menu.parentElement && menu.remove());
    };
    assert.equal((await react(two)).ok, named);
    assert.deepEqual(two.toggled, named ? [["mid.2", thumb]] : []);
  }
  // The page can't be read any more once it was pressed: that is answered too, and not as done.
  const broken = openWithBubbles();
  const press = picker(broken, 1).press;
  picker(broken, 1).press = () => {
    press();
    const item = broken.body.querySelector('[role="menuitemradio"]');
    item.press = () => {
      const bubble = broken.bubbles[1];
      const read = bubble.querySelectorAll;
      let failed = false; // once, on the reaction being looked for
      bubble.querySelectorAll = (selector) => {
        if (failed || !selector.includes("react")) return read.call(bubble, selector);
        failed = true;
        throw new Error("gone");
      };
    };
  };
  assert.equal((await react(broken) || {}).ok, false);
  // Pressed, but it never shows on the message.
  const lost = openWithBubbles({ sticky: true });
  assert.equal((await react(lost)).ok, false);
  assert.deepEqual(lost.toggled, [["mid.2", thumb]]);
  // Someone else's thumb was there already, so the menu's tick is what proves his.
  for (const sticky of [false, true]) {
    const shared = openWithBubbles({ sticky });
    shared.bubbles[1].add(new Node("div", { "aria-label": thumb + " reaction from Pat Lee" }));
    assert.equal((await react(shared)).ok, !sticky);
    assert.deepEqual(shared.toggled, [["mid.2", thumb]]);
  }
});

test("react: his reaction taken back is gone even where someone else's same one stays (a2899)", async () => {
  const thumb = "\u{1F44D}";
  for (const sticky of [false, true]) {
    const page = openWithBubbles({ mine: { "mid.2": thumb }, sticky });
    page.bubbles[1].add(new Node("div", { "aria-label": thumb + " reaction from Pat Lee" }));
    let reply;
    const sent = { thread_id: "messenger:42", source_message_id: stored("mid.2"), emoji: thumb, dry_run: false, remove: true };
    page.listeners.forEach((fn) => fn({ type: "BENTO_REACT_MESSENGER", react: sent }, null, (r) => { reply = r; }));
    await page.run(20000);
    assert.deepEqual([page.toggled, reply.ok], [[["mid.2", thumb]], !sticky]);
    assert.equal(page.body.querySelector('[role="menu"]'), null, "menu left open");
  }
});

test("react: a reaction taken back is not called gone when he has left the chat (a2830)", async () => {
  const thumb = "\u{1F44D}";
  const page = openWithBubbles({ mine: { "mid.2": thumb }, sticky: true });
  const picker = page.bubbles[1].querySelector('[aria-label="React with an emoji"]');
  const open = picker.press;
  picker.press = () => { open(); page.later(200, () => page.show("41")); };
  let reply;
  const sent = { thread_id: "messenger:42", source_message_id: stored("mid.2"), emoji: thumb, dry_run: false, remove: true };
  page.listeners.forEach((fn) => fn({ type: "BENTO_REACT_MESSENGER", react: sent }, null, (r) => { reply = r; }));
  await page.run(20000);
  assert.deepEqual([page.toggled, reply.ok], [[["mid.2", thumb]], false]);
});
