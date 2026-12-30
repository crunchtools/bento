"use strict";

// Unit tests for the Slack content script's pure helpers (the browser wiring is guarded off under node,
// so only the pure helpers run; the implementation is the source of truth): the self-DM recipient rule
// (a2813), scraped from the open Slack tab, and bentoSlackThreadGuard, the check that stops a reply
// posting into the wrong conversation.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  selfDmTo,
  threadGuard,
  rowUnread,
  wantsThread,
  textLanded,
  stageError,
} = require("../../extension/chrome/slack-content.js");

test("selfDmTo: a self-DM titled '<name> (you)' addresses the line to me", () => {
  assert.equal(selfDmTo("dm", "Jordan Example (you)", "Jordan Example"), "me");
});

test("selfDmTo: the '(you)' marker alone is enough, even if the self name read differently", () => {
  // The live DOM may render the self name in a form that doesn't exactly match loggedInUserName();
  // Slack's explicit "(you)" suffix settles it regardless.
  assert.equal(selfDmTo("dm", "Jordan Example (you)", ""), "me");
});

test("selfDmTo: a self-DM titled with the bare self name addresses the line to me", () => {
  assert.equal(selfDmTo("dm", "Jordan Example", "Jordan Example"), "me");
});

test("selfDmTo: a DM with someone else is NOT self-addressed (keeps today's behaviour)", () => {
  assert.equal(selfDmTo("dm", "Alex Rivera", "Jordan Example"), "");
});

test("selfDmTo: a channel or group DM is never a self-DM, whatever its title", () => {
  assert.equal(selfDmTo("channel", "Jordan Example", "Jordan Example"), "");
  assert.equal(selfDmTo("mpim", "Jordan Example (you)", "Jordan Example"), "");
});

test("selfDmTo: missing title or self name yields no recipient (no false positive)", () => {
  assert.equal(selfDmTo("dm", "", "Jordan Example"), "");
  assert.equal(selfDmTo("dm", "Jordan Example", ""), "");
});

const ROOT = "1735241234.001200";
const DM = "D0ABC123";
const CHAN = "C0XYZ789";

test("empty slack_channel skips the check (older drafts)", () => {
  // No conversation named: fall back to the workspace match the caller already did.
  assert.equal(threadGuard("", null, null), "");
  assert.equal(threadGuard("", ROOT, DM), "");
});

test("a channel-thread ts proceeds only when that exact thread is open", () => {
  assert.equal(threadGuard(ROOT, ROOT, CHAN), "");
});

test("a ts refuses when no thread pane is open", () => {
  assert.equal(threadGuard(ROOT, null, CHAN), "open the Slack thread before sending");
});

test("a ts refuses when a DIFFERENT thread is open (never posts to the wrong thread)", () => {
  assert.equal(
    threadGuard(ROOT, "1735240000.000100", CHAN),
    "open the Slack thread before sending",
  );
});

test("a conversation id proceeds only when that conversation is open", () => {
  assert.equal(threadGuard(DM, null, DM), "");
  assert.equal(threadGuard(CHAN, null, CHAN), "");
});

test("a conversation id refuses when a DIFFERENT conversation is open", () => {
  assert.equal(
    threadGuard(DM, null, "D0OTHER99"),
    "open the Slack conversation before sending",
  );
});

test("a conversation id refuses when nothing is open", () => {
  assert.equal(threadGuard(DM, null, ""), "open the Slack conversation before sending");
});

test("a ts draft is never satisfied by an open conversation id (and vice versa)", () => {
  // The open page is the DM D0ABC123, but the draft wants a channel thread ts: no thread pane -> refuse.
  assert.equal(threadGuard(ROOT, null, DM), "open the Slack thread before sending");
  // The open page is a thread (root ts), but the draft wants a DM: the conversation id doesn't match.
  assert.equal(threadGuard(DM, ROOT, ""), "open the Slack conversation before sending");
});

// --- bentoSlackRowUnread: is a sidebar row unread? -------------------------------------------------

test("a visible unread/mention marker makes the row unread", () => {
  assert.equal(rowUnread("p-channel_sidebar__channel", "general", true), true);
});

test("an --unread or --mention class modifier makes the row unread", () => {
  assert.equal(rowUnread("p-channel_sidebar__channel--unread", "general", false), true);
  assert.equal(rowUnread("p-channel_sidebar__channel--mention", "general", false), true);
});

test("an aria-label naming unread / a mention / new items makes the row unread", () => {
  assert.equal(rowUnread("", "Jane Doe, unread", false), true);
  assert.equal(rowUnread("", "general, 2 new items", false), true);
  assert.equal(rowUnread("", "team, 1 mention", false), true);
});

test("a plain read row is not unread", () => {
  assert.equal(rowUnread("p-channel_sidebar__channel", "general", false), false);
  assert.equal(rowUnread("", "", false), false);
});

// --- the send helpers ------------------------------------------------------------------------------

test("wantsThread: a root ts names a thread, a conversation id or nothing does not", () => {
  assert.equal(wantsThread(ROOT), true);
  assert.equal(wantsThread(DM), false);
  assert.equal(wantsThread(""), false);
});

test("textLanded: Slack redrawing the text (paragraphs, bullets, emoji images) still counts", () => {
  assert.equal(textLanded("hello there\nsecond line", "hello there\n\nsecond line\n", true), true);
  assert.equal(textLanded("- one\n- two", "one\ntwo", true), true);
  assert.equal(textLanded("nice :tada: work", "nice  work", true), true);
  assert.equal(textLanded("\u{1F44D}", "", true), true); // a lone emoji is drawn as an image, no text
});

test("textLanded: half the text, extra text or an empty composer does not", () => {
  assert.equal(textLanded("hello there", "hello", true), false);
  assert.equal(textLanded("hello there", "my own words hello there", true), false);
  assert.equal(textLanded("hello there", "", false), false);
  assert.equal(textLanded("\u{1F44D}", "", false), false);
});

test("stageError: only a send whose button was pressed says to check Slack first", () => {
  assert.match(stageError("open"), /nothing was sent/);
  assert.match(stageError("typed"), /nothing was sent/);
  assert.match(stageError("pressed"), /check Slack before retrying/);
});

// --- the content script on a fake Slack page ---------------------------------------------------------

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const SOURCE = fs.readFileSync(path.join(__dirname, "../../extension/chrome/slack-content.js"), "utf8");

// Just enough DOM for the selectors the script uses: tag, .class, [attr], [attr="v"], [attr*="v"], commas
// and descendants.
class Node {
  constructor(attrs, children) {
    this.attrs = attrs || {};
    this.tagName = (this.attrs.tag || "div").toUpperCase();
    this.className = this.attrs.class || "";
    this.children = [];
    this.parentElement = null;
    this.ownText = this.attrs.text || "";
    (children || []).forEach((c) => this.append(c));
  }
  append(child) { child.parentElement = this; this.children.push(child); return child; }
  remove() {
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }
  getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; }
  get textContent() { return this.ownText + this.children.map((c) => c.textContent).join(""); }
  get innerText() { return this.textContent; }
  get childNodes() { return this.children; }
  get isConnected() { let n = this; while (n.parentElement) n = n.parentElement; return !!n.isRoot; }
  contains(other) { for (let n = other; n; n = n.parentElement) if (n === this) return true; return false; }
  matchesOne(compound) {
    return (compound.match(/\[[^\]]+\]|\.[\w-]+|^[\w-]+/g) || []).every((part) => {
      if (part[0] === ".") return this.className.split(/\s+/).includes(part.slice(1));
      if (part[0] !== "[") return this.tagName === part.toUpperCase();
      const [, name, op, value] = part.match(/^\[([\w-]+)(\*?=)?["']?([^"'\]]*)["']?\]$/);
      const got = this.getAttribute(name);
      if (got === null) return false;
      return !op || (op === "=" ? got === value : got.includes(value));
    });
  }
  matches(selector) {
    return selector.split(",").some((one) => {
      const chain = one.trim().split(/\s+/);
      if (!this.matchesOne(chain.pop())) return false;
      let up = this.parentElement;
      while (chain.length && up) { if (up.matchesOne(chain[chain.length - 1])) chain.pop(); up = up.parentElement; }
      return !chain.length;
    });
  }
  querySelectorAll(selector) {
    return this.children.flatMap((c) => (c.matches(selector) ? [c] : []).concat(c.querySelectorAll(selector)));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

// One composer as Slack draws it: the editor, and its own send button beside it.
function composer(name, sent) {
  const editor = new Node({ contenteditable: "true" });
  const button = new Node({ tag: "button", "data-qa": "texty_send_button", "aria-disabled": "true" });
  button.click = () => { sent.push({ composer: name, text: editor.ownText }); editor.ownText = ""; };
  return { editor, button, el: new Node({}, [new Node({ "data-qa": "message_input" }, [editor]), button]) };
}

// A Slack tab showing CHAN, optionally with a thread open. ``mutate(fn)`` changes the page and tells the
// script's observers, as Slack redrawing would.
function slackPage(opts) {
  const o = Object.assign({ conv: CHAN, threadRoot: null, account: "E0GRID01", enableButtons: true }, opts);
  const sent = [];
  const main = composer("conversation", sent);
  const pane = composer("thread", sent);
  const root = new Node({}, [main.el]);
  root.isRoot = true;
  const openThread = (ts) => root.append(new Node({ "data-qa": "threads_flexpane" }, [
    new Node({ "data-qa": "message_container", "data-ts": ts }), pane.el]));
  if (o.threadRoot) openThread(o.threadRoot);
  if (o.sidebar) root.append(o.sidebar);
  const observers = new Set();
  const listeners = [];
  const relayed = [];
  let focused = null;
  let started = null;
  [main, pane].forEach((c) => { c.editor.focus = () => { focused = c; }; });
  const document = {
    title: "general", documentElement: root,
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    execCommand: (cmd, _ui, value) => {
      if (cmd === "insertText") focused.editor.ownText = o.garble ? value.slice(0, 3) : value;
      if (cmd === "delete") focused.editor.ownText = "";
      if (o.enableButtons) focused.button.attrs["aria-disabled"] = focused.editor.ownText ? "false" : "true";
    },
  };
  const location = { pathname: "/client/E0GRID01/" + o.conv, host: "app.slack.com" };
  const window = {
    localStorage: { getItem: () => JSON.stringify({ lastActiveTeamId: "T0TEAM01", teams: { T0TEAM01: { name: "Example" } } }) },
    Bento: {
      MAX_ROWS: 200,
      q: (r, sel) => (r ? r.querySelector(sel) : null),
      attr: (el, name) => (el && el.getAttribute(name)) || "",
      text: (el) => (el ? el.textContent.trim() : ""),
      start: (_source, scrape) => { started = scrape; },
    },
    BentoSlackApi: o.api,
  };
  const chrome = { runtime: {
    onMessage: { addListener: (fn) => listeners.push(fn) },
    sendMessage: (m) => { relayed.push(m); }, lastError: undefined,
  } };
  class MutationObserver {
    constructor(fn) { this.fn = fn; }
    observe() { observers.add(this); }
    disconnect() { observers.delete(this); }
  }
  vm.runInContext(SOURCE, vm.createContext({ window, document, location, chrome, console, MutationObserver }));
  const page = {
    main, pane, sent, observers, location, openThread, relayed,
    mutate: (fn) => { fn(); [...observers].forEach((ob) => ob.fn()); },
    tell: (message) => { let reply; listeners.forEach((fn) => fn(message, {}, (r) => { reply = r; })); return reply; },
    send: (draft, deadline) => {
      const got = { reply: null };
      listeners.forEach((fn) => fn({ type: "BENTO_SEND_SLACK", deadline,
        draft: Object.assign({ id: 1, account: o.account, body: "hello there" }, draft) }, {}, (r) => { got.reply = r; }));
      return got;
    },
    scrape: () => started(),
  };
  return page;
}

test("send: a thread reply goes in the THREAD's composer, never the channel's beside it", () => {
  const page = slackPage({ threadRoot: ROOT });
  const got = page.send({ slack_channel: ROOT });
  page.mutate(() => {});
  assert.deepEqual(page.sent, [{ composer: "thread", text: "hello there" }]);
  assert.equal(got.reply.ok, true);
  assert.equal(got.reply.diag.composerCleared, 1);
});

test("send: a DM goes in the conversation's composer even with a thread open beside it", () => {
  const page = slackPage({ conv: DM, threadRoot: ROOT });
  page.send({ slack_channel: DM });
  page.mutate(() => {});
  assert.deepEqual(page.sent, [{ composer: "conversation", text: "hello there" }]);
});

test("send: waits for the thread to open, then sends once", () => {
  const page = slackPage();
  const got = page.send({ slack_channel: ROOT });
  page.mutate(() => {});
  assert.deepEqual(page.sent, []); // the channel's composer is there, and is left alone
  page.mutate(() => page.openThread(ROOT));
  page.mutate(() => {});
  assert.equal(page.sent.length, 1);
  assert.equal(got.reply.ok, true);
  assert.equal(page.observers.size, 0);
});

test("send: a cancelled send stops watching and can never go out later", () => {
  const page = slackPage();
  const got = page.send({ slack_channel: ROOT });
  assert.equal(page.observers.size, 1);
  page.tell({ type: "BENTO_CANCEL_SLACK", id: 1 });
  assert.match(got.reply.error, /nothing was sent/);
  assert.equal(page.observers.size, 0);
  page.mutate(() => page.openThread(ROOT));
  assert.deepEqual(page.sent, []);
});

test("send: a cancel for another draft leaves this one running", () => {
  const page = slackPage();
  const got = page.send({ slack_channel: ROOT });
  page.tell({ type: "BENTO_CANCEL_SLACK", id: 99 });
  assert.equal(got.reply, null);
  assert.equal(page.observers.size, 1);
});

test("send: past the worker's deadline nothing is typed or sent, even with no cancel", () => {
  const page = slackPage({ threadRoot: ROOT });
  const got = page.send({ slack_channel: ROOT }, Date.now() - 1);
  assert.equal(got.reply.ok, false);
  assert.deepEqual(page.sent, []);
  assert.equal(page.pane.editor.ownText, "");
});

test("send: text Scott left in that conversation is never overwritten or sent", () => {
  const page = slackPage({ conv: DM });
  page.main.editor.ownText = "half a thought";
  const got = page.send({ slack_channel: DM });
  assert.match(got.reply.error, /unsent text/);
  assert.equal(page.main.editor.ownText, "half a thought");
  assert.deepEqual(page.sent, []);
});

test("send: text that only partly landed is not sent", () => {
  const page = slackPage({ conv: DM, garble: true });
  const got = page.send({ slack_channel: DM });
  page.mutate(() => {});
  page.tell({ type: "BENTO_CANCEL_SLACK", id: 1 });
  assert.match(got.reply.error, /nothing was sent/);
  assert.deepEqual(page.sent, []);
});

test("send: a cancel before the button is pressed takes Bento's text back out of Slack", () => {
  const page = slackPage({ conv: DM, enableButtons: false });
  const got = page.send({ slack_channel: DM });
  assert.equal(page.main.editor.ownText, "hello there");
  page.tell({ type: "BENTO_CANCEL_SLACK", id: 1 });
  assert.match(got.reply.error, /nothing was sent/);
  assert.equal(page.main.editor.ownText, "");
});

test("send: pressed but never cleared is reported as unconfirmed, not sent", () => {
  const page = slackPage({ conv: DM });
  page.main.button.click = () => { page.sent.push("pressed"); }; // Slack keeps the text
  const got = page.send({ slack_channel: DM });
  page.mutate(() => {});
  assert.equal(got.reply, null);
  page.tell({ type: "BENTO_CANCEL_SLACK", id: 1 });
  assert.match(got.reply.error, /check Slack before retrying/);
  assert.equal(page.sent.length, 1);
});

test("send: a vanished composer, or another conversation's empty one, is not proof of sending", () => {
  const page = slackPage({ conv: DM });
  page.main.button.click = () => {};
  const got = page.send({ slack_channel: DM });
  page.mutate(() => page.main.el.remove());
  assert.equal(got.reply, null);
  page.mutate(() => { page.location.pathname = "/client/E0GRID01/D0OTHER99"; });
  assert.equal(got.reply, null);
});

test("send: another workspace fails at once, without waiting for the page to change", () => {
  const page = slackPage({ conv: DM, account: "T0OTHER1" });
  const got = page.send({ slack_channel: DM });
  assert.equal(got.reply.error, "a different Slack workspace is open");
  assert.equal(page.observers.size, 0);
});

test("send: a second draft is refused while one is in progress", () => {
  const page = slackPage();
  page.send({ slack_channel: ROOT });
  const second = page.send({ id: 2, slack_channel: ROOT });
  assert.match(second.reply.error, /still in progress/);
});

// --- the sidebar scrape ------------------------------------------------------------------------------

function sidebarRow(cid, cls) {
  return new Node({ "data-qa": "virtual-list-item" }, [
    new Node({ class: "p-channel_sidebar__channel " + (cls || ""), "data-qa-channel-sidebar-channel-id": cid })]);
}
const unreadPost = (page) => plain(page.relayed.find((m) => m.type === "BENTO_SLACK_UNREAD"));
const plain = (v) => JSON.parse(JSON.stringify(v));

test("sidebar: each conversation once with its unread state, from the channel list itself", () => {
  const sidebar = new Node({}, [
    new Node({ "data-qa": "slack_kit_list" }, [new Node({ "data-qa": "virtual-list-item" })]), // another view's list
    new Node({ class: "p-channel_sidebar__list" }, [
      sidebarRow("D0AAA", "p-channel_sidebar__channel--unread"), sidebarRow("D0BBB"), sidebarRow("D0BBB"),
      new Node({ "data-qa": "virtual-list-item" })])]); // a section heading: no conversation
  const page = slackPage({ sidebar });
  page.scrape();
  assert.deepEqual(unreadPost(page), { type: "BENTO_SLACK_UNREAD", complete: true,
    rows: [{ cid: "D0AAA", unread: true }, { cid: "D0BBB", unread: false }] });
});

test("sidebar: no channel list on the page is an incomplete read, so no dot is cleared", () => {
  const page = slackPage();
  page.scrape();
  assert.deepEqual(unreadPost(page), { type: "BENTO_SLACK_UNREAD", rows: [], complete: false });
});

test("scrape: a Grid group DM the backfill has typed stays ONE conversation, not a thread per message", () => {
  const api = { knownType: (cid) => (cid === CHAN ? "mpim" : "") };
  const message = () => new Node({ "data-qa": "message_container", "data-ts": ROOT }, [
    new Node({ "data-qa": "message_sender_name", text: "Alex Rivera" }), new Node({ "data-qa": "message_text", text: "hi" })]);
  const known = slackPage({ api, sidebar: message() }).scrape().messages[0];
  assert.equal(known.source_thread_id, CHAN);
  assert.equal(known.chip, "Group DM");
  const unknown = slackPage({ sidebar: message() }).scrape().messages[0];
  assert.equal(unknown.source_thread_id, ROOT); // an ordinary channel message still stands alone
});
