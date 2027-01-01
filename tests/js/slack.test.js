"use strict";

// Unit tests for the Slack content script's pure helpers (the browser wiring is guarded off under node,
// so only the pure helpers run; the implementation is the source of truth): the self-DM recipient rule
// (a2813), scraped from the open Slack tab, and bentoSlackThreadGuard, the check that stops a reply
// posting into the wrong conversation.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  selfDmTo,
  urlKey,
  threadGuard,
  rowUnread,
  wantsThread,
  textLanded,
  stageError,
  permalink,
  linkPlace,
  mediaId,
} = require("../../extension/chrome/slack-content.js");

test("selfDmTo: a self-DM titled '<name> (you)' addresses the line to me", () => {
  assert.equal(selfDmTo("dm", "Jordan Example (you)", "Jordan Example"), "me");
});

test("urlKey: reduces a Slack tab to its workspace URL, dropping the channel and thread", () => {
  assert.equal(urlKey("https://app.slack.com/client/T0ABC123/C0DEF456/thread/C0DEF456-1700000000.000100"),
    "https://app.slack.com/client/T0ABC123/");
  assert.equal(urlKey("https://app.slack.com/client/T0ABC123"), "https://app.slack.com/client/T0ABC123/");
  // No workspace in the path yet (the loading shell): "" so the bare host is never learned as the account
  // URL, which would stick (learn-once) and block the real workspace URL.
  assert.equal(urlKey("https://app.slack.com/"), "");
  assert.equal(urlKey(""), "");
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

class FakeMouseEvent { constructor(type) { this.type = type; } }
// An input whose own ``value`` setter is the one React listens behind.
class FakeInput extends Node {
  get value() { return this.typed || ""; }
  set value(v) { this.typed = v; }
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
  const windowListeners = {};
  let focused = null;
  let started = null;
  let enriched = null;
  // common.js's photoSrc gate, for the harness Bento (which doesn't load common.js): a blob:/data: image, or
  // one on a passed cdn, is capturable; anything else is "" (skipped).
  const photoSrcMock = (img, cdn) => { const s = (img && (img.currentSrc || img.src || (img.getAttribute && img.getAttribute("src")))) || ""; return /^(blob|data):/.test(s) || (cdn && cdn.test(s)) ? s : ""; };
  // As in a browser: a box no longer on the page can't take the focus, and typing goes to whatever has it.
  const focusable = (c) => { c.editor.focus = () => { if (c.editor.isConnected) focused = c; }; return c; };
  [main, pane].forEach(focusable);
  const document = {
    title: "general", documentElement: root, hasFocus: () => !!o.focused,
    get activeElement() { return focused ? focused.editor : root; },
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
    innerWidth: o.unshown ? 0 : 1280, innerHeight: o.unshown ? 0 : 800,
    localStorage: { getItem: () => JSON.stringify({ lastActiveTeamId: "T0TEAM01", teams: { T0TEAM01: { name: "Example", domain: "example" } } }) },
    Bento: {
      MAX_ROWS: 200,
      q: (r, sel) => (r ? r.querySelector(sel) : null),
      attr: (el, name) => (el && el.getAttribute(name)) || "",
      text: (el) => (el ? el.textContent.trim() : ""),
      start: (_source, scrape, enrich) => { started = scrape; enriched = enrich; },
      syncNow: () => { page.synced += 1; },
      // The worker's clock. A wait is over at once, within the same step, unless ``waits`` is given to hold it in.
      bgTick: (ms) => ({ then: (fn) => { if (o.waits) o.waits.push({ ms, fn }); else fn(); } }),
      // Photo-capture stand-ins (S14): the real fetch/capture is covered by common.test.js and the Messenger
      // page test; here enrichPhotos records the opts the content script passed and fills row.photos from the
      // refs, so a test can assert WHICH images the scrape chose to capture.
      photoSrc: photoSrcMock,
      enrichPhotos: (rows, opts) => {
        page.enrichOpts = opts;
        rows.forEach((r) => {
          const imgs = opts.refs[r.source_message_id];
          if (imgs && imgs.length) r.photos = imgs.map((img, i) => ({ id: opts.mediaId(r.source_message_id, i), src: photoSrcMock(img, opts.cdn) }));
        });
        return Promise.resolve();
      },
    },
    BentoSlackApi: o.api,
    addEventListener: (type, fn) => { windowListeners[type] = fn; },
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
  vm.runInContext(SOURCE, vm.createContext({ window, document, location, chrome, console, Date: o.Date || Date, MutationObserver, MouseEvent: FakeMouseEvent,
    Event: FakeMouseEvent, HTMLInputElement: FakeInput }));
  const page = {
    synced: 0, main, pane, sent, observers, location, openThread, relayed, root, document, use: (e) => windowListeners.keydown(e),
    mutate: (fn) => { fn(); [...observers].forEach((ob) => ob.fn()); },
    tell: (message) => { let reply; listeners.forEach((fn) => fn(message, {}, (r) => { reply = r; })); return reply; },
    listen: (message, respond) => listeners.forEach((fn) => fn(message, {}, respond)),
    send: (draft, deadline) => {
      const got = { reply: null };
      listeners.forEach((fn) => fn({ type: "BENTO_SEND_SLACK", deadline,
        draft: Object.assign({ id: 1, account: o.account, body: "hello there" }, draft) }, {}, (r) => { got.reply = r; }));
      return got;
    },
    scrape: () => started(),
    enrich: (rows) => enriched(rows),
    // Scott goes to another conversation: Slack takes this one's message box off the page and draws the other's,
    // with ``words`` in it, his or the draft Slack kept. ``show`` puts a box already drawn once back on the page.
    moveTo: (conv, words, show) => {
      const box = show || focusable(composer(conv, sent));
      page.mutate(() => {
        root.querySelector('[data-qa="message_input"]').parentElement.remove();
        root.append(box.el);
        location.pathname = "/client/E0GRID01/" + conv;
        box.editor.focus();
        box.editor.ownText = words;
      });
      return box;
    },
    cancel: () => page.tell({ type: "BENTO_CANCEL_SLACK", job: "send", id: 1 }),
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
  page.tell({ type: "BENTO_CANCEL_SLACK", job: "send", id: 1 });
  assert.match(got.reply.error, /nothing was sent/);
  assert.equal(page.observers.size, 0);
  page.mutate(() => page.openThread(ROOT));
  assert.deepEqual(page.sent, []);
});

test("send: a cancel for another draft leaves this one running", () => {
  const page = slackPage();
  const got = page.send({ slack_channel: ROOT });
  page.tell({ type: "BENTO_CANCEL_SLACK", job: "send", id: 99 });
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

test("send: an unsent draft that looks like Bento's message is still Scott's, and is never taken over (a2904)", () => {
  for (const [his, body] of [["/close", "close"], ["hello there", "hello there"], ["Hello, there!", "hello there"]]) {
    const page = slackPage({ conv: DM });
    page.main.editor.ownText = his;
    const got = page.send({ slack_channel: DM, body });
    page.mutate(() => {});
    assert.match(got.reply.error, /unsent text/);
    assert.deepEqual([page.main.editor.ownText, page.sent], [his, []]);
  }
});

test("send: a draft Slack puts in the box a moment after drawing it stops the send (a2904)", () => {
  const waits = [];
  const page = slackPage({ conv: DM, waits });
  const got = page.send({ slack_channel: DM });
  assert.deepEqual([got.reply, page.main.editor.ownText], [null, ""]); // empty so far, so it is given time
  page.mutate(() => { page.main.editor.ownText = "/close"; });
  waits.forEach((w) => w.fn());
  assert.match(got.reply.error, /unsent text/);
  assert.deepEqual([page.main.editor.ownText, page.sent, page.observers.size], ["/close", [], 0]);
});

test("send: a message box Slack draws anew gets its own time to fill in (a2904)", () => {
  const waits = [];
  const page = slackPage({ conv: DM, waits });
  page.send({ slack_channel: DM });
  const box = page.moveTo(DM, "");
  waits.shift().fn(); // the first box's time is up, but it is gone
  assert.equal(box.editor.ownText, "");
  waits.shift().fn();
  page.mutate(() => {});
  assert.deepEqual(page.sent.map((s) => s.text), ["hello there"]);
});

// Slack's own word on its drafts, given when the test says so.
const listing = () => {
  const api = { asked: [], reading: () => false, hasDraft: (...where) => {
    api.asked.push(where);
    return new Promise((resolve, reject) => { api.say = resolve; api.fail = reject; });
  } };
  return api;
};
const turn = () => new Promise((resolve) => setImmediate(resolve));

test("send: a draft only Slack knows of, typed in another tab, stops the send (a2904)", async () => {
  const api = listing();
  const page = slackPage({ conv: DM, api, waits: [] });
  const got = page.send({ slack_channel: DM });
  api.say(true);
  await turn();
  assert.match(got.reply.error, /unsent text/);
  assert.deepEqual([page.main.editor.ownText, page.sent], ["", []]);
});

test("send: goes ahead once Slack says there is no draft, or can't say and the box stayed empty (a2904)", async () => {
  for (const [settle, listed] of [[(api) => api.say(false), 1], [(api) => api.say(null), 0], [(api) => api.fail(new Error("no")), 0]]) {
    const api = listing();
    const waits = [];
    const page = slackPage({ conv: DM, api, waits });
    const got = page.send({ slack_channel: DM });
    settle(api);
    await turn();
    assert.deepEqual(page.sent, []); // the box hasn't had its time yet
    waits.find((w) => w.ms === 2000).fn();
    page.mutate(() => {});
    assert.equal(page.sent.length, 1);
    assert.deepEqual([got.reply.ok, got.reply.diag.draftsListed], [true, listed]);
    assert.deepEqual(api.asked, [[DM, ""]]);
  }
});

test("send: a Slack that never lists its drafts holds a send up only so long (a2904)", () => {
  const waits = [];
  const api = listing();
  const page = slackPage({ threadRoot: ROOT, api, waits });
  page.send({ slack_channel: ROOT });
  waits.find((w) => w.ms === 2000).fn();
  assert.deepEqual(page.sent, []);
  waits.find((w) => w.ms === 5000).fn();
  page.mutate(() => {});
  assert.deepEqual(page.sent, [{ composer: "thread", text: "hello there" }]);
  assert.deepEqual(api.asked, [[CHAN, ROOT]]);
});

test("send: called off while it is still looking for a draft, it types nothing later (a2904)", async () => {
  const waits = [];
  const api = listing();
  const page = slackPage({ conv: DM, api, waits });
  const got = page.send({ slack_channel: DM });
  page.cancel();
  api.say(false);
  await turn();
  waits.forEach((w) => w.fn());
  assert.match(got.reply.error, /nothing was sent/);
  assert.deepEqual([page.main.editor.ownText, page.sent], ["", []]);
});

test("send: Bento's own words, left in the box or on Slack's list, don't stop it trying again (a2904)", async () => {
  const api = listing();
  const page = slackPage({ conv: DM, enableButtons: false, api });
  page.send({ slack_channel: DM });
  page.moveTo("D0OTHER99", "");
  page.cancel(); // its words stay behind in the DM
  page.send({ slack_channel: DM });
  const back = page.moveTo(DM, "hello there");
  api.say(true); // the draft Slack names is those words
  await turn();
  assert.equal(back.editor.ownText, "hello there");
  back.button.attrs["aria-disabled"] = "false";
  page.mutate(() => {});
  assert.equal(page.sent.length, 1);
});

test("send: a draft that replaced Bento's words is left alone, even one made of the same letters (a2904)", () => {
  for (const his of ["/close", "..."]) {
    const page = slackPage({ conv: DM, enableButtons: false });
    const got = page.send({ slack_channel: DM, body: "please close the ticket" });
    page.mutate(() => { page.main.editor.ownText = his; });
    page.cancel();
    assert.equal(page.main.editor.ownText, his);
    assert.equal(got.reply.maybe_sent, true);
  }
});

test("look: says whether this tab shows unsent words where a send is going, and only there (a2904)", () => {
  const unsent = (page, want) => page.tell({ type: "BENTO_SLACK_LOOK", cid: DM, want }).unsent;
  const page = slackPage({ conv: DM, threadRoot: ROOT });
  assert.equal(unsent(page, DM), false);
  page.main.editor.ownText = "/close";
  assert.deepEqual([DM, ROOT, "D0OTHER99", ""].map((want) => unsent(page, want)), [true, false, false, false]);
  page.pane.editor.ownText = "half a reply";
  assert.equal(unsent(page, ROOT), true);
});

test("send: text that only partly landed is not sent", () => {
  const page = slackPage({ conv: DM, garble: true });
  const got = page.send({ slack_channel: DM });
  page.mutate(() => {});
  page.tell({ type: "BENTO_CANCEL_SLACK", job: "send", id: 1 });
  assert.match(got.reply.error, /nothing was sent/);
  assert.deepEqual([page.sent, page.main.editor.ownText], [[], ""]); // nor is the part left behind
});

test("send: a cancel before the button is pressed takes Bento's text back out of Slack", () => {
  const page = slackPage({ conv: DM, enableButtons: false });
  const got = page.send({ slack_channel: DM });
  assert.equal(page.main.editor.ownText, "hello there");
  page.tell({ type: "BENTO_CANCEL_SLACK", job: "send", id: 1 });
  assert.match(got.reply.error, /nothing was sent/);
  assert.equal(got.reply.maybe_sent, undefined);
  assert.equal(page.main.editor.ownText, "");
});

// Slack is slow to take the text (Send stays grey), so there is time for Scott to do something in between.
const slowSend = () => {
  const page = slackPage({ conv: DM, enableButtons: false });
  const got = page.send({ slack_channel: DM });
  assert.equal(page.main.editor.ownText, "hello there");
  return { page, got };
};

test("send: called off once Scott is typing in another conversation, it leaves HIS words alone (a2829)", () => {
  const { page, got } = slowSend();
  const other = page.moveTo("D0OTHER99", "my own half-typed reply");
  assert.equal(got.reply, null);
  page.cancel();
  assert.equal(other.editor.ownText, "my own half-typed reply");
  assert.match(got.reply.error, /nothing was sent, but its words may still be in that conversation's message box/);
  assert.deepEqual([got.reply.ok, got.reply.maybe_sent, page.sent], [false, undefined, []]);
});

test("send: words it had to leave behind are taken out when that conversation is next open (a2829)", () => {
  const { page } = slowSend();
  page.moveTo("D0OTHER99", "my own half-typed reply");
  page.cancel();
  const back = page.moveTo(DM, "hello there"); // Slack kept them as that conversation's draft
  assert.equal(back.editor.ownText, "");
  page.mutate(() => { back.editor.ownText = "hello there"; }); // the same words again are his own
  assert.equal(back.editor.ownText, "hello there");
  assert.equal(page.observers.size, 0);
});

test("send: words left behind that can't be taken out yet are tried again, but not at every change (a2829)", () => {
  const clock = { now: Date.now() };
  const page = slackPage({ conv: DM, enableButtons: false, Date: { now: () => clock.now } });
  page.send({ slack_channel: DM });
  page.moveTo("D0OTHER99", "");
  page.cancel();
  let dialog = true; // keeps the focus to itself
  let tries = 0;
  const back = page.moveTo("D0OTHER99", "");
  Object.defineProperty(page.document, "activeElement", { get: () => (dialog ? page.root : back.editor) });
  const { focus } = back.editor;
  back.editor.focus = () => { tries += 1; focus(); };
  page.mutate(() => {
    page.location.pathname = "/client/E0GRID01/" + DM;
    back.editor.ownText = "hello there";
  });
  page.mutate(() => {});
  assert.deepEqual([tries, back.editor.ownText], [1, "hello there"]);
  dialog = false;
  clock.now += 1000;
  page.mutate(() => {});
  assert.deepEqual([tries, back.editor.ownText, page.observers.size], [2, "", 0]);
});

test("send: words left behind are not looked for once Scott types there, or Bento sends there again (a2829)", () => {
  const typed = slowSend().page;
  typed.moveTo("D0OTHER99", "");
  typed.cancel();
  const back = typed.moveTo(DM, ""); // Slack kept nothing
  typed.use({ isTrusted: true });
  typed.mutate(() => { back.editor.ownText = "hello there"; });
  assert.equal(back.editor.ownText, "hello there");
  const again = slowSend().page;
  again.moveTo("D0OTHER99", "");
  again.cancel();
  again.send({ slack_channel: DM }); // waits for the conversation
  const box = again.moveTo(DM, "");
  assert.equal(box.editor.ownText, "hello there");
  again.mutate(() => {});
  assert.equal(box.editor.ownText, "hello there");
});

test("send: a message box that won't take the focus is never typed in or cleared (a2829)", () => {
  const page = slackPage({ conv: DM });
  const search = page.moveTo(DM, "what Scott is typing");
  page.root.append(page.main.el);
  search.el.children[0].attrs["data-qa"] = "search"; // somewhere else on the page, and it keeps the focus
  page.main.editor.focus = () => {};
  const got = page.send({ slack_channel: DM });
  page.mutate(() => {});
  page.cancel();
  assert.deepEqual([search.editor.ownText, page.main.editor.ownText, page.sent], ["what Scott is typing", "", []]);
  assert.match(got.reply.error, /nothing was sent/);
});

test("send: taking its words out gives the focus back to where Scott was typing (a2829)", () => {
  const { page } = slowSend();
  const search = page.root.append(new Node({ tag: "input", "data-qa": "search" }));
  let typing = true;
  const box = page.main.editor;
  search.focus = () => { typing = true; };
  const { focus } = box;
  box.focus = () => { typing = false; focus(); };
  Object.defineProperty(page.document, "activeElement", { get: () => (typing ? search : box) });
  page.cancel();
  assert.deepEqual([box.ownText, typing], ["", true]);
});

test("send: a box Scott typed in after Bento is left as it is, and may have gone out (a2829)", () => {
  // He added to it, cut it short, pressed Enter himself, or dictated without touching a key.
  for (const [now, key] of [["hello there and mine", true], ["hello", true], ["", true], ["my own words", false]]) {
    const { page, got } = slowSend();
    if (key) page.use({ isTrusted: true });
    page.mutate(() => { page.main.editor.ownText = now; });
    page.cancel();
    assert.equal(page.main.editor.ownText, now);
    assert.deepEqual([got.reply.ok, got.reply.maybe_sent], [false, true]);
    assert.match(got.reply.error, /check Slack before retrying$/);
  }
});

test("send: waits, typing nothing, while Scott is using the tab (a2829)", () => {
  const page = slackPage({ conv: DM, focused: true });
  page.use({ isTrusted: true });
  const got = page.send({ slack_channel: DM });
  assert.deepEqual([got.reply.ok, got.reply.retry, got.reply.error], [false, true, "Slack is in use"]);
  assert.deepEqual([page.main.editor.ownText, page.sent, page.observers.size], ["", [], 0]);
});

test("send: pressed but never cleared is reported as unconfirmed, not sent", () => {
  const page = slackPage({ conv: DM });
  page.main.button.click = () => { page.sent.push("pressed"); }; // Slack keeps the text
  const got = page.send({ slack_channel: DM });
  page.mutate(() => {});
  assert.equal(got.reply, null);
  page.tell({ type: "BENTO_CANCEL_SLACK", job: "send", id: 1 });
  assert.match(got.reply.error, /check Slack before retrying/);
  assert.equal(got.reply.maybe_sent, true);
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

test("rowUnread: a class on the row or inside it, a mention badge, or the aria-label", () => {
  const row = (attrs, children) => rowUnread(new Node(attrs, children));
  assert.equal(row({ class: "p-channel_sidebar__channel--unread" }), true);
  assert.equal(row({}, [new Node({ class: "p-channel_sidebar__channel p-channel_sidebar__channel--unread" })]), true);
  assert.equal(row({}, [new Node({ "data-qa": "mention_badge" })]), true);
  assert.equal(row({ "aria-label": "general, 2 new items" }), true);
  assert.equal(row({ class: "p-channel_sidebar__channel", "aria-label": "general" }), false);
});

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

// One message as Slack draws it; ``href`` is the link on its time.
const drawn = (ts, href) => new Node({ "data-qa": "message_container", "data-ts": ts }, [
  new Node({ "data-qa": "message_sender_name", text: "Alex Rivera" }), new Node({ "data-qa": "message_text", text: "hi" }),
].concat(href ? [new Node({ tag: "a", class: "c-timestamp", href })] : []));
const REPLY = "1735249999.000300";
const linkTo = (cid, ts, query) => "https://example.slack.com/archives/" + cid + "/p" + ts.replace(".", "") + (query || "");
const GROUP_KIND = { type: "mpim", chip: "Group DM" };
const CHANNEL_KIND = { type: "channel", chip: "#general" };
// Slack's web API as the page sees it: ``kinds`` is what is settled, ``answers`` what asking would settle.
function fakeApi(kinds, answers) {
  const asked = [];
  return { asked, known: (cid) => kinds[cid] || null,
    settleType: async (cid) => {
      asked.push(cid);
      await null; // Slack never answers within the same scrape
      if (answers && answers[cid]) kinds[cid] = answers[cid];
      return kinds[cid] ? kinds[cid].type : "";
    } };
}
const filed = (page) => plain(page.scrape().messages).map((m) => [m.source_thread_id, m.chip, m.permalink]);

test("scrape: a Grid group DM is ONE conversation, a channel's message stands alone (a2842)", () => {
  assert.deepEqual(filed(slackPage({ api: fakeApi({ [CHAN]: GROUP_KIND }), sidebar: drawn(ROOT) })),
    [[CHAN, "Group DM", linkTo(CHAN, ROOT)]]);
  assert.deepEqual(filed(slackPage({ api: fakeApi({ [CHAN]: CHANNEL_KIND }), sidebar: drawn(ROOT) })),
    [[ROOT, "#general", linkTo(CHAN, ROOT)]]);
});

test("scrape: on a fresh page nothing is filed by its id alone; Slack is asked once, and the answer files it (a2842)", async () => {
  for (const conv of [CHAN, "G0OLDPRIV"]) {
    const api = fakeApi({}, { [conv]: GROUP_KIND });
    const page = slackPage({ conv, api, sidebar: new Node({}, [drawn(ROOT), drawn(REPLY)]) });
    assert.deepEqual(filed(page), []);
    assert.deepEqual(filed(page), []);
    assert.deepEqual(api.asked, [conv]);
    await new Promise(setImmediate);
    assert.equal(page.synced, 1);
    assert.deepEqual(filed(page).map(([thread]) => thread), [conv, conv]);
  }
});

test("scrape: a conversation Slack won't settle stays unfiled, and is asked about again only later (a2842)", async () => {
  const clock = { now: 1000000 };
  const api = fakeApi({});
  const page = slackPage({ api, sidebar: drawn(ROOT), Date: { now: () => clock.now } });
  const scrapeAt = async (ms) => {
    clock.now = 1000000 + ms;
    assert.deepEqual(filed(page), []);
    await new Promise(setImmediate);
    return api.asked.length;
  };
  assert.deepEqual([await scrapeAt(0), await scrapeAt(60000), await scrapeAt(300000)], [1, 1, 2]);
  assert.equal(page.synced, 0);
  assert.deepEqual(filed(slackPage({ sidebar: drawn(ROOT) })), []); // nor before slack-api.js is there to ask
});

test("scrape+enrich: a file-block image is captured as an attachment; emoji outside it are not (a2850 S14)", async () => {
  const box = drawn(ROOT);
  box.append(new Node({ "data-qa": "message_file" }, [new Node({ tag: "img", src: "https://files.slack.com/files-pri/T0/pic.png" })]));
  box.append(new Node({ tag: "img", class: "c-emoji", src: "https://a.slack-edge.com/emoji/smile.png" })); // not in a file block
  const page = slackPage({ api: fakeApi({ [CHAN]: CHANNEL_KIND }), sidebar: box });
  const rows = plain(page.scrape().messages);
  await page.enrich(rows);
  const row = rows.find((m) => m.source_thread_id === ROOT);
  const photos = plain(row.photos || []);
  assert.deepEqual(photos.map((p) => p.src), ["https://files.slack.com/files-pri/T0/pic.png"]);
  assert.equal(photos[0].id, mediaId(ROOT, 0)); // stable, colon-free media id
  assert.equal(page.enrichOpts.diagType, "slack-photos");
  assert.equal(page.enrichOpts.cdn.test("https://files.slack.com/x"), true); // the Slack CDN gate was passed in
});

test("mediaId: stable and colon-free for a Slack message's Nth attachment (a2850 S14)", () => {
  assert.equal(mediaId("1735241234.001200", 0), mediaId("1735241234.001200", 0));
  assert.notEqual(mediaId("1735241234.001200", 0), mediaId("1735241234.001200", 1));
  assert.ok(mediaId("1735241234.001200", 0).indexOf(":") < 0);
});

test("scrape: a thread's reply records its channel and its root, so a reply from Bento has somewhere to go (a2842)", () => {
  const page = slackPage({ api: fakeApi({ [CHAN]: CHANNEL_KIND }), threadRoot: ROOT });
  page.root.querySelector('[data-qa="threads_flexpane"]').append(drawn(REPLY));
  assert.deepEqual(filed(page), [[ROOT, "#general", linkTo(CHAN, REPLY, "?thread_ts=" + ROOT + "&cid=" + CHAN)]]);
});

test("scrape: a message from another conversation is filed where its own link says, not under the open one (a2842)", () => {
  const api = fakeApi({ [CHAN]: CHANNEL_KIND, C0GROUP1: GROUP_KIND, C0OTHER1: { type: "channel", chip: "#other" } });
  const inOther = linkTo("C0OTHER1", REPLY, "?thread_ts=" + ROOT + "&cid=C0OTHER1");
  const boxes = () => new Node({}, [drawn(ROOT, linkTo("C0GROUP1", ROOT)), drawn(REPLY, inOther)]);
  const expected = [["C0GROUP1", "Group DM", linkTo("C0GROUP1", ROOT)], [ROOT, "#other", inOther]];
  assert.deepEqual(filed(slackPage({ api, sidebar: boxes() })), expected);
  assert.deepEqual(filed(slackPage({ api, conv: "threads", sidebar: boxes() })), expected); // Slack's Threads view
  assert.deepEqual(filed(slackPage({ api, conv: "threads", sidebar: drawn(ROOT) })), []); // no link: nobody knows whose it is
});

test("permalink: only this message's own Slack link counts, and says its conversation and thread (a2842)", () => {
  const own = linkTo(CHAN, REPLY, "?thread_ts=" + ROOT + "&cid=" + CHAN);
  const nowhere = { domain: "example", cid: "threads" };
  assert.equal(permalink(own, REPLY, nowhere, ROOT), own);
  assert.deepEqual(linkPlace(own), { cid: CHAN, root: ROOT });
  assert.deepEqual(linkPlace(linkTo(CHAN, ROOT)), { cid: CHAN, root: "" });
  assert.deepEqual(linkPlace(""), { cid: "", root: "" });
  for (const href of ["", linkTo(CHAN, ROOT), "javascript:alert(1)", "https://example.com/archives/" + CHAN + "/p1735249999000300"]) {
    assert.equal(permalink(href, REPLY, nowhere, ""), "", href);
    assert.equal(permalink(href, REPLY, { domain: "", cid: CHAN }, ""), "", href);
    assert.equal(permalink(href, REPLY, { domain: "example", cid: CHAN }, ROOT), own, href);
  }
});

test("sidebar: the open conversation's row counts only when unread, as Slack always draws it read", () => {
  const rows = (cls) => {
    const page = slackPage({ conv: "D0AAA", sidebar: new Node({ class: "p-channel_sidebar__list" }, [sidebarRow("D0AAA", cls)]) });
    page.scrape();
    return unreadPost(page).rows;
  };
  assert.deepEqual(rows(""), []);
  assert.deepEqual(rows("p-channel_sidebar__channel--unread"), [{ cid: "D0AAA", unread: true }]);
});

// --- marking a conversation read or unread --------------------------------------------------------------

// A message whose toolbar is drawn on hover and whose menu opens on click, as Slack's do.
function menuMessage(page, clicks, label, onClick) {
  const content = new Node({ "data-qa": "message_content" });
  const el = page.root.append(new Node({ "data-qa": "message_container" }, [content]));
  const item = (qa, text) => {
    const node = new Node({ "data-qa": qa, text });
    node.click = () => { clicks.push(qa); menu.remove(); if (onClick) onClick(); };
    return node;
  };
  const menu = new Node({ role: "menu" }, [item("mark_unread", label || "Mark unreadU"), item("delete_message", "Delete message")]);
  const more = new Node({ "data-qa": "more_message_actions" });
  more.click = () => page.root.append(menu);
  content.dispatchEvent = (e) => { if (e.type === "mouseover") el.append(more); };
  return el;
}
const mark = (page, read, deadline) => {
  const got = { reply: null };
  page.listen({ type: "BENTO_SLACK_MARK", cid: DM, read, deadline }, (r) => { got.reply = r; });
  return got;
};

test("mark unread: the newest message's own Mark unread item is clicked, and only that", () => {
  const row = sidebarRow(DM);
  const page = slackPage({ conv: DM, sidebar: row });
  const clicks = [];
  menuMessage(page, []); // an older message, never touched
  menuMessage(page, clicks, "", () => { row.children[0].className += " p-channel_sidebar__channel--unread"; });
  const got = mark(page, false);
  for (let i = 0; i < 4; i++) page.mutate(() => {});
  assert.deepEqual(clicks, ["mark_unread"]);
  assert.equal(got.reply.ok, true);
  assert.equal(page.observers.size, 0);
});

test("mark unread: the menu closing is not proof; only the sidebar showing it unread is (a2829)", () => {
  for (const sidebar of [sidebarRow(DM), undefined]) { // still drawn read, or not listed
    const page = slackPage({ conv: DM, sidebar });
    const clicks = [];
    menuMessage(page, clicks);
    const got = mark(page, false);
    for (let i = 0; i < 4; i++) page.mutate(() => {});
    assert.deepEqual(clicks, ["mark_unread"]);
    assert.deepEqual([got.reply.ok, got.reply.diag.clicked, got.reply.diag.marked], [false, 1, 0]);
  }
});

test("mark unread: a menu that was already open belongs to another message, and is left alone (a2829)", () => {
  const page = slackPage({ conv: DM });
  const [his, clicks] = [[], []];
  const item = new Node({ "data-qa": "mark_unread", text: "Mark unreadU" });
  item.click = () => his.push("mark_unread");
  page.root.append(item);
  menuMessage(page, clicks);
  const got = mark(page, false);
  for (let i = 0; i < 4; i++) page.mutate(() => {});
  assert.deepEqual([his, clicks, got.reply], [[], [], null]);
});

test("mark unread: a control that isn't labelled Mark unread is never clicked", () => {
  const page = slackPage({ conv: DM });
  const clicks = [];
  menuMessage(page, clicks, "Delete message");
  const got = mark(page, false);
  for (let i = 0; i < 4; i++) page.mutate(() => {});
  assert.deepEqual(clicks, []);
  assert.equal(got.reply.ok, false);
});

test("mark: nothing is touched until the right conversation is open, or after the deadline", () => {
  const page = slackPage(); // showing CHAN
  const clicks = [];
  menuMessage(page, clicks);
  const waiting = mark(page, false);
  page.mutate(() => {});
  assert.equal(waiting.reply, null);
  const late = slackPage({ conv: DM });
  menuMessage(late, clicks);
  assert.equal(mark(late, false, Date.now() - 1).reply.ok, false);
  assert.deepEqual(clicks, []);
});

test("mark read: done once the open conversation's row stops being unread", () => {
  const row = sidebarRow(DM, "p-channel_sidebar__channel--unread");
  const page = slackPage({ conv: DM, sidebar: row });
  menuMessage(page, []);
  const got = mark(page, true);
  assert.equal(got.reply, null);
  page.mutate(() => { row.children[0].className = "p-channel_sidebar__channel"; });
  assert.equal(got.reply.ok, true);
});

test("look: reports the row's state, and busy only while Scott himself is using the tab", () => {
  const sidebar = () => new Node({ class: "p-channel_sidebar__list" }, [sidebarRow(DM, "p-channel_sidebar__channel--unread")]);
  const look = (page, cid) => plain(page.tell({ type: "BENTO_SLACK_LOOK", cid: cid || DM }));
  const page = slackPage({ sidebar: sidebar(), focused: true });
  // url_key is "" here because the harness tab has no workspace URL; bentoSlackUrlKey's reduction is
  // covered by its own unit test above.
  // signedIn is null here: no BentoSlackApi in this page, so the token proxy can't tell (a2850 S8).
  assert.deepEqual(look(page), { open: false, unread: true, sized: true, url_key: "", reading: false, busy: false, unsent: false, signedIn: null });
  assert.equal(look(page, "D0OTHER99").unread, null);
  page.use({ isTrusted: false }); // Bento's own typing is not use
  assert.equal(look(page).busy, false);
  page.use({ isTrusted: true });
  assert.equal(look(page).busy, true);
  const background = slackPage({ sidebar: sidebar(), focused: false });
  background.use({ isTrusted: true });
  assert.equal(look(background).busy, false);
  assert.equal(look(slackPage({ unshown: true })).sized, false);
  assert.equal(look(slackPage({ api: { reading: () => true } })).reading, true);
});

test("look: signed-in is true with a workspace token, false without, null when the API isn't up (a2850 S8)", () => {
  const look = (page) => plain(page.tell({ type: "BENTO_SLACK_LOOK", cid: DM }));
  assert.equal(look(slackPage({ api: { reading: () => false, allTeams: () => [{ token: "x" }, {}] } })).signedIn, true);
  assert.equal(look(slackPage({ api: { reading: () => false, allTeams: () => [{}] } })).signedIn, false);
  assert.equal(look(slackPage({})).signedIn, null); // no BentoSlackApi at all
});

// --- reactions ------------------------------------------------------------------------------------------

function pillNode(name, mine, clicks) {
  const pill = new Node({ tag: "button", "data-qa": "reactji", class: "c-reaction", "aria-pressed": mine ? "true" : "false" },
    [new Node({ tag: "img", class: "c-emoji", "data-stringify-emoji": name })]);
  pill.click = () => { clicks.push("pill"); pill.attrs["aria-pressed"] = pill.attrs["aria-pressed"] === "true" ? "false" : "true"; };
  return pill;
}
// A message Slack can react on: hover draws the toolbar, its button the picker, a search the emoji (with a
// near-miss first), and picking one adds Scott's pill.
function reactableMessage(page, clicks, pills) {
  const content = new Node({ "data-qa": "message_content" });
  const bar = new Node({ class: "c-reaction_bar" }, pills || []);
  const el = page.root.append(new Node({ "data-qa": "message_container", "data-ts": ROOT }, [content, bar]));
  const add = new Node({ "data-qa": "add_reaction" });
  content.dispatchEvent = (e) => { if (e.type === "mouseover") el.append(add); };
  add.click = () => {
    const search = new FakeInput({ "data-qa": "emoji_picker_input" });
    const picker = page.root.append(new Node({ "data-qa": "emoji-picker" }, [search]));
    search.dispatchEvent = () => ["tada1", search.value].forEach((name) => {
      const item = picker.append(new Node({ "data-qa": "emoji_list_item", "data-name": name }));
      item.click = () => { clicks.push(name); picker.remove(); bar.append(pillNode(":" + name + ":", true, clicks)); };
    });
  };
  return el;
}
const react = (page, want) => {
  const got = { reply: null };
  page.listen(Object.assign({ type: "BENTO_SLACK_REACT", cid: DM, root: "", ts: ROOT, name: "tada", remove: false }, want),
    (r) => { got.reply = r; });
  for (let i = 0; i < 6; i++) page.mutate(() => {});
  return got.reply;
};

test("react: a new emoji is picked by its exact name, once", () => {
  const page = slackPage({ conv: DM });
  const clicks = [];
  reactableMessage(page, clicks);
  assert.equal(react(page).ok, true);
  assert.deepEqual(clicks, ["tada"]);
  assert.equal(page.observers.size, 0);
});

test("react: an emoji someone else used is joined, and his own removed, by its pill", () => {
  for (const [mine, remove] of [[false, false], [true, true]]) {
    const page = slackPage({ conv: DM });
    const clicks = [];
    reactableMessage(page, clicks, [pillNode(":tada::skin-tone-3:", mine, clicks)]);
    assert.equal(react(page, { remove }).ok, true);
    assert.deepEqual(clicks, ["pill"]);
  }
});

test("react: already as asked is left alone, so asking twice never undoes it", () => {
  const clicks = [];
  const has = slackPage({ conv: DM });
  reactableMessage(has, clicks, [pillNode(":tada:", true, clicks)]);
  assert.equal(react(has).ok, true);
  const hasNot = slackPage({ conv: DM });
  reactableMessage(hasNot, clicks, [pillNode(":tada:", false, clicks)]); // someone else's stays
  assert.equal(react(hasNot, { remove: true }).ok, true);
  assert.deepEqual(clicks, []);
});

test("react: nothing is touched on another conversation, another thread, or with an unknown emoji", () => {
  const clicks = [];
  const elsewhere = slackPage(); // showing CHAN
  reactableMessage(elsewhere, clicks);
  assert.equal(react(elsewhere), null);
  const wrongThread = slackPage({ conv: DM, threadRoot: "1735240000.000100" });
  reactableMessage(wrongThread, clicks);
  assert.equal(react(wrongThread, { root: "1735240000.000900" }), null);
  const unknown = slackPage({ conv: DM });
  reactableMessage(unknown, clicks);
  assert.equal(react(unknown, { name: undefined }).ok, false);
  assert.deepEqual(clicks, []);
});

// A tab that has never been shown, as read from one (a2805): the conversation is drawn, but the thread pane holds only
// its frame and body: no list, no message and no composer.
function unshownPage(opts) {
  const page = slackPage(Object.assign({ conv: DM, unshown: true }, opts));
  page.root.append(new Node({ "data-qa": "threads_flexpane" }, [new Node({ "data-qa": "flexpane_body" }, [new Node({})])]));
  return page;
}

test("react: in a tab never shown, a message that isn't in a thread is reached in its conversation", () => {
  const page = unshownPage();
  const clicks = [];
  reactableMessage(page, clicks);
  assert.equal(react(page, { root: ROOT }).ok, true);
  assert.deepEqual(clicks, ["tada"]);
});

test("react: the conversation's copy is used over the pane's, and the pane's when there is no other", () => {
  const paneCopy = (page, clicks) => {
    const el = reactableMessage(page, clicks);
    el.remove();
    page.root.append(new Node({ "data-qa": "threads_flexpane" })).append(el);
  };
  for (const both of [true, false]) {
    const page = slackPage({ conv: DM });
    const [inPane, inConversation] = [[], []];
    paneCopy(page, inPane);
    if (both) reactableMessage(page, inConversation);
    assert.equal(react(page, { root: ROOT }).ok, true);
    assert.deepEqual([inPane, inConversation], both ? [[], ["tada"]] : [["tada"], []]);
  }
});

test("react: a thread's reply is never looked for outside its thread", () => {
  const page = unshownPage();
  const clicks = [];
  reactableMessage(page, clicks); // also shown in the conversation
  assert.equal(react(page, { root: "1735240000.000100" }), null);
  assert.deepEqual(clicks, []);
});

test("react: an emoji picker that never opens is told apart from a toolbar that never came", () => {
  for (const toolbar of [true, false]) {
    const page = unshownPage();
    const el = reactableMessage(page, []);
    if (!toolbar) el.children[0].dispatchEvent = () => {};
    const got = { reply: null };
    page.listen({ type: "BENTO_SLACK_REACT", id: 5, cid: DM, root: ROOT, ts: ROOT, name: "tada" }, (r) => { got.reply = r; });
    const add = el.querySelector('[data-qa="add_reaction"]');
    if (add) add.click = () => {};
    for (let i = 0; i < 6; i++) page.mutate(() => {});
    page.tell({ type: "BENTO_CANCEL_SLACK", job: "act", id: 5 });
    assert.deepEqual(plain(got.reply.diag), { messageFound: 1, toolbarShown: toolbar ? 1 : 0, pickerOpened: 0, reacted: 0 });
  }
});

test("react: a message Slack draws anew is pointed at again", () => {
  const page = slackPage({ conv: DM });
  const clicks = [];
  const first = reactableMessage(page, clicks);
  first.children[0].dispatchEvent = () => {}; // its toolbar never comes
  const got = { reply: null };
  page.listen({ type: "BENTO_SLACK_REACT", id: 5, cid: DM, root: ROOT, ts: ROOT, name: "tada" }, (r) => { got.reply = r; });
  page.mutate(() => { first.remove(); reactableMessage(page, clicks); });
  for (let i = 0; i < 6; i++) page.mutate(() => {});
  assert.equal(got.reply.ok, true);
  assert.deepEqual(clicks, ["tada"]);
});

test("calling off an action leaves a send with the same number running, and the other way round", () => {
  for (const job of ["send", "act"]) {
    const page = slackPage({ conv: DM });
    const send = page.send({ slack_channel: ROOT }); // waits for a thread that isn't open; draft 1
    const act = { reply: null };
    page.listen({ type: "BENTO_SLACK_REACT", id: 1, cid: DM, root: ROOT, ts: ROOT, name: "tada" }, (r) => { act.reply = r; });
    page.tell({ type: "BENTO_CANCEL_SLACK", job, id: 1 });
    assert.deepEqual([send.reply === null, act.reply === null], [job === "act", job === "send"]);
  }
});

test("react and mark: called off, it says how far it got and never clicks again", () => {
  for (const type of ["BENTO_SLACK_REACT", "BENTO_SLACK_MARK"]) {
    const page = unshownPage();
    const clicks = [];
    const replies = [];
    page.listen({ type, id: 5, cid: DM, root: ROOT, ts: ROOT, name: "tada", read: false }, (r) => replies.push(plain(r)));
    page.tell({ type: "BENTO_CANCEL_SLACK", job: "act", id: 4 }); // another job's
    assert.equal(replies.length, 0);
    page.tell({ type: "BENTO_CANCEL_SLACK", job: "act", id: 5 });
    assert.deepEqual([replies.length, replies[0].ok, replies[0].calledOff, page.observers.size], [1, false, true, 0]);
    reactableMessage(page, clicks); // Slack draws it at last
    for (let i = 0; i < 6; i++) page.mutate(() => {});
    assert.deepEqual([clicks, replies.length], [[], 1]);
  }
});

test("send: a thread reply in a tab never shown types nothing, least of all in the conversation's composer", () => {
  const page = unshownPage({ conv: CHAN });
  const got = page.send({ slack_channel: ROOT });
  page.mutate(() => {});
  page.tell({ type: "BENTO_CANCEL_SLACK", job: "send", id: 1 });
  assert.deepEqual([got.reply.ok, page.main.editor.ownText, page.sent], [false, "", []]);
  assert.match(got.reply.error, /nothing was sent/);
});

test("scrape: reactions say which are Scott's, and that they are all of them", () => {
  const page = slackPage({ conv: DM });
  reactableMessage(page, [], [pillNode(":tada:", true, []), pillNode(":eyes:", false, [])])
    .append(new Node({ "data-qa": "message_sender_name", text: "Alex Rivera" }));
  const message = plain(page.scrape().messages[0]);
  assert.deepEqual(message.reactions, [{ emoji: ":tada:", count: 1, mine: true }, { emoji: ":eyes:", count: 1 }]);
  assert.equal(message.reactions_read, true);
});

test("scrape: a message Slack is still sending is left until it has its real id (a2805)", () => {
  const box = (ts) => new Node({ "data-qa": "message_container", "data-ts": ts }, [
    new Node({ "data-qa": "message_sender_name", text: "Alex Rivera" }), new Node({ "data-qa": "message_text", text: "hi" })]);
  const collected = (...boxes) => plain(slackPage({ conv: DM, sidebar: new Node({}, boxes) }).scrape().messages.map((m) => m.source_message_id));
  assert.deepEqual(collected(box(ROOT), box("1798627727.x00002")), [ROOT]);
  assert.deepEqual(collected(box("")), []);
});

// --- Platform phrase search handler (a2865 B9) -----------------------------------------------
// The worker sends BENTO_SEARCH to the tab; the content handler runs slack-api's grid-aware search (scoped to
// the account the worker names) and hands the matches back as ingest rows. It always answers, so the worker is
// never left waiting: no api yet, or a thrown search, both reply empty.

test("search: the handler runs slack-api's search for the account and returns its rows (a2865)", async () => {
  const seen = [];
  const api = { search: (query, account) => { seen.push([query, account]); return Promise.resolve({ rows: [{ source_message_id: "s1" }], truncated: true }); } };
  const page = slackPage({ api });
  const reply = await new Promise((resolve) => page.listen({ type: "BENTO_SEARCH", query: "old thing", account: "T0TEAM01" }, resolve));
  assert.deepEqual(seen, [["old thing", "T0TEAM01"]]);
  assert.deepEqual(plain(reply), { rows: [{ source_message_id: "s1" }], truncated: true, error: "" });
});

test("search: with no Slack API ready yet, the handler still answers (never leaves the worker waiting) (a2865)", () => {
  const reply = plain(slackPage({}).tell({ type: "BENTO_SEARCH", query: "x", account: "T0TEAM01" }));
  assert.deepEqual(reply, { rows: [], truncated: false, error: "slack api not ready" });
});

test("search: a thrown search answers empty with an error, never the phrase (a2865)", async () => {
  const api = { search: () => Promise.reject(new Error("ratelimited")) };
  const page = slackPage({ api });
  const reply = await new Promise((resolve) => page.listen({ type: "BENTO_SEARCH", query: "secret", account: "T0TEAM01" }, resolve));
  assert.deepEqual(plain(reply).rows, []);
  assert.equal(plain(reply).truncated, false);
  assert.ok(!/secret/.test(plain(reply).error)); // the error, never the phrase
});

// ---- Native archive (a2870): BENTO_SLACK_ARCHIVE closes/opens a DM, never a channel ----------------

const archive = (page, cid, open, id) => new Promise((resolve) =>
  page.listen({ type: "BENTO_SLACK_ARCHIVE", id: id || 1, cid: cid, open: open }, resolve));

test("BENTO_SLACK_ARCHIVE: a DM close calls setConversationOpen and replies ok", async () => {
  const calls = [];
  const page = slackPage({ conv: DM, api: { setConversationOpen: async (cid, open) => { calls.push([cid, open]); return { ok: true, type: "dm" }; } } });
  const reply = await archive(page, DM, false, 7);
  assert.equal(reply.ok, true);
  assert.equal(reply.diag.closed, 1);
  assert.deepEqual(calls, [[DM, false]]); // close, not open
});

test("BENTO_SLACK_ARCHIVE: unarchive reopens the conversation", async () => {
  const calls = [];
  const page = slackPage({ conv: DM, api: { setConversationOpen: async (cid, open) => { calls.push(open); return { ok: true, type: "dm" }; } } });
  const reply = await archive(page, DM, true, 8);
  assert.equal(reply.ok, true);
  assert.equal(reply.diag.opened, 1);
  assert.deepEqual(calls, [true]);
});

test("BENTO_SLACK_ARCHIVE: a channel is refused -> ok, nothing closed (archive stays Bento-local)", async () => {
  let closed = false;
  const page = slackPage({ conv: CHAN, api: { setConversationOpen: async () => { closed = true; return { ok: false, reason: "channel" }; } } });
  const reply = await archive(page, "C0CHAN99", false, 9);
  assert.equal(reply.ok, true); // the local archive stands; no failure to roll back
  assert.equal(reply.diag.channel, 1);
  assert.equal(closed, true); // slack-api.js was asked, and it is where the channel is actually refused
});

test("BENTO_SLACK_ARCHIVE: an unsettled conversation holds for retry", async () => {
  const page = slackPage({ conv: DM, api: { setConversationOpen: async () => ({ ok: false, reason: "unsettled" }) } });
  const reply = await archive(page, DM, false, 10);
  assert.equal(reply.ok, false);
  assert.equal(reply.retry, true);
});

test("BENTO_SLACK_ARCHIVE: no Slack API yet holds for retry rather than failing", async () => {
  const page = slackPage({ conv: DM, api: null });
  const reply = await archive(page, DM, false, 11);
  assert.equal(reply.ok, false);
  assert.equal(reply.retry, true);
});
