"use strict";

// The Slack web-API backfill (extension/chrome/slack-api.js) run in a node vm against a fake Slack. What
// it reports as the inbox decides what Bento takes OUT of the inbox, so these cover when it may claim to
// have read everything, and that its diagnostics carry counts only.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../../extension/chrome/slack-api.js"), "utf8");
const plain = (v) => JSON.parse(JSON.stringify(v));

// ``answers[method](params)`` returns a payload or throws an error code; an unlisted method answers ok.
function loadApi(answers) {
  const relayed = [];
  const calls = [];
  const window = {
    location: { search: "?bentosweep=1", host: "app.slack.com" }, // no auto-run on load
    localStorage: { getItem: () => JSON.stringify({ teams: { T0TEAM01: { name: "Example", token: "xoxc-secret" } } }) },
  };
  const chrome = { runtime: { lastError: undefined, sendMessage: (m) => { relayed.push(m); },
    onMessage: { addListener: () => undefined } } };
  const fetch = async (url, opts) => {
    const method = url.replace("/api/", "");
    const params = Object.fromEntries(new URLSearchParams(opts.body));
    calls.push(method);
    let payload;
    try { payload = Object.assign({ ok: true }, answers[method] ? answers[method](params) : {}); }
    catch (e) { payload = { ok: false, error: e.message }; }
    return { ok: true, status: 200, json: async () => payload };
  };
  vm.runInContext(SOURCE, vm.createContext(
    { window, chrome, fetch, console, URLSearchParams, setTimeout: (fn) => setTimeout(fn, 0) }));
  return { api: window.BentoSlackApi, relayed, calls,
    truth: () => plain(relayed.filter((m) => m.type === "BENTO_INBOX_TRUTH")),
    diags: () => plain(relayed.filter((m) => m.type === "BENTO_DIAG").map((m) => m.diag)) };
}

const DM_MATCH = { ts: "1735241234.001200", text: "secret words", user: "U0ALEX",
  channel: { id: "D0ABC123", is_im: true, user: "U0ALEX" } };
const oneMatch = () => ({ messages: { matches: [DM_MATCH], paging: { pages: 1 } } });
const healthy = {
  "auth.test": () => ({ user_id: "U0ME" }),
  "search.messages": oneMatch,
  "users.info": () => ({ user: { name: "alex", profile: { real_name: "Alex Rivera" } } }),
};

test("backfill: a full read is the inbox truth, so it may take conversations out", async () => {
  const slack = loadApi(healthy);
  await slack.api.backfill(null);
  assert.deepEqual(slack.truth(), [{ type: "BENTO_INBOX_TRUTH", source: "slack", account: "T0TEAM01",
    ids: [DM_MATCH.ts], complete: true, removals: true }]);
});

test("backfill: one refused search only adds, so a Slack hiccup can't empty the inbox", async () => {
  const slack = loadApi(Object.assign({}, healthy, {
    "search.messages": (p) => { if (p.query.startsWith("from:me")) throw new Error("internal_error"); return oneMatch(); },
  }));
  await slack.api.backfill(null);
  const [truth] = slack.truth();
  assert.deepEqual([truth.ids, truth.complete, truth.removals], [[DM_MATCH.ts], false, false]);
});

test("backfill: a search cut off at the page cap, or run without Scott's id, only adds too", async () => {
  const endless = loadApi(Object.assign({}, healthy, {
    "search.messages": () => ({ messages: { matches: [DM_MATCH], paging: { pages: 999 } } }) }));
  await endless.api.backfill(null);
  assert.equal(endless.truth()[0].removals, false);
  const nobody = loadApi(Object.assign({}, healthy, { "auth.test": () => { throw new Error("internal_error"); } }));
  await nobody.api.backfill(null);
  assert.equal(nobody.truth()[0].removals, false);
});

test("backfill: a request during a run joins it instead of doubling the calls to Slack", async () => {
  const slack = loadApi(healthy);
  await Promise.all([slack.api.backfill(null), slack.api.backfill(null)]);
  assert.equal(slack.truth().length, 1);
  await slack.api.backfill(null);
  assert.equal(slack.truth().length, 2); // and a later one runs again
});

test("backfill: one diagnostic line per account, counts only -- no id, name, text or token", async () => {
  const slack = loadApi(healthy);
  await slack.api.backfill(null);
  const diags = slack.diags();
  assert.equal(diags.length, 1);
  assert.deepEqual([diags[0].matched, diags[0].type_dm, diags[0].history_read], [1, 1, 1]);
  for (const value of Object.values(diags[0])) assert.ok(["number", "boolean"].includes(typeof value));
  assert.doesNotMatch(JSON.stringify(diags), /D0ABC123|U0ALEX|Alex|secret/);
});

test("knownType: remembers a Grid group DM whose id looks like a channel's", async () => {
  const slack = loadApi(Object.assign({}, healthy, {
    "search.messages": () => ({ messages: { paging: { pages: 1 }, matches: [Object.assign({}, DM_MATCH,
      { channel: { id: "C0GROUP1", is_channel: true, name: "mpdm-alex--me-1" } })] } }) }));
  assert.equal(slack.api.knownType("C0GROUP1"), "");
  await slack.api.backfill(null);
  assert.equal(slack.api.knownType("C0GROUP1"), "mpim");
});
