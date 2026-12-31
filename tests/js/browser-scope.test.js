"use strict";

// Guard for the bare-name class of bug (a2863). The web app's app-*.js are CLASSIC scripts sharing ONE
// global scope; app.js defines its helpers only under their `bento*` names (bentoMirrorToggleSetting,
// bentoSourceControlReason, ...). A render path that calls one by its BARE name resolves under the
// per-file node tests -- which stub the bare name as a global -- but is `undefined` in the browser's real
// shared scope, so it throws a ReferenceError the instant that path runs. That is exactly what bit the old
// Source-health panel and renderMirrorToggle: masked in tests, broken in the browser.
//
// This test reproduces the browser: it concatenates the scripts in index.html order and RUNS them in one
// vm context with DOM/browser stubs (webapp-bundle.test.js only COMPILES, which cannot catch a runtime
// ReferenceError). Then it invokes the Settings render paths in that true shared scope -- a bare-name slip
// throws here, where it belongs, instead of only in Scott's browser.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const STATIC_DIR = path.join(__dirname, "..", "..", "web", "static");

// A DOM node stub: enough for el() and the render paths (className/textContent/id/value/style, appendChild,
// addEventListener, setAttribute). appendChild records children so a caller can read the built tree back.
function makeNode(tag) {
  return {
    tagName: String(tag || "div"), className: "", id: "", type: "", title: "", value: "",
    disabled: false, checked: false, hidden: false, placeholder: "", min: "", max: "", maxLength: 0,
    href: "", rows: 0, textContent: "", style: {}, children: [], _handlers: {},
    appendChild(c) { this.children.push(c); return c; },
    removeChild() {}, remove() {}, insertBefore(c) { this.children.push(c); return c; },
    addEventListener(ev, fn) { this._handlers[ev] = fn; },
    removeEventListener() {},
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    querySelector() { return null; }, querySelectorAll() { return []; },
    closest() { return null; }, contains() { return false; }, focus() {}, click() {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }; },
  };
}

// A document/window/storage stub set broad enough for the bundle to LOAD without a top-level throw, so every
// top-level const (the shared #id lookups, cached descriptors) initialises before any render path is called.
function browserStubs() {
  const doc = {
    createElement: (t) => makeNode(t),
    createElementNS: (_ns, t) => makeNode(t),
    createTextNode: (t) => makeNode("#text", t),
    createDocumentFragment: () => makeNode("#fragment"),
    getElementById: () => makeNode("div"),
    querySelector: () => makeNode("div"),
    querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
    body: makeNode("body"), documentElement: makeNode("html"), head: makeNode("head"),
    hidden: false, visibilityState: "visible",
  };
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  const storage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {}, key: () => null, length: 0 };
  const win = {
    matchMedia, addEventListener() {}, removeEventListener() {}, localStorage: storage, sessionStorage: storage,
    location: { href: "http://localhost/static/index.html", pathname: "/static/index.html", hash: "", search: "" },
    navigator: { userAgent: "node", storage: { estimate: () => Promise.resolve({ usage: 0, quota: 0 }) } },
    setTimeout() { return 0; }, clearTimeout() {}, setInterval() { return 0; }, clearInterval() {},
    requestAnimationFrame() { return 0; }, cancelAnimationFrame() {},
    scrollTo() {}, getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };
  return { doc, win, storage, matchMedia };
}

function loadBundle() {
  const html = fs.readFileSync(path.join(STATIC_DIR, "index.html"), "utf8");
  const files = [];
  const re = /<script\s+src="\/static\/([^"?]+\.js)(?:\?[^"]*)?"/g;
  let m;
  while ((m = re.exec(html)) !== null) files.push(m[1]);
  assert.ok(files.length > 5, "expected to find the app script list in index.html");
  const bundle = files
    .map((f) => "// === " + f + " ===\n" + fs.readFileSync(path.join(STATIC_DIR, f), "utf8"))
    .join("\n");

  const { doc, win, storage } = browserStubs();
  const noop = () => undefined;
  const sandbox = {
    console, URL, URLSearchParams, TextEncoder, TextDecoder, encodeURIComponent, decodeURIComponent,
    setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop,
    requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    document: doc, window: win, localStorage: storage, sessionStorage: storage,
    navigator: win.navigator, location: win.location, matchMedia: win.matchMedia,
    history: { replaceState() {}, pushState() {}, back() {}, forward() {}, go() {}, state: null },
    CustomEvent: function () { return makeNode("#event"); }, Event: function () { return makeNode("#event"); },
    MutationObserver: function () { return { observe() {}, disconnect() {} }; },
    IntersectionObserver: function () { return { observe() {}, disconnect() {}, unobserve() {} }; },
    ResizeObserver: function () { return { observe() {}, disconnect() {}, unobserve() {} }; },
    fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}), text: () => Promise.resolve("") }),
    indexedDB: undefined, // idb.js guards on typeof, so leaving it undefined picks the no-store path
    // The render paths read these at call time; defining them keeps a path from failing for an unrelated
    // reason and masking the bare-name assertion we actually care about.
    getJSON: () => Promise.resolve({}), postJSON: () => Promise.resolve({}), postJSON2: () => Promise.resolve({}),
    appSettings: {}, patchSettings() {}, patchAccount: () => Promise.resolve(), showSettingsStatus() {},
  };
  const ctx = vm.createContext(sandbox);
  // Must not throw: a top-level ReferenceError here means a script references a browser global we didn't
  // stub -- fix the stub, don't let the bundle half-load.
  vm.runInContext(bundle, ctx, { filename: "web-static-bundle.js" });
  return ctx;
}

test("the whole app bundle loads in one shared scope with the browser stubs", () => {
  const ctx = loadBundle();
  // Sanity: the shared scope really is populated.
  assert.equal(vm.runInContext("typeof renderMirrorToggle", ctx), "function");
  assert.equal(vm.runInContext("typeof accountHealthBlock", ctx), "function");
});

test("the Settings helpers exist ONLY under their bento* names in the browser scope", () => {
  const ctx = loadBundle();
  // The bug's shape: these bare names do not exist in the shared scope...
  for (const bare of ["mirrorToggleSetting", "mirrorSelection", "mirrorTristate", "sourceControlReason", "openStateLabel"]) {
    assert.equal(vm.runInContext("typeof " + bare, ctx), "undefined", bare + " must NOT exist as a bare global");
  }
  // ...only the bento* originals do, so browser code must call THOSE.
  for (const real of ["bentoMirrorToggleSetting", "bentoMirrorSelection", "bentoMirrorTristate",
    "bentoSourceControlReason", "bentoOpenStateLabel", "bentoAccountStatus", "bentoSyncedLabel"]) {
    assert.equal(vm.runInContext("typeof " + real, ctx), "function", real + " must exist");
  }
});

test("renderMirrorToggle renders in the real browser scope without a ReferenceError (a2863)", () => {
  const ctx = loadBundle();
  // A Messenger-shaped descriptor so the toggle renders past its `if (!key) return` and exercises all three
  // mirror helpers (mirror_setting + mirror_actions). A bare-name slip throws ReferenceError before it can
  // append anything -- so asserting the anchor actually got the toggle fieldset is the catch.
  const childCount = vm.runInContext(`(function () {
    const anchor = document.createElement("div");
    renderMirrorToggle(
      anchor,
      { id: "messenger", label: "Messenger", mirror_setting: "messenger_mirror", mirror_actions: ["archive", "read"] },
      { address: "fb@example.com", driver: "messenger" },
      document.createElement("div")
    );
    return anchor.children.length;
  })();`, ctx);
  assert.ok(childCount > 0, "renderMirrorToggle appended its fieldset -- it ran without a ReferenceError");
});

test("accountHealthBlock renders in the real browser scope without a ReferenceError (a2863)", () => {
  const ctx = loadBundle();
  // Gather the rendered text from the block built in the real shared scope; a bare-name slip would throw
  // before producing it. Asserting the plain-words status proves the whole path ran.
  const text = vm.runInContext(`(function () {
    const block = accountHealthBlock(
      { id: 7, address: "you@example.com", kind: "gmail" },
      { driver: "gmail", account: "you@example.com", url_key: "https://mail.google.com/mail/u/0/",
        tab_state: "asleep", signed_in: "yes", last_read_at: "", last_stored_at: "",
        open_state: "waiting", open_attempts: 2, last_error: "", quiet: true, queued: 1, held: 0, failed: 0 },
      { id: "gmail", label: "Gmail", recovery: { wake_tries: 1, reattach_only: false, open_tab: true, open_cap: 5 } },
      { compact: false }
    );
    function txt(n) { let s = n.textContent || ""; (n.children || []).forEach(function (c) { s += " " + txt(c); }); return s; }
    return txt(block);
  })();`, ctx);
  assert.match(text, /Tab asleep/);
  assert.match(text, /Wake the tab/);
});
