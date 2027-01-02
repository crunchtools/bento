"use strict";
// A Gmail label name may hold a literal "&" (e.g. "Friends & Family"). The two readers that decode a
// label path out of the nav -- labelPathFromHref (from an anchor's href) and currentViewLabelPath (from
// the current view's location.hash) -- must keep that "&": the path ends only at "?", never at "&"
// (fix/gmail-label-ampersand, a2890). Both are sliced out of the shipped content.js and run over a stub,
// so the test tracks the real source rather than a copy of the regex.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../../extension/chrome/content.js"), "utf8");

// Pull one top-level `function <name>(...) { ... }` out of content.js by brace-matching from its opening
// brace. Both sliced functions are brace-free in their strings/regexes, so the plain count is exact.
function sliceFn(name) {
  const start = SOURCE.indexOf("function " + name + "(");
  assert.ok(start >= 0, "found " + name + " in content.js");
  let depth = 0;
  for (let j = SOURCE.indexOf("{", start); j < SOURCE.length; j++) {
    const c = SOURCE[j];
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return SOURCE.slice(start, j + 1);
  }
  throw new Error("unbalanced braces slicing " + name);
}

// Load both path readers into a context whose location.hash the caller sets. isSystemLabelPath drops only
// the genuine system folders; every "&" label under test is an ordinary user label.
function load(hash) {
  const ctx = vm.createContext({
    decodeURIComponent,
    isSystemLabelPath: (p) => /^(inbox|starred|sent|drafts|spam|trash)$/i.test(p),
    location: { hash: hash || "" },
  });
  vm.runInContext(sliceFn("labelPathFromHref") + "\n" + sliceFn("currentViewLabelPath"), ctx,
    { filename: "content-label-path.js" });
  return ctx;
}

test("labelPathFromHref: a label name's literal & survives (does not truncate at the &)", () => {
  const ctx = load();
  assert.equal(ctx.labelPathFromHref("https://mail.google.com/mail/u/0/#label/Friends & Family"),
    "Friends & Family");
  // Nested path: parent plus a child whose name carries the "&".
  assert.equal(ctx.labelPathFromHref("#label/Personal/Friends & Family"), "Personal/Friends & Family");
  // Gmail's own %26 / "+" encoding still decodes, and lands on the same string.
  assert.equal(ctx.labelPathFromHref("#label/Personal/Friends+%26+Family"), "Personal/Friends & Family");
});

test("labelPathFromHref: a query suffix still ends the path, and a missing hash yields \"\"", () => {
  const ctx = load();
  assert.equal(ctx.labelPathFromHref("#label/Events?compose=new"), "Events");
  assert.equal(ctx.labelPathFromHref("https://mail.google.com/mail/u/0/#inbox"), "");
  assert.equal(ctx.labelPathFromHref(""), "");
});

test("currentViewLabelPath: the current view keeps a literal & too", () => {
  assert.equal(load("#label/Friends & Family").currentViewLabelPath(), "Friends & Family");
  assert.equal(load("#label/Personal/Friends & Family").currentViewLabelPath(), "Personal/Friends & Family");
});

test("currentViewLabelPath: the page suffix is stripped, a non-label view and a system label give \"\"", () => {
  // A swept label carries a "/p2" page suffix; it is dropped, the "&" name is not.
  assert.equal(load("#label/Friends & Family/p2").currentViewLabelPath(), "Friends & Family");
  assert.equal(load("#inbox").currentViewLabelPath(), "");
  assert.equal(load("#label/spam").currentViewLabelPath(), "");
});
