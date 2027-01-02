// What Scott types in a conversation survives whatever redraws it, and is saved as a draft (a2915). Before, any
// refresh of the open Messenger or LinkedIn conversation (an action, a new message, a sync) built an empty box over
// the one he was typing in. These run the page's own code, its box and its editor, over a small DOM and a server that
// keeps drafts as Bento's does.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const SOURCES = require("./sources.api.json");

const read = (name) => fs.readFileSync(path.join(__dirname, "../../web/static", name), "utf8");
const LEFTPANE = read("app-leftpane.js");
const SOURCE = [
  read("app.js"), read("app-thread.js"), read("app-compose.js"), read("app-composer.js"), read("app-texts.js"),
  LEFTPANE.slice(LEFTPANE.indexOf("  let draftsAsked"), LEFTPANE.indexOf("  // Why a draft is listed")),
].join("\n");
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(setImmediate); };

// A tree that behaves like the browser's where it matters here: a node taken off the page loses the cursor.
function dom() {
  const doc = { activeElement: null, listeners: {}, visibilityState: "visible" };
  class Node {
    constructor(tag) { Object.assign(this, { tag, childNodes: [], parentNode: null, className: "", value: "", on: {}, attrs: {}, text: "", scrollTop: 0, classList: { toggle() {}, contains: () => false } }); }
    get firstChild() { return this.childNodes[0] || null; }
    get textContent() { return this.text + this.childNodes.map((n) => n.textContent).join(""); }
    set textContent(text) { [...this.childNodes].forEach((n) => n.remove()); this.text = text; }
    get hidden() { return !!this.isHidden; }
    set hidden(on) { this.isHidden = on; }
    contains(node) { return node === this || this.childNodes.some((n) => n.contains(node)); }
    remove() {
      if (!this.parentNode) return;
      if (this.contains(doc.activeElement)) doc.activeElement = null;
      this.parentNode.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1);
      this.parentNode = null;
    }
    insertBefore(node, before) {
      (node.tag === "#fragment" ? [...node.childNodes] : [node]).forEach((n) => {
        n.remove();
        this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, n);
        n.parentNode = this;
      });
      return node;
    }
    appendChild(node) { return this.insertBefore(node, null); }
    setAttribute(key, value) { this.attrs[key] = value; }
    removeAttribute(key) { delete this.attrs[key]; }
    addEventListener(type, fn) { this.on[type] = fn; }
    focus() { doc.activeElement = this; }
    querySelectorAll() { return []; } // the open cards: app.test.js and the browser flows cover those
    querySelector() { return this.label || (this.label = new Node("span")); }
    closest() { return this.row || (this.row = new Node("div")); }
    all(test, out = []) { if (test(this)) out.push(this); this.childNodes.forEach((n) => n.all(test, out)); return out; }
  }
  Object.assign(doc, {
    createElement: (tag) => new Node(tag), createDocumentFragment: () => new Node("#fragment"),
    ids: { "editor-forwarded": new Node("section"), "editor-replying": new Node("section") },
    getElementById(id) { return id === "editor-title" ? new Node("h2") : this.ids[id] || null; }, addEventListener(type, fn) { this.listeners[type] = fn; }, removeEventListener() {},
  });
  return { doc, Node };
}

// Bento's drafts: what the page asks of them, kept as the server keeps them.
function server() {
  const drafts = new Map();
  const seen = { posts: [], sent: [], down: false };
  const gone = (status) => { throw new Error("HTTP " + status); };
  function answer(method, url, body) {
    seen.posts.push([method, url]);
    if (seen.down) throw new Error("Failed to fetch");
    const [, , , id, verb] = url.split("/");
    if (!id) {
      if (method === "GET") return { drafts: [...drafts.values()].filter((d) => d.state !== "sent" && (d.body.trim() || d.result)).reverse() };
      const made = { id: drafts.size + 1, source: String(body.thread_id).split(":")[0], account: "me", kind: body.kind, thread_id: body.thread_id,
        body: body.body || "", reply_to_message_id: "", state: "draft", result: "", maybe_sent: false };
      drafts.set(made.id, made);
      return { ...made };
    }
    const draft = drafts.get(Number(id)) || gone(404);
    if (method === "GET") return { ...draft };
    if (method === "DELETE") { drafts.delete(draft.id); return { deleted: true }; }
    if (verb === "arm") return { token: "t" };
    if (verb === "send") { draft.state = "queued"; seen.sent.push([draft.thread_id, draft.body, draft.reply_to_message_id]); return { ...draft }; }
    if (verb === "close") return {};
    if (draft.state !== "draft") gone(409);
    return { ...Object.assign(draft, body) };
  }
  return { drafts, seen, ask: async (...args) => JSON.parse(JSON.stringify(answer(...args))) };
}

/** The page with nothing open. ``srv`` carries drafts over from a page before it. */
function page(srv = server()) {
  const { doc, Node } = dom();
  const detail = new Node("div");
  const timers = new Map();
  let ticket = 0;
  const win = { listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } };
  const toasts = [];
  const field = () => new Node("input");
  const sandbox = {
    document: doc, window: win, detailContent: detail, console: { warn() {} }, encodeURIComponent, Date,
    el: (tag, className, text) => Object.assign(new Node(tag), { className: className || "", text: text || "" }),
    setTimeout: (fn, ms, ...args) => { timers.set(ticket += 1, () => fn(...args)); return ticket; },
    clearTimeout: (id) => timers.delete(id), setInterval: () => 0, clearInterval() {},
    currentThread: null, renderedThreadId: "", viewMode: "original", toggleSummary: new Node("button"), toggleOriginal: new Node("button"), draftsNeeding: [], heldActions: [], draftsView: { hidden: true },
    overlays: [], openOverlay(view) { sandbox.overlays.push(view); }, closeOverlay() { sandbox.overlays.pop(); },
    editorView: new Node("div"), editorPanel: new Node("div"), editorFrom: field(), editorTo: field(), editorCc: field(),
    editorSubject: field(), editorBody: field(), editorStatus: field(), editorSend: field(), editorAi: field(),
    renderSidebar() {}, bodiesHere: () => Promise.resolve(), showToast: (text) => toasts.push(text), showError: (text) => toasts.push(text), openThread: (tid) => sandbox.opened.push(tid),
    opened: [], watchSend() {}, watchReaction() {}, svgIcon: () => new Node("svg"),
    getJSON: async (url) => (url === "/api/accounts" ? { accounts: [{ address: "me", kind: "gmail", enabled: true }] } : srv.ask("GET", url)),
    postJSON: (url, body) => srv.ask("POST", url, body),
    postJSON2: (method, url, body) => srv.ask(method, url, body),
    deleteDraft: async (id) => (await srv.ask("DELETE", "/api/drafts/" + id)).deleted,
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(SOURCE, ctx);
  vm.runInContext("renderMessageCard = function (m) { return el('article', 'bento-msg', m.body_text); }; messageAvatar = function () { return el('i'); };", ctx);
  const run = (code) => vm.runInContext(code, ctx);
  sandbox.sources = SOURCES;
  run("BENTO_SOURCES = sources");
  const line = (tid, id, text, from = "ann") => ({ message_id: tid.split(":")[0] + ":" + id, source: tid.split(":")[0], from_address: from, body_text: text });
  const p = {
    srv, sandbox, toasts, doc, win, run, detail,
    /** The conversation as the server has it now, drawn as a sync, an action or a new message draws it. */
    show(tid, ...extra) {
      sandbox.currentThread = { thread_id: tid, source: tid.split(":")[0], messages: [line(tid, "m1", "Lunch on Friday?"), ...extra.map((t, i) => line(tid, "x" + i, t))] };
      sandbox.renderedThreadId = tid;
      run("renderDetailBody()");
    },
    box: () => detail.all((n) => n.tag === "textarea")[0],
    type(text) {
      const box = p.box();
      box.focus();
      Object.assign(box, { value: text, selectionStart: 3, selectionEnd: 5 });
      box.on.input();
    },
    press(label) { const hit = detail.all((n) => n.tag === "button" && (n.textContent === label || n.attrs["aria-label"] === label))[0]; assert.ok(hit, "no button " + label); hit.on.click(); },
    words: () => detail.textContent,
    /** Let the timers that are waiting fire, and what they start finish. */
    async tick() { const due = [...timers.values()]; timers.clear(); due.forEach((fn) => fn()); await settle(); },
    saved: () => [...srv.drafts.values()].filter((d) => d.state === "draft").map((d) => [d.thread_id, d.body, d.reply_to_message_id]),
  };
  return p;
}

const BOXES = ["messenger:9", "linkedin:2-abc", "messages:c1"];

for (const tid of BOXES) {
  const name = tid.split(":")[0];

  test(name + ": a redraw leaves the box, its words, the quote and the cursor exactly where they were", async () => {
    const p = page();
    p.show(tid);
    p.run(`replyInBox("${tid}", { smid: "m1", snippet: "Lunch on Friday?" })`);
    p.type("Yes, Frid");
    const box = p.box();
    for (const redraw of [() => p.show(tid, "Or Monday?"), () => p.run("renderDetailBody()"), () => p.run("loadDrafts()")]) {
      await redraw();
      assert.equal(p.box(), box, "the same box, so a half-composed word and a click under way survive too");
      assert.deepEqual([box.value, p.doc.activeElement === box, box.selectionStart, box.selectionEnd], ["Yes, Frid", true, 3, 5]);
      assert.match(p.words(), /Replying toLunch on Friday\?/);
      assert.equal(p.detail.all((n) => n.tag === "textarea").length, 1);
    }
    assert.match(p.words(), /^Lunch on Friday\?Or Monday\?/, "and what arrived is drawn above it");
    p.press("Send");
    await settle();
    assert.deepEqual(p.srv.seen.sent, [[tid, "Yes, Frid", "m1"]]);
    assert.equal(p.box().value, "");
  });

  test(name + ": what is typed is a draft within a second, and comes back after a reload", async () => {
    const p = page();
    p.show(tid);
    p.run(`replyInBox("${tid}", { smid: "m1", snippet: "Lunch on Friday?" })`);
    p.type("Half a thou");
    await p.tick();
    assert.deepEqual(p.saved(), [[tid, "Half a thou", "m1"]]);
    p.type("Half a thought");
    await p.tick();
    assert.deepEqual(p.saved(), [[tid, "Half a thought", "m1"]], "the same draft, not a second one");

    const later = page(p.srv);
    await later.run("loadDrafts()");
    later.show(tid);
    await settle();
    assert.equal(later.box().value, "Half a thought");
    assert.match(later.words(), /Replying toLunch on Friday\?/);
    assert.doesNotMatch(later.words(), /Not sent/);
    later.press("Send");
    await settle();
    assert.deepEqual(p.srv.seen.sent, [[tid, "Half a thought", "m1"]]);
    await later.run("loadDrafts()");
    assert.deepEqual([later.box().value, later.saved()], ["", []], "sent: nothing is left to send twice");
  });

  test(name + ": each conversation keeps its own words while he looks at another", async () => {
    const p = page();
    p.show(tid);
    p.type("for Ann");
    p.show(tid + "-other");
    assert.equal(p.box().value, "");
    p.type("for Bob");
    p.show(tid);
    assert.equal(p.box().value, "for Ann");
    p.show("gmail:T1");
    p.show(tid + "-other");
    assert.equal(p.box().value, "for Bob");
  });

  test(name + ": a Send that can't reach Bento puts the words and the quote back, and saves them once it can", async () => {
    const p = page();
    p.show(tid);
    p.srv.seen.down = true;
    p.run(`replyInBox("${tid}", { smid: "m1", snippet: "Lunch on Friday?" })`);
    p.type("Yes, Friday");
    p.press("Send");
    await settle();
    assert.equal(p.box().value, "Yes, Friday");
    assert.match(p.words(), /Replying toLunch on Friday\?/);
    assert.match(p.toasts.at(-1), /back in the box/);
    let asked = 0;
    p.win.listeners.beforeunload({ preventDefault() { asked += 1; } });
    assert.equal(asked, 1, "leaving now would lose them, so the browser asks");
    await p.tick(); // still down: tried again later
    p.srv.seen.down = false;
    await p.tick();
    assert.deepEqual([p.saved(), p.srv.seen.sent], [[[tid, "Yes, Friday", "m1"]], []]);
    p.win.listeners.beforeunload({ preventDefault() { asked += 1; } });
    assert.equal(asked, 1);
  });
}

test("words that reach the box without an input event are not wiped by a redraw either", () => {
  const p = page();
  p.show("messenger:9");
  p.box().value = "dictated";
  p.show("messenger:9", "hello?");
  assert.equal(p.box().value, "dictated");
});

test("typing while a save is on its way is saved too, and emptying the box removes the draft", async () => {
  const p = page();
  p.show("messenger:9");
  p.type("one");
  const first = p.tick();
  p.type("one two");
  await first;
  await p.tick();
  assert.deepEqual(p.saved(), [["messenger:9", "one two", ""]]);
  p.type("");
  await p.tick();
  assert.equal(p.srv.drafts.size, 0);
});

test("hiding the page saves at once", async () => {
  const p = page();
  p.show("linkedin:2-abc");
  p.type("on my way out");
  p.doc.visibilityState = "hidden";
  p.doc.listeners.visibilitychange();
  await settle();
  assert.deepEqual(p.saved(), [["linkedin:2-abc", "on my way out", ""]]);
});

test("a draft sent from another device isn't written over: what he types next is a draft of its own", async () => {
  const p = page();
  p.show("messenger:9");
  p.type("first");
  await p.tick();
  p.srv.drafts.get(1).state = "sent";
  p.type("second");
  await p.tick();
  assert.deepEqual([p.srv.drafts.get(1).body, p.saved()], ["first", [["messenger:9", "second", ""]]]);
});

test("a send refused after its words were saved stays on the conversation with Retry, and the box is free", async () => {
  const p = page();
  p.show("messenger:9");
  p.type("hello");
  const ask = p.srv.ask;
  p.srv.ask = async (method, url, body) => { if (/arm$/.test(url)) throw new Error("HTTP 500"); return ask(method, url, body); };
  p.press("Send");
  await settle();
  assert.match(p.words(), /Not sent.*hello.*Retry/);
  assert.equal(p.box().value, "");
  assert.deepEqual(p.saved(), [["messenger:9", "hello", ""]]);
  await p.run("loadDrafts()");
  assert.equal(p.box().value, "", "not in the box as well, or it could go twice");
});

test("a send refused after he closed the conversation leaves it closed, so it opens next on the account's own tab (a3051)", async () => {
  const p = page();
  p.show("messenger:9");
  p.type("hello");
  const ask = p.srv.ask;
  p.srv.ask = async (method, url, body) => { if (/arm$/.test(url)) throw new Error("HTTP 500"); return ask(method, url, body); };
  p.press("Send");
  p.sandbox.renderedThreadId = ""; // closeThreadPane
  await settle();
  assert.deepEqual(p.toasts, ["Couldn't send that message."]);
  assert.equal(p.sandbox.renderedThreadId, "");
  p.show("messenger:9");
  assert.match(p.words(), /Not sent.*hello.*Retry/);
});

test("a reaction refused after he closed the conversation leaves it closed, and is taken back off (a3051)", async () => {
  const p = page();
  p.show("messenger:9");
  p.sandbox.postJSON = async () => { throw new Error("HTTP 409"); };
  p.run(`sendReaction(currentThread.messages[0], "\u{1F44D}", false)`);
  assert.equal(p.run("currentThread.messages[0].reactions.length"), 1);
  p.sandbox.renderedThreadId = ""; // closeThreadPane
  await settle();
  assert.deepEqual(p.toasts, ["Couldn't add that reaction."]);
  assert.equal(p.run("currentThread.messages[0].reactions"), undefined);
  assert.equal(p.sandbox.renderedThreadId, "");
});

test("Drafts opens a half-typed chat in its own box, and Discard empties it", async () => {
  const p = page();
  p.show("messenger:9");
  p.type("later");
  await p.tick();
  const later = page(p.srv);
  await later.run("openDraftById(1)");
  assert.deepEqual([later.sandbox.opened, later.sandbox.overlays.length], [["messenger:9"], 0]);
  later.show("messenger:9");
  assert.equal(later.box().value, "later");
  later.run("forgetUnsent(1)");
  assert.equal(later.box().value, "");
});

test("Google Messages: an older unsent text stays listed over the box, the latest goes back in it", async () => {
  const srv = server();
  for (const body of ["older", "latest"]) await srv.ask("POST", "/api/drafts", { kind: "compose", thread_id: "messages:c1", body });
  const p = page(srv);
  p.show("messages:c1");
  await settle();
  assert.equal(p.box().value, "latest");
  assert.match(p.words(), /olderNot sent/);
  p.press("Edit");
  assert.equal(p.box().value, "older\nlatest");
});

test("Forward on a chat message opens a new message with its text, for him to address", async () => {
  const p = page();
  p.sandbox.postJSON = async (url, body) => { p.asked = [url, { ...body }]; return p.srv.ask("POST", url, body); };
  await p.run(`openEditor("forward", "messenger:9", "messenger:m1")`);
  assert.deepEqual(p.asked, ["/api/drafts", { kind: "forward", thread_id: "messenger:9", message_id: "messenger:m1" }]);
});

test("the editor opens with the cursor where he types first: the words of a reply, who a new message is for (a2914)", async () => {
  const at = async (kind, tid, to) => {
    const p = page();
    p.sandbox.postJSON = async () => ({ id: 1, kind, source: "gmail", account: "me", thread_id: tid, to, body: "" });
    await p.run(`openEditor("${kind}", "${tid}")`);
    return Object.keys(p.sandbox).find((name) => name.startsWith("editor") && p.sandbox[name] === p.doc.activeElement);
  };
  assert.equal(await at("reply", "gmail:T1", "ann@example.com"), "editorBody");
  assert.equal(await at("reply_all", "gmail:T1", ""), "editorBody");
  assert.equal(await at("forward", "gmail:T1", ""), "editorTo");
  assert.equal(await at("forward", "gmail:T1", "bob@example.com"), "editorBody");
  assert.equal(await at("compose", "", ""), "editorTo");
});

test("a mail Forward shows the message that goes with it, and never puts it in his own words (a2914)", async () => {
  const p = page();
  const shown = p.doc.ids["editor-forwarded"];
  const open = async (draft) => {
    p.sandbox.postJSON = async () => ({ id: 1, source: "gmail", account: "me", thread_id: "gmail:T1", to: "", body: "", ...draft });
    await p.run('openEditor("forward", "gmail:T1")');
  };
  await open({ kind: "forward", forwarded: { from: "Ann <ann@example.com>", date: "Friday", subject: "Plans", to: "me", attachments: "1 PDF", body: "Lunch?" } });
  assert.equal(shown.hidden, false);
  assert.match(shown.textContent, /Gmail adds this message.*From: Ann <ann@example\.com>Date: FridaySubject: PlansTo: meAttached: 1 PDFLunch\?/);
  assert.equal(p.sandbox.editorBody.value, "");
  await open({ kind: "forward", forwarded: { from: "Ann", body: "" } });
  assert.match(shown.textContent, /doesn't have this message's text yet/);
  await open({ kind: "reply" });
  assert.deepEqual([shown.hidden, shown.textContent], [true, ""]);
});

test("a Slack reply's editor names the message it answers, or the conversation it goes to (a2910)", async () => {
  const p = page();
  const shown = p.doc.ids["editor-replying"];
  const open = async (draft) => {
    p.sandbox.postJSON = async (url, body) => { p.asked = { ...body }; return { id: 1, kind: "reply", source: "slack", account: "me", thread_id: "slack:D1", body: "", ...draft }; };
    await p.run('openEditor("reply", "slack:D1", "slack:1735241234.001200")');
    return shown.childNodes.map((n) => n.textContent);
  };
  const ts = "1735241234.001200";
  assert.deepEqual(await open({ slack_channel: ts, reply_to_message_id: ts, replying_to: { conversation: "Ann Lee", from: "Ann Lee", text: "Fish &amp; chips?" } }),
    ["Replying in a thread to Ann Lee", "Fish & chips?"]);
  assert.deepEqual(await open({ slack_channel: ts, reply_to_message_id: ts, replying_to: { conversation: "#general", from: "Ann Lee", text: "" } }), ["Replying in a thread to Ann Lee in #general"]);
  assert.equal(p.asked.message_id, "slack:" + ts);
  assert.deepEqual(await open({ slack_channel: "D1", reply_to_message_id: "", replying_to: { conversation: "Ann Lee", from: "", text: "" } }), ["New message in Ann Lee"]);
  assert.deepEqual(await open({ slack_channel: ts, reply_to_message_id: "", replying_to: { conversation: "#general", from: "", text: "" } }), ["Replying in this thread in #general"]);
  assert.equal(shown.hidden, false);
  await open({ source: "gmail" });
  assert.deepEqual([shown.hidden, shown.childNodes.length], [true, 0]);
});

test("a reply Bento can't place says why, and no editor opens (a2910)", async () => {
  const p = page();
  const toasts = [];
  p.sandbox.showError = (text) => toasts.push(text);
  p.sandbox.postJSON = async () => { throw Object.assign(new Error("HTTP 400"), { reason: "Bento can't tell which Slack thread that message is in" }); };
  await p.run('openEditor("reply", "slack:D1", "slack:odd")');
  assert.deepEqual([toasts, p.sandbox.overlays.length], [["Couldn't open the editor: Bento can't tell which Slack thread that message is in."], 0]);
});

test("a key pressed on the page while a chat reply is under way is for its box, not a shortcut (a2914)", () => {
  const p = page();
  const key = (k, more = {}) => {
    p.doc.activeElement = null;
    p.sandbox.pressed = { key: k, target: { tagName: "BODY" }, ...more };
    return [p.run("keyGoesToMessageBox(pressed)"), p.doc.activeElement === p.box()];
  };
  p.show("linkedin:2-abc");
  assert.deepEqual(key("e"), [false, false], "nothing begun: e is Archive");
  p.run('replyInBox("linkedin:2-abc", { smid: "m1", snippet: "Lunch on Friday?" })');
  for (const k of ["e", "#"]) assert.deepEqual(key(k), [true, true]);
  assert.deepEqual(key("Escape"), [true, false]);
  assert.deepEqual(key(" ", { target: { tagName: "BUTTON" } }), [true, false], "Space still presses the button it is on");
  assert.deepEqual(key("r", { ctrlKey: true }), [false, false]);
  p.press("Cancel reply");
  assert.deepEqual(key("e"), [false, false]);
  p.type("Half a thought");
  assert.deepEqual(key("e"), [true, true]);
  p.press("Send");
  assert.equal(p.doc.activeElement, p.box(), "and he can go on typing after Send");
  p.show("gmail:T1");
  assert.equal(p.run("keyGoesToMessageBox(pressed)"), false);
});

test("the Drafts count follows the drafts: one typed, one emptied, and an answer that comes late (a2914)", async () => {
  const p = page();
  const count = () => p.sandbox.draftsNeeding.length;
  p.show("messenger:9");
  p.type("later");
  await p.tick();
  assert.equal(count(), 1);
  p.type("");
  await p.tick();
  assert.equal(count(), 0);

  const answers = [];
  p.sandbox.getJSON = () => new Promise((resolve) => answers.push(resolve));
  const reads = [p.run("loadDrafts()"), p.run("loadDrafts()")];
  const draft = (id) => ({ id, thread_id: "", source: "gmail", state: "draft", body: "x" });
  answers[1]({ drafts: [draft(1)] });
  answers[0]({ drafts: [draft(1), draft(2)] }); // asked before the second draft was sent, answered after
  await Promise.all(reads);
  assert.equal(count(), 1);
});

// Slack and Gmail are answered in the full editor, which opens over the conversation.
for (const tid of ["slack:D1", "gmail:T1"]) {
  const name = tid.split(":")[0];
  const open = async () => {
    const p = page();
    p.show(tid);
    await p.run(`openEditor("reply", "${tid}")`);
    p.sandbox.editorBody.value = "Dear Ann,";
    p.run("scheduleEditorSave()");
    return p;
  };

  test(name + ": redrawing the conversation under the editor changes nothing in it", async () => {
    const p = await open();
    p.show(tid, "Are you there?");
    await p.run("loadDrafts()");
    assert.deepEqual([p.sandbox.editorBody.value, p.sandbox.overlays.length], ["Dear Ann,", 1]);
    await p.tick();
    assert.deepEqual(p.saved(), [[tid, "Dear Ann,", ""]]);
  });

  test(name + ": the editor doesn't close, or open another draft, over words it couldn't save", async () => {
    const p = await open();
    p.srv.seen.down = true;
    await p.run("closeEditor()");
    assert.deepEqual([p.sandbox.overlays.length, p.sandbox.editorBody.value], [1, "Dear Ann,"]);
    assert.match(p.toasts.at(-1), /Couldn't save what you typed/);
    await p.run(`openEditor("compose", "")`);
    assert.equal(p.sandbox.editorBody.value, "Dear Ann,");
    p.srv.seen.down = false;
    await p.tick(); // tried again by itself
    assert.deepEqual(p.saved(), [[tid, "Dear Ann,", ""]]);
    await p.run("closeEditor()");
    assert.equal(p.sandbox.overlays.length, 0);
  });

  test(name + ": opening another draft saves this one's last words in this one", async () => {
    const p = await open();
    await p.run(`openEditor("compose", "")`);
    await p.tick();
    assert.deepEqual(p.saved()[0], [tid, "Dear Ann,", ""]);
    assert.equal(p.srv.drafts.get(2).body, "");
  });
}

// The per-thread box map stays bounded over a long session: an emptied box is dropped, boxes browsed but never
// typed in are evicted LRU, and words still worth keeping (unsaved text or a draft) are never lost (finding 1, #190).
test("unsentByThread: emptied boxes drop and the map is capped by LRU (finding 1, #190)", () => {
  const p = page();
  const count = () => p.run("Object.keys(unsentByThread).length");

  // A box with words is worth keeping; once emptied it is not, and removeUnsent forgets it.
  p.run("unsentIn('messages:a').text = 'hi';");
  assert.equal(p.run("unsentWorthKeeping('messages:a')"), true, "words are worth keeping");
  p.run("unsentByThread['messages:a'].text = '';");
  assert.equal(p.run("unsentWorthKeeping('messages:a')"), false, "an emptied box is not");
  p.run("removeUnsent('messages:a')");
  assert.equal(p.run("!!unsentByThread['messages:a']"), false, "and is forgotten, from the map and the order");
  assert.equal(p.run("unsentOrder.indexOf('messages:a')"), -1);

  // A box backed by a saved draft is worth keeping even with no text in it.
  p.run("unsentIn('messages:b').draftId = 7;");
  assert.equal(p.run("unsentWorthKeeping('messages:b')"), true, "a draft-backed box stays when empty");

  // Opening many chats without typing must not grow the map past the cap, and must never evict unsent words.
  p.run("unsentIn('messages:keep').text = 'unsent words';");
  p.run("for (var i = 0; i < 120; i += 1) unsentIn('messages:browsed' + i);");
  assert.ok(count() <= p.run("UNSENT_MAX"), "the map is capped by LRU eviction");
  assert.equal(p.run("!!unsentByThread['messages:keep']"), true, "unsent words survive eviction");
  assert.equal(p.run("!!unsentByThread['messages:b']"), true, "a draft-backed box survives eviction");
});

// The eviction pass reads the map size once and walks the order once, so a large map does not cost O(n^2)
// per open (the review's HIGH): it still caps empties and never drops a box worth keeping (finding 1 perf, #190).
test("unsentByThread: the cap holds and eviction is a single pass over a large map (finding 1 perf, #190)", () => {
  const p = page();
  const count = () => p.run("Object.keys(unsentByThread).length");

  // A thousand empty, browsed-but-untyped boxes collapse to the cap, not the whole history.
  p.run("for (var i = 0; i < 1000; i += 1) unsentIn('messages:browsed' + i);");
  assert.equal(count(), p.run("UNSENT_MAX"), "empties never exceed the cap");

  // A large number of draft-backed boxes are all worth keeping, so none are evicted.
  p.run("for (var j = 0; j < 1000; j += 1) unsentIn('messages:kept' + j).draftId = j + 1;");
  assert.equal(count(), 1000, "every draft-backed box survives");

  // Opening more empties on top of them evicts the older empties, in one pass, without touching the kept ones.
  p.run("for (var k = 0; k < 200; k += 1) unsentIn('messages:more' + k);");
  assert.ok(count() <= 1001, "only the kept boxes (plus at most the newest empty) remain");
  assert.equal(p.run("!!unsentByThread['messages:more0']"), false, "older empties are evicted");
  assert.equal(p.run("!!unsentByThread['messages:kept0']"), true, "every kept box stays");
  assert.equal(p.run("!!unsentByThread['messages:kept999']"), true);
});
