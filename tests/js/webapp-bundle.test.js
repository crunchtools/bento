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
const { sendTrouble } = require("../../web/static/app.js");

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
  const seen = { toasts: [], asked: 0, stopped: 0 };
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
  }), { filename: "app-actions.js" });
  const settle = () => new Promise((r) => setImmediate(r));
  now = 100000; // the extension was busy with another send first
  failures = [{ id: 5, source: "slack", result: "nothing was sent" }];
  tick();
  tick(); // still waiting on the first answer: not asked again
  await settle();
  assert.deepEqual([seen.asked, seen.toasts], [1, ["Couldn't send: nothing was sent"]]);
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
    bentoSendTrouble: sendTrouble,
    showToast: (text, variant, action) => seen.toasts.push({ text: text, label: action && action.label }),
  }), { filename: "app-actions.js" });
  now = 100000;
  failures = [{ id: 7, source: "slack", result: "no reply box; check it first", maybe_sent: true }];
  tick();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen.toasts, [{ text: "Check first: no reply box; check it first", label: "Open" }]);
});
