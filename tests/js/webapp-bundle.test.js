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
