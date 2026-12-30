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
class Node {
  constructor(tag, attrs = {}, kids = [], press = null) {
    Object.assign(this, { tag, attrs, press, tagName: tag.toUpperCase(), kids: [], parentElement: null, heard: [],
      scrollTop: 0, scrollHeight: 0, clientHeight: 0 });
    kids.forEach((kid) => (typeof kid === "string" ? (this.words = kid) : this.add(kid)));
  }
  add(kid) { kid.parentElement = this; this.kids.push(kid); return kid; }
  remove() { this.parentElement.kids = this.parentElement.kids.filter((k) => k !== this); this.parentElement = null; }
  get children() { return this.kids; }
  get textContent() { return (this.words || "") + this.kids.map((k) => k.textContent).join(""); }
  get all() { return this.kids.flatMap((k) => [k, ...k.all]); }
  getAttribute(name) { return this.attrs[name] ?? null; }
  hasAttribute(name) { return name in this.attrs; }
  querySelectorAll(selector) { return this.all.filter((el) => matches(el, selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) { return matches(this, selector) ? this : this.parentElement && this.parentElement.closest(selector); }
  getClientRects() { return [{}]; }
  click() { this.dispatchEvent({ type: "click" }); }
  dispatchEvent(event) {
    this.heard.push(event.type);
    if (event.type !== "click" || !this.press || this.attrs["aria-disabled"] === "true") return;
    const real = this.heard.includes("pointerdown") && this.heard.includes("mouseup");
    this.heard = [];
    this.press(real);
  }
}

function openPage({ menuMs = 147, dialogMs = 88, goneMs = 400, realOnly = false, stubborn = false, focused = false } = {}) {
  const page = { now: 1e12, timers: [], listeners: [], stored: {}, cancelled: 0, pressed: [], diags: [], unread: new Set(), marked: [] };
  const later = (ms, fn) => page.timers.push({ at: page.now + (ms || 0), fn });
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
  page.drop = (cid) => grid.kids.filter((row) => row.querySelector(`a[href="/t/${cid}"]`)).forEach((row) => row.remove());
  ["41", "42", "43"].forEach((cid) => {
    const more = button("", () => {
      more.attrs["aria-expanded"] = "true";
      later(menuMs, () => {
        const close = () => { more.attrs["aria-expanded"] = "false"; if (menu.parentElement) menu.remove(); };
        const item = (label, press) => new Node("div", { role: "menuitem" }, [label], () => { close(); press(); });
        const mark = page.unread.has(cid)
          ? item("Mark as read", () => { page.marked.push("read " + cid); page.unread.delete(cid); })
          : item("Mark as unread", () => { page.marked.push("unread " + cid); page.unread.add(cid); });
        const menu = new Node("div", { role: "menu" }, [mark, item("Archive chat", () => page.drop(cid)),
          item("Delete chat", () => { if (!page.noDialog) later(dialogMs, () => page.openDialog(cid)); })]);
        body.add(menu);
        page.closeMenu = close;
        if (page.onMenu) page.onMenu();
      });
    }, { "aria-label": "More options for Someone", "aria-expanded": "false" });
    const link = new Node("a", { href: "/t/" + cid }, ["Someone"]);
    grid.add(new Node("div", { role: "row" }, [new Node("div", { role: "gridcell" }, [link, more])]));
  });

  const document = Object.assign(new Node("html", {}, [body]), {
    body, documentElement: body, visibilityState: "visible", hasFocus: () => focused, addEventListener: () => undefined,
    getElementById: () => null, dispatchEvent: (e) => { if (e.key === "Escape" && page.closeMenu) page.closeMenu(); },
  });
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [page.now])); }
    static now() { return page.now; }
  }
  class FakeEvent { constructor(type, init) { Object.assign(this, init, { type }); } }
  const storage = (kept) => ({ getItem: (k) => kept[k] ?? null, setItem: (k, v) => { kept[k] = String(v); }, removeItem: (k) => { delete kept[k]; } });
  const context = vm.createContext({
    console, URL, document, Date: FakeDate, Event: FakeEvent, MouseEvent: FakeEvent, PointerEvent: FakeEvent, KeyboardEvent: FakeEvent,
    location: { hostname: "www.messenger.com", host: "www.messenger.com", pathname: "/", search: "" },
    localStorage: storage(page.stored), sessionStorage: storage({}),
    setTimeout: (fn, ms) => later(ms, fn), clearTimeout: () => undefined, setInterval: () => 0,
    fetch: () => new Promise(() => undefined),
    MutationObserver: function () { this.observe = this.disconnect = () => undefined; },
    chrome: { runtime: { id: "bento", getManifest: () => ({ version: "1" }), onMessage: { addListener: (fn) => page.listeners.push(fn) },
      sendMessage: (m, reply) => {
        if (m.type === "BENTO_BG_TICK") { later(m.ms, () => reply({ ok: true })); return; }
        if (m.diag) page.diags.push(m.diag);
        if (reply) reply({ ok: true, stored: (m.messages || []).length });
      } } },
  });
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
  page.apply = async (action, ms = 30000) => {
    let reply;
    const sent = { id: 484, messenger_thread_id: "42", dry_run: false, ...action };
    page.listeners.forEach((fn) => fn({ type: "BENTO_APPLY_ACTIONS", actions: [sent] }, null, (r) => { reply = r; }));
    await page.run(ms);
    return reply ? { ...reply.results[0] } : null;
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
  // A different delete of a chat that isn't listed was never pressed: it is held, not called done.
  const other = await page.apply({ ...remove, id: 999 }, 60000);
  assert.deepEqual([other.ok, other.retry], [false, true]);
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

test("archive: the late menu is waited for too", async () => {
  const page = openPage();
  assert.equal((await page.apply({ action: "archive" })).ok, true);
  assert.deepEqual(page.listed(), ["41", "43"]);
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
