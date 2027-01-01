"use strict";

// The web app's app-*.js are CLASSIC scripts: the browser loads them as separate <script defer> tags that
// SHARE ONE global lexical scope, so a top-level let/const/function in one file collides with a same-named
// one in another. That bit us in a2795: a `function pendingAction` in app-thread.js collided with a
// `let pendingAction` in app-actions.js, which threw "Identifier 'pendingAction' has already been declared"
// and broke the whole app -- yet every file parsed fine in isolation, so the per-file node tests passed.
//
// Concatenating the scripts in index.html order into ONE source reproduces that shared scope: a duplicate
// top-level declaration is then an early (compile-time) SyntaxError, which new vm.Script surfaces without
// running anything. This guards the class of bug for good.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { sendTrouble, pendingToShow, deleteControl } = require("../../web/static/app.js");

const STATIC_DIR = path.join(__dirname, "..", "..", "web", "static");

test("web/static scripts share one scope with no duplicate top-level declaration", () => {
  // The ordered list of same-origin app scripts, read from index.html so the test tracks the real load order.
  const html = fs.readFileSync(path.join(STATIC_DIR, "index.html"), "utf8");
  const files = [];
  // Each src carries a ?v=<build-id> cache-buster the server stamps in (a2795); capture the filename before it.
  const re = /<script\s+src="\/static\/([^"?]+\.js)(?:\?[^"]*)?"/g;
  let m;
  while ((m = re.exec(html)) !== null) files.push(m[1]);
  assert.ok(files.length > 5, "expected to find the app script list in index.html");
  const bundle = files
    .map((f) => "// === " + f + " ===\n" + fs.readFileSync(path.join(STATIC_DIR, f), "utf8"))
    .join("\n");
  // Compiling (not running) the bundle is enough: a duplicate let/const/class/function-vs-let across files,
  // or any per-file syntax error, is an early SyntaxError thrown here.
  assert.doesNotThrow(() => new vm.Script(bundle, { filename: "web-static-bundle.js" }));
});

test("a failed send is announced within seconds of being known, once, and the watch ends", async () => {
  // The page's own send-failure code, run with a stand-in clock, server and toast.
  const source = fs.readFileSync(path.join(STATIC_DIR, "app-actions.js"), "utf8");
  const code = source.slice(source.indexOf("let sendFailureCursor"), source.indexOf("const SEND_WATCH_MS"))
    + source.slice(source.indexOf("const SEND_WATCH_MS")).split("\n  }\n")[0] + "\n  }\nwatchSend();";
  const seen = { toasts: [], asked: 0, stopped: 0, reloaded: false };
  let now = 0;
  let tick;
  let failures = [];
  vm.runInContext(code, vm.createContext({
    console, encodeURIComponent, Date: { now: () => now },
    setInterval: (fn, ms) => { assert.equal(ms, 3000); tick = fn; return 1; },
    clearInterval: () => { seen.stopped += 1; },
    getJSON: async () => { seen.asked += 1; return { cursor: "c", failures: failures.splice(0) }; },
    markPendingSendFailed: () => undefined,
    showToast: (text) => seen.toasts.push(text),
    loadDrafts: () => { seen.reloaded = true; }, // pollSendFailures reloads the Drafts row so a failed send comes back
  }), { filename: "app-actions.js" });
  const settle = () => new Promise((r) => setImmediate(r));
  now = 100000; // the extension was busy with another send first
  failures = [{ id: 5, source: "slack", result: "nothing was sent" }];
  tick();
  tick(); // still waiting on the first answer: not asked again
  await settle();
  assert.deepEqual([seen.asked, seen.toasts], [1, ["Couldn't send: nothing was sent"]]);
  assert.ok(seen.reloaded, "a failed send reloads the drafts so the failed one comes back in the page (a3047)");
  now = 121000;
  tick();
  assert.deepEqual([seen.asked, seen.stopped], [1, 1]);
});

test("a send that may already have gone is toasted 'Check first', with an Open button not Retry (a2828)", async () => {
  const source = fs.readFileSync(path.join(STATIC_DIR, "app-actions.js"), "utf8");
  const code = source.slice(source.indexOf("let sendFailureCursor"), source.indexOf("const SEND_WATCH_MS"))
    + source.slice(source.indexOf("const SEND_WATCH_MS")).split("\n  }\n")[0] + "\n  }\nwatchSend();";
  const seen = { toasts: [] };
  let now = 0;
  let tick;
  let failures = [];
  vm.runInContext(code, vm.createContext({
    console, encodeURIComponent, Date: { now: () => now },
    setInterval: (fn) => { tick = fn; return 1; },
    clearInterval: () => undefined,
    getJSON: async () => ({ cursor: "c", failures: failures.splice(0) }),
    markPendingSendFailed: () => undefined,
    openDraftById: () => undefined,
    loadDrafts: () => undefined, // the Drafts-row reload; asserted in the announce test, a no-op here
    bentoSendTrouble: sendTrouble,
    showToast: (text, variant, action) => seen.toasts.push({ text: text, label: action && action.label }),
  }), { filename: "app-actions.js" });
  now = 100000;
  failures = [{ id: 7, source: "slack", result: "no reply box; check it first", maybe_sent: true }];
  tick();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen.toasts, [{ text: "Check first: no reply box; check it first", label: "Open" }]);
});

/** The lines of a page script from the one that starts with ``from`` up to the one that starts with ``to``. */
function excerpt(file, from, to) {
  const source = fs.readFileSync(path.join(STATIC_DIR, file), "utf8");
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, file + ": " + from);
  return source.slice(start, end);
}

test("a chat reply that fails while its bubble is showing: the button says what pressing it means (a2828)", async () => {
  // The page's own bubble, failure poll and resend, from the reply being sent to the button being pressed.
  const code = "const pendingByThread = {};\nconst bubbledDrafts = new Set();\n"
    + excerpt("app-thread.js", "  // The open thread's sends that aren't among", "  // The Summary tab's body for ONE message")
    + excerpt("app-compose.js", "  async function retryChatDraft(", "  // Delete a failed chat draft")
    + excerpt("app-actions.js", "  let sendFailureCursor", "  // A send that fails is known to have failed");
  const node = (tag, className, textContent) => ({ tag, className, textContent, children: [],
    appendChild(child) { this.children.push(child); }, addEventListener(_type, fn) { this.press = fn; } });
  const all = (n) => [n, ...n.children.flatMap(all)];
  const words = (n) => all(n).map((c) => c.textContent).filter(Boolean);
  const settle = () => new Promise((r) => setImmediate(r));
  for (const [maybe, tag, label, asked] of [
    [true, "Check first: no answer from the tab", "Try again (may arrive twice)", { confirm_resend: true }],
    [false, "Not sent: no answer from the tab", "Retry", {}],
  ]) {
    const posts = [];
    let reloaded = false;
    const detailContent = node("div");
    const page = vm.createContext({
      console, encodeURIComponent, el: node, detailContent, messageAvatar: () => node("div"), showToast: () => undefined,
      currentThread: { thread_id: "messenger:9", messages: [] }, watchSend: () => undefined,
      bentoSendTrouble: sendTrouble, bentoPendingToShow: pendingToShow,
      getJSON: async () => ({ cursor: "c", failures: [{ id: 5, source: "messenger", result: "no answer from the tab", maybe_sent: maybe }] }),
      postJSON: async (url, body) => { posts.push([url, { ...body }]); return { token: "t" }; },
      loadDrafts: () => { reloaded = true; }, // pollSendFailures reloads drafts so the failed reply comes back
    });
    vm.runInContext(code + `
      function renderDetailBody() { detailContent.children = []; drawPending("messenger", currentThread.messages, detailContent); }
      function redrawInPlace() { renderDetailBody(); }
      showSendingReply({ id: 5, thread_id: "messenger:9", body: "on my way" });`, page, { filename: "app-thread.js" });
    assert.ok(words(detailContent).includes("Sending…"));
    await vm.runInContext("pollSendFailures()", page);
    assert.ok(reloaded, "pollSendFailures reloads drafts so the failed reply comes back (a3047)");
    assert.ok(words(detailContent).includes(tag), tag);
    const [button] = all(detailContent).filter((n) => n.tag === "button");
    assert.deepEqual(words(button), [label]);
    button.press();
    await settle();
    assert.deepEqual(posts, [["/api/drafts/5/arm", asked], ["/api/drafts/5/send", { token: "t" }]]);
    assert.ok(words(detailContent).includes("Sending…")); // on its way again, with nothing to press twice
    assert.deepEqual(all(detailContent).filter((n) => n.tag === "button"), []);
  }
});

test("Delete on a LinkedIn chat from the list asks first and sends LinkedIn's Delete chat, never Trash", () => {
  // The page's own action code, run with stand-ins for the list and the confirm; the actions it goes on to take
  // are caught instead of run.
  const source = fs.readFileSync(path.join(STATIC_DIR, "app-actions.js"), "utf8");
  const code = source.slice(source.indexOf("  function chatDelete"), source.indexOf("  // ---- Keyboard shortcuts"));
  const seen = { asked: [], acted: [], toasts: [] };
  const ctx = vm.createContext({
    allThreads: [{ thread_id: "linkedin:2-a==", title: "Ann" }], searchResults: [], appSettings: {},
    bentoDeleteControl: deleteControl, bentoMirrorOn: () => true,
    bentoConfirmDialog: (opts) => seen.asked.push(opts),
    showToast: (text) => seen.toasts.push(text), seen: seen,
  });
  vm.runInContext(code + "\nthis.act = doThreadAction;" +
    "\ndoThreadAction = function (verb, ids, value, opts) { seen.acted.push([verb, ids, !!(opts && opts.confirmLive)]); };", ctx);
  ctx.act("trash", ["linkedin:2-a=="]);
  assert.equal(seen.acted.length, 0, "nothing sent until the red button");
  assert.match(seen.asked[0].body, /Ann in LinkedIn/);
  seen.asked[0].onConfirm();
  assert.deepEqual(seen.acted.at(-1), ["delete", ["linkedin:2-a=="], true]);
  // A mail beside a chat: the mail is trashed and the chat is left for its own Delete chat.
  ctx.act("trash", ["gmail:1", "linkedin:2-a=="]);
  assert.deepEqual([seen.acted.at(-1), seen.asked.length], [["trash", ["gmail:1"], false], 1]);
  assert.match(seen.toasts.at(-1), /one at a time/);
});

test("Trash: Move to Inbox takes any row out of the list, Archive only a chat's", () => {
  const source = fs.readFileSync(path.join(STATIC_DIR, "app-actions.js"), "utf8");
  const code = source.slice(source.indexOf("  function isInboxView"), source.indexOf("  // Mirror an applied action"));
  const ctx = vm.createContext({
    selection: { kind: "folder", folder: "trash" }, bentoIsChatSource: (name) => name !== "gmail",
    rows: [{ thread_id: "gmail:1", source: "gmail" }, { thread_id: "slack:D1", source: "slack" }],
  });
  const left = (verb) => vm.runInContext(
    code + `listAfterAction("${verb}", ["gmail:1", "slack:D1"], rows).map((t) => t.thread_id).join()`, ctx);
  assert.equal(left("unarchive"), "");
  assert.equal(left("archive"), "gmail:1"); // Gmail keeps its own Trash
  assert.equal(left("trash"), "gmail:1,slack:D1");
});
