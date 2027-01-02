"use strict";

// The start-up search guard (a2871 follow-up): a phrase search fired before startup has read the enabled
// accounts (/api/accounts, loadAccountPrefs) and the source declarations (/api/sources, loadSourceDeclarations)
// must WAIT for both, retry a failed accounts read, and drop a search superseded while it waited -- rather than
// compute an empty submit set and silently search nothing. Driven DOM-free by loading the app's classic scripts
// into a VM (as loadStrip/loadInbox in app.test.js do) and calling startPlatformSearch / loadSourceDeclarations
// directly, with bentoRunPlatformSearch stubbed to record what, if anything, gets submitted.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadStartup() {
  const STATIC = path.join(__dirname, "..", "..", "web", "static");
  const src = ["app.js", "app-state.js", "app-helpers.js", "app-inbox.js"]
    .map((f) => fs.readFileSync(path.join(STATIC, f), "utf8"))
    .join("\n")
    // app-leftpane (loadAccountPrefs) isn't loaded here; declare a default so the reference resolves, each test overrides it.
    + "\nvar loadAccountPrefs = async function () {};"
    + "\nglobalThis.__startup = {"
    + "  init: function () { applyCurrentView = function () {}; globalThis.__calls = [];"
    + "    bentoRunPlatformSearch = function (o) { __calls.push(o); }; },"
    + "  calls: function () { return __calls; },"
    + "  setAccounts: function (a) { enabledAccounts = a; },"
    + "  setAccountsReadOk: function (b) { accountsReadOk = b; },"
    + "  setSources: function (s) { BENTO_SOURCES = s; },"
    + "  setCachedSources: function (s) { uiState.sources = s; },"
    + "  setLoadSeq: function (n) { loadSeq = n; },"
    + "  setLoadAccountPrefs: function (fn) { loadAccountPrefs = fn; },"
    + "  setGetJSON: function (fn) { getJSON = fn; },"
    + "  settleAccounts: function () { accountsReadGate.settle(); },"
    + "  settleSources: function () { sourcesReadGate.settle(); },"
    + "  start: function (q, seq) { return startPlatformSearch(q, seq); },"
    + "  loadSources: function () { return loadSourceDeclarations(); },"
    + "  sources: function () { return BENTO_SOURCES; },"
    + "};";
  const nothing = () => undefined;
  const mk = (tag) => ({
    tagName: tag, className: "", textContent: "", children: [], attrs: {},
    classList: { add: nothing, remove: nothing, toggle: nothing, contains: () => false },
    appendChild(c) { this.children.push(c); return c; },
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener: nothing, querySelector: () => mk("div"), querySelectorAll: () => [],
  });
  const matchMedia = () => ({ matches: false, addEventListener: nothing, addListener: nothing });
  const ctx = {
    console, encodeURIComponent, Date, Promise, setTimeout,
    localStorage: { getItem: () => null, setItem: nothing },
    matchMedia,
    document: {
      createElement: mk, documentElement: { classList: { toggle: nothing } },
      querySelector: () => null, getElementById: () => mk("div"),
      body: { appendChild: nothing }, addEventListener: nothing,
    },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: "app-startup-bundle.js" });
  ctx.__startup.init();
  return ctx.__startup;
}

const SLACK = { address: "slack", kind: "slack", enabled: true };
const SOURCES = { slack: { id: "slack", label: "Slack", search: true } };

test("startPlatformSearch retries a failed first accounts read, then submits with the retry's accounts (r5122067110)", async () => {
  const h = loadStartup();
  h.setSources(SOURCES);
  h.setAccounts([]);           // the first /api/accounts read failed: no enabled accounts cached
  h.setAccountsReadOk(false);  // ...and it was not a good read
  h.setLoadSeq(1);
  h.setLoadAccountPrefs(async () => { h.setAccounts([SLACK]); h.setAccountsReadOk(true); }); // the retry succeeds
  h.settleAccounts();
  h.settleSources();
  await h.start("hi", 1);
  assert.equal(h.calls().length, 1, "the platform search is submitted after the retry");
  assert.deepEqual(h.calls()[0].submitted, [SLACK], "it uses the accounts the retry returned");
});

test("startPlatformSearch submits nothing, and does not throw, when the retry also fails (r5122067110, other branch)", async () => {
  const h = loadStartup();
  h.setSources(SOURCES);
  h.setAccounts([]);
  h.setAccountsReadOk(false);
  h.setLoadSeq(1);
  h.setLoadAccountPrefs(async () => {}); // the retry fails too: still no accounts, still not ok
  h.settleAccounts();
  h.settleSources();
  await h.start("hi", 1);
  assert.equal(h.calls().length, 0, "no platform search is submitted with no searchable account");
});

test("startPlatformSearch drops a search superseded while it waited for the reads (r5122067113)", async () => {
  const h = loadStartup();
  h.setSources(SOURCES);
  h.setAccounts([SLACK]);
  h.setAccountsReadOk(true);
  h.setLoadSeq(1);
  const started = h.start("hi", 1); // awaits the two gates, which are not settled yet
  h.setLoadSeq(2);                  // a newer search (or clearSearch) took over while it waited
  h.settleAccounts();
  h.settleSources();
  await started;
  assert.equal(h.calls().length, 0, "the stale search is never submitted");
});

test("loadSourceDeclarations keeps the cached declarations and a waiting search proceeds when /api/sources fails (r5122067112)", async () => {
  const h = loadStartup();
  h.setCachedSources(SOURCES);                              // a per-device cache of the declarations exists
  h.setGetJSON(async () => { throw new Error("offline"); }); // the fresh /api/sources read fails
  await h.loadSources();                                    // must keep the seed AND open the gate despite the failure
  assert.deepEqual(h.sources(), SOURCES, "the cached declarations stand as the fallback");
  // A search waiting on the declarations now goes ahead on that fallback. If the gate never opened (the settle
  // line removed), this await never resolves and the test fails.
  h.setAccounts([SLACK]);
  h.setAccountsReadOk(true);
  h.setLoadSeq(1);
  h.settleAccounts();
  await h.start("hi", 1);
  assert.equal(h.calls().length, 1, "the waiting search proceeds on the cached declarations");
});
