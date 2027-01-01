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

// What outlives a page: the extension's storage, the browser's locks, and time, which passes only when
// everything is waiting for it, so an hour of Slack takes no time to test.
function browser() {
  const due = [];
  let turning = false;
  const clock = { now: Date.now(), after: (ms, fn) => {
    due.push({ at: clock.now + ms, fn });
    if (turning) return;
    turning = true;
    setImmediate(function turn() {
      due.sort((x, y) => x.at - y.at);
      const next = due.shift();
      clock.now = Math.max(clock.now, next.at);
      next.fn();
      if (due.length) setImmediate(turn);
      else turning = false;
    });
  } };
  return { clock, stored: {}, held: new Set() };
}

// One Slack page. ``answers[method](params)`` returns a payload, throws an error code, or returns HANGS for a
// request that is never answered; an unlisted method answers ok. ``lookback`` is what the worker says the
// account's lookback is, in days. ``o``: ``browser`` to share with another page, ``onLoad`` to let the page
// start by itself, ``timerMs`` the soonest one of its OWN timers fires, ``noWorker`` for one that has gone.
const HANGS = Symbol("never answered");
function loadApi(answers, lookback = 14, o = {}) {
  const shared = o.browser || browser();
  const { clock, stored, held } = shared;
  const relayed = [];
  const calls = [];
  const times = [];
  const queries = [];
  const oldest = [];
  const heard = [];
  let gone = false;
  const after = (ms, fn) => clock.after(ms, () => { if (!gone) fn(); });
  const window = {
    location: { search: o.onLoad ? "" : "?bentosweep=1", host: "app.slack.com" },
    localStorage: { getItem: () => JSON.stringify({ teams: { T0TEAM01: { name: "Example", domain: o.domain, token: "xoxc-secret" } } }) },
    Bento: { bgTick: (ms) => new Promise((resolve) => { if (o.noWorker) resolve(); else after(ms, resolve); }),
      observedAt: (ms) => new Date(typeof ms === "number" ? ms : clock.now).toISOString() },
  };
  let storage;
  const chrome = {
    runtime: { lastError: undefined, sendMessage: (m, reply) => {
      if (m.type === "BENTO_LOOKBACK") reply(lookback);
      else if (!gone) relayed.push(m);
    }, onMessage: { addListener: (fn) => heard.push(fn) } },
    storage: storage = { local: {
      getKeys: async () => Object.keys(stored),
      get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in stored).map((k) => [k, plain(stored[k])])),
      set: async (items) => { if (!gone) Object.assign(stored, plain(items)); },
      remove: async (keys) => { if (!gone) [].concat(keys).forEach((key) => delete stored[key]); },
    } },
  };
  const navigator = { locks: { request: async (name, _options, job) => {
    if (held.has(name)) return job(null);
    held.add(name);
    try { return await job({ name }); } finally { if (!gone) held.delete(name); }
  } } };
  const AbortSignal = { timeout: (ms) => {
    const limit = new AbortController();
    clock.after(ms, () => limit.abort(new Error("timed out")));
    return limit.signal;
  } };
  const fetch = (url, opts) => new Promise((resolve, reject) => {
    const method = url.replace("/api/", "");
    const params = Object.fromEntries(new URLSearchParams(opts.body));
    calls.push(method);
    times.push(clock.now);
    if (method === "search.messages") queries.push(params.query);
    if (method === "conversations.history") oldest.push(Number(params.oldest));
    let payload;
    try { payload = Object.assign({ ok: true }, answers[method] ? answers[method](params) : {}); }
    catch (e) { payload = { ok: false, error: e.message }; }
    if (answers[method] && payload[HANGS]) opts.signal.addEventListener("abort", () => reject(opts.signal.reason));
    else if (!gone) resolve({ ok: !payload.failed, status: payload.failed || 200, headers: { get: () => "30" }, json: async () => payload });
  });
  class PageDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock.now])); }
    static now() { return clock.now; }
  }
  vm.runInContext(SOURCE, vm.createContext({ window, navigator, chrome, fetch, console: Object.assign({}, console, { warn: () => undefined }),
    URLSearchParams, AbortSignal, Date: PageDate, setTimeout: (fn, ms) => after(Math.max(ms, o.timerMs || 0), fn) }));
  const ofType = (type) => plain(relayed.filter((m) => m.type === type));
  return { api: window.BentoSlackApi, storage, relayed, calls, times, queries, oldest, browser: shared,
    hear: (type) => heard.forEach((fn) => fn({ type }, {}, () => undefined)),
    // The page goes away: nothing it was waiting for happens any more, and the browser lets go of its locks.
    leave: () => { gone = true; held.clear(); },
    pass: (ms) => new Promise((resolve) => clock.after(ms, resolve)),
    truth: () => ofType("BENTO_INBOX_TRUTH"),
    rows: () => ofType("BENTO_BATCH").flatMap((m) => m.messages),
    diags: () => ofType("BENTO_DIAG").map((m) => m.diag) };
}
const unanswered = () => ({ [HANGS]: true });

const daysAgo = (seconds) => (Date.now() / 1000 - seconds) / 86400;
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
  await slack.api.backfill();
  const [{ floor, observed_at, ...truth }, ...others] = slack.truth();
  assert.deepEqual(truth, { type: "BENTO_INBOX_TRUTH", source: "slack", account: "T0TEAM01",
    ids: [DM_MATCH.ts], complete: true, removals: true, view: "inbox" });
  assert.match(observed_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/); // the read walk's start (a2985)
  assert.ok(Math.abs(daysAgo(floor) - 14) < 0.01);
  assert.equal(others.length, 0);
});

test("backfill: every search reaches past the account's lookback, and says how far it vouches for", async () => {
  for (const days of [14, 90]) {
    const slack = loadApi(healthy, days);
    await slack.api.backfill();
    assert.ok(slack.queries.length >= 3);
    for (const query of slack.queries) {
      // Slack leaves the "after:" date itself out, and reads it in a zone up to 14 hours from UTC.
      const from = daysAgo(Date.parse(/after:(\S+)$/.exec(query)[1]) / 1000);
      assert.ok(from >= days + 1.6 && from <= days + 3, query);
    }
    const [{ floor, removals }] = slack.truth();
    assert.ok(Math.abs(daysAgo(floor) - days) < 0.01 && removals);
    assert.ok(Math.abs(daysAgo(slack.oldest[0]) - days) < 0.01);
  }
});

test("backfill: 'all mail' searches from before Slack existed", async () => {
  const slack = loadApi(healthy, 0);
  await slack.api.backfill();
  assert.match(slack.queries[0], /^to:me after:2012-12-30$/);
  assert.equal(slack.truth()[0].floor, Date.UTC(2013, 0, 1) / 1000);
});

test("backfill: with the lookback unknown it reads two weeks and only adds", async () => {
  const slack = loadApi(healthy, null);
  await slack.api.backfill();
  const [truth] = slack.truth();
  assert.deepEqual([truth.ids, truth.complete, truth.removals], [[DM_MATCH.ts], false, false]);
});

test("backfill: one refused search only adds, so a Slack hiccup can't empty the inbox", async () => {
  const slack = loadApi(Object.assign({}, healthy, {
    "search.messages": (p) => { if (p.query.startsWith("from:me")) throw new Error("internal_error"); return oneMatch(); },
  }));
  await slack.api.backfill();
  const [truth] = slack.truth();
  assert.deepEqual([truth.ids, truth.complete, truth.removals], [[DM_MATCH.ts], false, false]);
});

test("backfill: a search cut off at the page cap, or run without Scott's id, only adds too", async () => {
  const endless = loadApi(Object.assign({}, healthy, {
    "search.messages": () => ({ messages: { matches: [DM_MATCH], paging: { pages: 999 } } }) }));
  await endless.api.backfill();
  assert.equal(endless.truth()[0].removals, false);
  const nobody = loadApi(Object.assign({}, healthy, { "auth.test": () => { throw new Error("internal_error"); } }));
  await nobody.api.backfill();
  assert.equal(nobody.truth()[0].removals, false);
});

test("backfill: a failure reading his user groups only adds and is asked again; a refusal is taken as none", async () => {
  let groups = () => ({ failed: 500 });
  const slack = loadApi(Object.assign({}, healthy, { "usergroups.list": () => groups() }));
  const read = async () => {
    slack.queries.length = 0;
    await slack.api.backfill();
    return [slack.truth().at(-1).removals, slack.queries.filter((q) => q.includes("<!subteam^S0MINE>")).length];
  };
  assert.deepEqual(await read(), [false, 0]);
  groups = () => ({ usergroups: [{ id: "S0MINE", users: ["U0ME"] }, { id: "S0OTHER", users: ["U0ALEX"] }] });
  assert.deepEqual(await read(), [true, 1]);
  assert.ok(!slack.queries.some((q) => q.includes("S0OTHER")));

  const refused = loadApi(Object.assign({}, healthy, { "usergroups.list": () => { throw new Error("missing_scope"); } }));
  await refused.api.backfill();
  await refused.api.backfill();
  assert.deepEqual(refused.truth().map((t) => t.removals), [true, true]);
  assert.equal(refused.calls.filter((c) => c === "usergroups.list").length, 1);
});

test("backfill: told to slow down, it waits as long as Slack says, asks once more, and the read still counts", async () => {
  let told = false;
  const slack = loadApi(Object.assign({}, healthy, {
    "search.messages": () => { if (told) return oneMatch(); told = true; return { failed: 429 }; } }));
  await slack.api.backfill();
  const first = slack.calls.indexOf("search.messages");
  assert.equal(slack.calls[first + 1], "search.messages");
  assert.ok(slack.times[first + 1] - slack.times[first] >= 30000);
  for (let i = 1; i < slack.times.length; i++) assert.ok(slack.times[i] - slack.times[i - 1] >= 1300, slack.calls[i]);
  assert.equal(slack.truth()[0].removals, true);
});

test("backfill: observed_at is the walk's START, not its end, and rows share the truth's (a2985)", async () => {
  // A 429 makes the walk span >=30s, so its start and end are far apart on the fake clock. The read's
  // observed_at must be the START -- else a slow read would look newer than a user action taken during it.
  let told = false;
  const slack = loadApi(Object.assign({}, healthy, {
    "search.messages": () => { if (told) return oneMatch(); told = true; return { failed: 429 }; } }));
  const started = slack.browser.clock.now;
  await slack.api.backfill();
  const ended = slack.browser.clock.now;
  assert.ok(ended - started >= 30000); // the walk really did take time
  const observed = new Date(started).toISOString();
  assert.equal(slack.truth()[0].observed_at, observed);
  // Every ingest batch of this walk carries the same one start time as the truth does.
  const batches = plain(slack.relayed.filter((m) => m.type === "BENTO_BATCH"));
  assert.ok(batches.length >= 1);
  batches.forEach((b) => assert.equal(b.observed_at, observed));
  assert.notEqual(observed, new Date(ended).toISOString()); // and it is NOT the end
});

test("backfill: a request during a run joins it instead of doubling the calls to Slack", async () => {
  const slack = loadApi(healthy);
  await Promise.all([slack.api.backfill(), slack.api.backfill()]);
  assert.equal(slack.truth().length, 1);
  await slack.api.backfill();
  assert.equal(slack.truth().length, 2); // and a later one runs again
});

test("backfill: one diagnostic line per account, counts only -- no id, name, text or token", async () => {
  const slack = loadApi(healthy);
  await slack.api.backfill();
  const [started, ...diags] = slack.diags();
  assert.deepEqual(started, { slack_backfill_start: 1, resumed: false });
  assert.equal(diags.length, 1);
  assert.deepEqual([diags[0].matched, diags[0].type_dm, diags[0].history_read], [1, 1, 1]);
  for (const value of Object.values(diags[0])) assert.ok(["number", "boolean"].includes(typeof value));
  assert.doesNotMatch(JSON.stringify(diags), /D0ABC123|U0ALEX|Alex|secret/);
});

// Searches where only ``query`` (its first word) finds a message, in a conversation given as ``channel``.
const foundBy = (query, channel) => ({ "search.messages": (p) => ({ messages: { paging: { pages: 1 },
  matches: p.query.startsWith(query) ? [Object.assign({}, DM_MATCH, { channel })] : [] } }) });
const refuse = () => { throw new Error("restricted_action"); };

test("known: remembers a Grid group DM whose id looks like a channel's", async () => {
  const slack = loadApi(Object.assign({}, healthy, foundBy("to:me", { id: "C0GROUP1", is_channel: true, name: "mpdm-alex--me-1" })));
  assert.equal(slack.api.known("C0GROUP1"), null);
  await slack.api.backfill();
  assert.deepEqual(plain(slack.api.known("C0GROUP1")), { type: "mpim", chip: "Group DM" });
});

test("backfill: a conversation Slack won't say the kind of is not filed as a channel, nor taken out of the inbox (a2842)", async () => {
  for (const [id, info] of [["C0GROUP1", refuse], ["C0GROUP1", () => ({ channel: { is_channel: true } })], ["G0OLDPRIV", refuse]]) {
    const slack = loadApi(Object.assign({}, healthy, foundBy("from:me", { id, is_channel: true }), { "conversations.info": info }));
    await slack.api.backfill();
    assert.deepEqual(slack.rows(), []);
    assert.equal(slack.api.known(id), null);
    assert.deepEqual(slack.truth()[0].ids, [DM_MATCH.ts]);
    const diag = slack.diags().find((d) => d.slack_backfill);
    assert.deepEqual([diag.unfiled, diag.type_unsettled], [1, 1]);
  }
});

test("light read: one left unsettled is filed as a group DM once 'to:me' finds it (a2842)", async () => {
  let query = "from:me";
  const slack = loadApi(Object.assign({}, healthy, { "conversations.info": refuse,
    "search.messages": (p) => foundBy(query, { id: "C0GROUP1", is_channel: true })["search.messages"](p) }));
  await slack.api.freshen();
  assert.deepEqual(slack.rows(), []);
  query = "to:me";
  await slack.api.freshen();
  assert.deepEqual(slack.rows().map((r) => [r.source_thread_id, r.chip]), [["C0GROUP1", "Group DM"]]);
});

test("light read: a send to a conversation of no known kind stays listed for the next one (a2842)", async () => {
  const slack = loadApi(Object.assign({}, healthy, { "conversations.info": refuse }));
  noteSent(slack, { account: "T0TEAM01", cid: "C0GROUP1", root: "1735240000.000200", at: slack.browser.clock.now });
  await slack.api.freshen();
  assert.ok(!slack.calls.includes("conversations.replies"));
  assert.equal(Object.keys(slack.browser.stored).filter((key) => key.startsWith("bentoSlackSent")).length, 1);
});

test("settleType: Slack's own answer, asked once and remembered; no answer is no type (a2842)", async () => {
  const kinds = { C0GROUP1: { is_mpim: true, is_channel: true }, G0OLDPRIV: { is_private: true, name: "old-private" }, C0CHAN99: { name: "general" } };
  const slack = loadApi(Object.assign({}, healthy, { "conversations.info": (p) => (kinds[p.channel] ? { channel: kinds[p.channel] } : refuse()) }));
  const types = [];
  for (const cid of [...Object.keys(kinds), "C0GROUP1", "C0NOBODY"]) types.push(await slack.api.settleType(cid));
  assert.deepEqual(types, ["mpim", "channel", "channel", "mpim", ""]);
  assert.equal(slack.calls.length, 4);
  assert.equal(slack.api.known("C0CHAN99").chip, "#general");
  assert.equal(slack.api.known("C0NOBODY"), null);
});

test("backfill: reactions carry whose they are and who reacted, one pill per emoji whatever the skin tone", async () => {
  const names = { U0ALEX: "Alex Rivera", U0ME: "My Self", U0SAM: "Sam Lee" };
  const slack = loadApi(Object.assign({}, healthy, {
    // Distinct real name per user id, so reactor resolution (users.info via nameOf) is exercised.
    "users.info": (p) => ({ user: { name: String(p.user || "").toLowerCase(), profile: { real_name: names[p.user] || "Someone" } } }),
    "conversations.history": () => ({ messages: [{ ts: DM_MATCH.ts, user: "U0ALEX", text: "hi", reactions: [
      { name: "+1", count: 1, users: ["U0ALEX"] }, { name: "+1::skin-tone-3", count: 1, users: ["U0ME"] },
      { name: "eyes", count: 2, users: ["U0ALEX", "U0SAM"] }] }] }),
  }));
  await slack.api.backfill();
  const rows = plain(slack.relayed.filter((m) => m.type === "BENTO_BATCH").flatMap((m) => m.messages));
  const read = rows.find((r) => r.reactions_read);
  // One pill per emoji (skin tone folded), ``mine`` for Scott's own, and ``reactors`` naming who reacted.
  assert.deepEqual(read.reactions, [
    { emoji: ":+1:", count: 2, mine: true, reactors: ["Alex Rivera", "My Self"] },
    { emoji: ":eyes:", count: 2, reactors: ["Alex Rivera", "Sam Lee"] },
  ]);
});

// --- Finishing, however hidden the tab and whatever happens to the page (a2805) ---------------------------

const BUSY = Object.assign({}, healthy, { "search.messages": (p) => ({ messages: { paging: { pages: 1 },
  matches: p.query.startsWith("to:me") ? Array.from({ length: 40 }, (_, i) => ({ ts: `17352412${10 + i}.001200`, text: "hi",
    user: "U0P" + i, channel: { id: "D0CONV" + i, is_im: true, user: "U0P" + i } })) : [] } }) });

test("a hidden tab, whose own timers fire once a minute, reads at full pace and never faster than Slack allows", async () => {
  const slack = loadApi(BUSY, 14, { timerMs: 60000 });
  const began = slack.browser.clock.now;
  await slack.api.backfill();
  assert.ok(slack.calls.length > 80);
  const gaps = slack.times.slice(1).map((at, i) => at - slack.times[i]);
  assert.ok(gaps.every((gap) => gap >= 1300 && gap <= 1400), "gaps " + [Math.min(...gaps), Math.max(...gaps)]);
  const { took_s, requests } = slack.diags().at(-1);
  assert.equal(requests, slack.calls.length);
  assert.ok(took_s > 100 && took_s <= (slack.browser.clock.now - began) / 1000 && took_s < 5 * 60);
  assert.equal(slack.truth()[0].removals, true);
});

test("with the worker gone the page keeps the pace itself, rather than sending Slack a burst", async () => {
  const slack = loadApi(healthy, 14, { noWorker: true });
  await slack.api.backfill();
  assert.ok(slack.times.slice(1).every((at, i) => at - slack.times[i] >= 1300));
});

test("a page load in the middle of a full read: the next page starts it again, once, and finishes it", async () => {
  const first = loadApi(BUSY);
  first.api.backfill();
  await first.pass(20000);
  assert.ok(first.calls.length > 5);
  first.leave();
  assert.deepEqual([first.truth().length, first.browser.stored.bentoSlackHistoryOwed], [0, true]);
  first.browser.stored.bentoSlackBackfillAt = first.browser.clock.now; // started by itself moments ago: no matter
  const next = loadApi(BUSY, 14, { browser: first.browser, onLoad: true });
  await next.pass(15000);
  next.hear("BENTO_SLACK_BACKFILL"); // the alarm asks as well
  const other = loadApi(BUSY, 14, { browser: first.browser, onLoad: true }); // and he opens a second Slack tab
  await next.pass(10 * 60000);
  assert.deepEqual(next.diags().filter((d) => d.slack_backfill_start), [{ slack_backfill_start: 1, resumed: true }]);
  assert.deepEqual([next.truth().length, next.truth()[0].removals], [1, true]);
  assert.deepEqual([other.calls.length, other.truth().length], [0, 0]);
  assert.equal(first.browser.stored.bentoSlackHistoryOwed, undefined);
});

test("a page load after a finished read, not long ago, starts nothing", async () => {
  const slack = loadApi(healthy);
  slack.browser.stored.bentoSlackBackfillAt = slack.browser.clock.now;
  await slack.api.backfill();
  const next = loadApi(healthy, 14, { browser: slack.browser, onLoad: true });
  await next.pass(10 * 60000);
  assert.equal(next.calls.length, 0);
});

test("a request Slack never answers fails the read, which says so, takes nothing out and runs again soon", async () => {
  for (const method of ["team.info", "users.info", "search.messages", "conversations.history"]) {
    let asked = 0;
    const slack = loadApi(Object.assign({}, healthy, {
      [method]: (p) => (asked++ === 0 ? unanswered() : healthy[method] ? healthy[method](p) : {}) }));
    await slack.api.backfill();
    const { took_s, requests, ...failed } = slack.diags().at(-1);
    assert.deepEqual(failed, { slack_backfill: 1, ok: false, timed_out: true }, method);
    assert.ok(took_s >= 30 && requests === slack.calls.length);
    assert.equal(slack.truth().length, 0);
    await slack.pass(3 * 60000);
    assert.equal(slack.diags().at(-1).ok, true, method);
    assert.deepEqual(slack.truth().map((t) => t.removals), [true]);
  }
});

test("a Slack that stays silent is asked three more times, then left for the next alarm", async () => {
  const slack = loadApi(Object.assign({}, healthy, { "search.messages": unanswered }));
  await slack.api.backfill();
  await slack.pass(60 * 60000);
  assert.equal(slack.diags().filter((d) => d.slack_backfill_start).length, 4);
});

// --- The light read -------------------------------------------------------------------------------------

test("light read: the newest page of each search, added to the inbox and never taken out of it", async () => {
  const pages = [];
  const slack = loadApi(Object.assign({}, healthy, { "search.messages": (p) => {
    pages.push([Number(p.count), Number(p.page)]);
    return { messages: { matches: [DM_MATCH], paging: { pages: 9 } } };
  } }));
  await slack.api.freshen();
  assert.deepEqual(pages, [[20, 1], [20, 1], [20, 1]]);
  assert.ok(!slack.calls.includes("conversations.history"));
  assert.deepEqual(slack.rows().map((r) => r.source_message_id), [DM_MATCH.ts]);
  assert.deepEqual(slack.truth().map((t) => [t.ids, t.complete, t.removals]), [[[DM_MATCH.ts], false, false]]);
  assert.equal(slack.browser.stored.bentoSlackHistoryOwed, undefined);
  const asked = slack.calls.length;
  await slack.api.freshen();
  assert.equal(slack.calls.length - asked, 3); // names, people and conversations are known by now
});

test("light read: a DM someone has just written in is read back once, with its files", async () => {
  const ts = (Date.now() / 1000 - 60).toFixed(6);
  const file = { id: "F0FILE1", name: "notes.txt", mimetype: "text/plain", size: 12, mode: "snippet",
    url_private: "https://files.slack.com/files-pri/T0TEAM01-F0FILE1/notes.txt", permalink: "https://example.slack.com/files/U0ALEX/F0FILE1/notes.txt" };
  const slack = loadApi(Object.assign({}, healthy, {
    "search.messages": () => ({ messages: { matches: [{ ...DM_MATCH, ts }], paging: { pages: 1 } } }),
    "conversations.history": () => ({ messages: [{ ts, user: "U0ALEX", text: "", files: [file,
      { id: "F0DOC", name: "Plan", mimetype: "application/vnd.google-apps.document", is_external: true, url_private: "https://docs.google.com/x" },
      { id: "F0GONE", mode: "tombstone" }] }] }),
  }));
  await slack.api.freshen();
  await slack.api.freshen();
  assert.equal(slack.calls.filter((m) => m === "conversations.history").length, 1); // nothing new the second time
  const row = slack.rows().find((r) => r.files.length);
  assert.deepEqual([row.source_thread_id, row.source_message_id], ["D0ABC123", ts]);
  assert.deepEqual(row.files, [
    { id: "F0FILE1", name: "notes.txt", mime: "text/plain", size: 12, link: file.permalink, url: file.url_private },
    { id: "F0DOC", name: "Plan", mime: "application/vnd.google-apps.document", size: 0, link: "", url: "" }]);
});

test("arrived: a message the page has just drawn is read from Slack at once, with its files and sender, and only once (a2922)", async () => {
  const now = Date.now() / 1000;
  const ts = (now - 60).toFixed(6);
  const file = { id: "F0PIC", name: "cat.png", mimetype: "image/png", size: 12, url_private: "https://files.slack.com/files-pri/T0TEAM01-F0PIC/cat.png" };
  const slack = loadApi(Object.assign({}, healthy, {
    "conversations.history": () => ({ messages: [{ ts, user: "U0ALEX", text: "", files: [file] }] }),
  }));
  const place = { cid: "D0ABC123", root: "", dm: true, ts: Number(ts) };
  const reading = slack.api.arrived([{ ...place, ts: now - 90 }, place]);
  assert.equal(slack.api.reading(), true); // so a send doesn't take the page elsewhere meanwhile
  await reading;
  assert.equal(slack.api.reading(), false);
  const [row, ...others] = slack.rows();
  assert.equal(others.length, 0);
  assert.deepEqual([row.source_thread_id, row.source_message_id, row.from_name, row.files[0].name], ["D0ABC123", ts, "Alex Rivera", "cat.png"]);
  await slack.api.arrived([place]);
  await slack.api.arrived([{ ...place, cid: "D0OLD", ts: now - 7200 }]); // history is the full read's
  assert.equal(slack.calls.filter((m) => m === "conversations.history").length, 1);
  assert.ok(!slack.calls.includes("search.messages"));
});

test("arrived: one in a thread is read from that thread, and a group DM's stays in the group DM (a2922)", async () => {
  const ts = (Date.now() / 1000 - 60).toFixed(6);
  const root = (Date.now() / 1000 - 600).toFixed(6);
  const slack = loadApi(Object.assign({}, healthy, {
    "conversations.info": () => ({ channel: { id: "C0GROUP", name: "general", is_channel: true } }), // as a grid says of either
    "conversations.replies": (p) => ({ messages: [{ ts, thread_ts: p.ts, user: "U0ALEX", text: "hi" }] }),
  }));
  await slack.api.arrived([{ cid: "C0GROUP", root, dm: true, ts: Number(ts) }]);
  await slack.api.arrived([{ cid: "C0CHAN", root: ts, dm: false, ts: Number(ts) }]);
  assert.deepEqual(slack.rows().map((r) => [r.source_thread_id, r.chip]), [["C0GROUP", "Group DM"], [ts, "#general"]]);
  assert.ok(!slack.calls.includes("conversations.history"));
});

test("arrived: a reply in a DM's thread keeps the thread it is in, and its first message has none to keep (a2910)", async () => {
  const ts = (Date.now() / 1000 - 60).toFixed(6);
  const root = (Date.now() / 1000 - 600).toFixed(6);
  const slack = loadApi(Object.assign({}, healthy, {
    "conversations.replies": () => ({ messages: [{ ts: root, thread_ts: root, user: "U0ALEX", text: "first" }, { ts, thread_ts: root, user: "U0ALEX", text: "hi" }] }),
  }), 14, { domain: "example" });
  await slack.api.arrived([{ cid: "D0ABC123", root, dm: true, ts: Number(ts) }]);
  assert.deepEqual(slack.rows().map((r) => [r.source_message_id, r.source_thread_id, r.permalink]), [[root, "D0ABC123", ""],
    [ts, "D0ABC123", `https://example.slack.com/archives/D0ABC123/p${ts.replace(".", "")}?thread_ts=${root}&cid=D0ABC123`]]);
});

test("arrived: when Slack won't answer, nothing is filed and the next one is still read (a2922)", async () => {
  let down = true;
  const ts = (Date.now() / 1000 - 60).toFixed(6);
  const slack = loadApi(Object.assign({}, healthy, {
    "conversations.history": () => (down ? unanswered() : { messages: [{ ts, user: "U0ALEX", text: "hi" }] }),
  }));
  const place = { cid: "D0ABC123", root: "", dm: true, ts: Number(ts) };
  await slack.api.arrived([place]);
  assert.deepEqual([slack.rows().length, slack.api.reading()], [0, false]);
  down = false;
  await slack.api.arrived([place]);
  assert.equal(slack.rows().length, 1);
});

// As the worker writes down a send: one entry each.
const noteSent = (slack, sent) => { slack.browser.stored["bentoSlackSent:" + sent.cid + ":" + sent.at] = sent; };

test("light read: a send written down while another is being ticked off is not lost (a2829)", async () => {
  const slack = loadApi(healthy);
  const at = slack.browser.clock.now;
  noteSent(slack, { account: "T0TEAM01", cid: "D0SELF", root: "", at });
  const { local } = slack.storage;
  const { remove } = local;
  // The worker writes the second one down just as the page strikes out the first.
  local.remove = (key) => {
    noteSent(slack, { account: "T0OTHER1", cid: "D0NEXT", root: "", at });
    return remove(key);
  };
  await slack.api.freshen();
  assert.deepEqual(Object.values(slack.browser.stored).map((s) => s.cid), ["D0NEXT"]);
});

test("light read: a conversation just sent to is read back, but only what the searches list goes to the inbox", async () => {
  const mine = { ts: "1735249999.000100", user: "U0ME", text: "sent from Bento" };
  const slack = loadApi(Object.assign({}, healthy, {
    "conversations.history": (p) => ({ messages: p.channel === "D0SELF" ? [mine] : [] }),
    "conversations.replies": (p) => ({ messages: p.ts === "1735240000.000200" ? [{ ...mine, ts: "1735249999.000300" }] : [] }),
    "conversations.info": (p) => ({ channel: p.channel === "D0SELF" ? { is_im: true, user: "U0ME" } : { name: "example" } }),
  }));
  const at = slack.browser.clock.now;
  noteSent(slack, { account: "T0TEAM01", cid: "D0SELF", root: "", at });
  noteSent(slack, { account: "T0TEAM01", cid: "C0CHAN99", root: "1735240000.000200", at });
  noteSent(slack, { account: "T0TEAM01", cid: "D0OLD", root: "", at: at - 2 * 3600000 });
  await slack.api.freshen();
  assert.deepEqual(slack.rows().filter((r) => r.body_text === mine.text).map((r) => [r.source_thread_id, r.source_message_id, r.from_address]),
    [["D0SELF", mine.ts, "self"], ["1735240000.000200", "1735249999.000300", "self"]]);
  assert.deepEqual(slack.truth()[0].ids, [DM_MATCH.ts]);
  assert.deepEqual(Object.keys(slack.browser.stored).filter((key) => key.startsWith("bentoSlackSent")), []);
  const [diag] = slack.diags();
  assert.deepEqual([diag.slack_light, diag.ok, diag.sent_read], [1, true, 2]);
  assert.doesNotMatch(JSON.stringify(diag), /D0SELF|C0CHAN99|U0ME|sent from/);
});

test("light read: one that a page load cuts off after a send is made by the next page", async () => {
  const slack = loadApi(healthy, 14);
  noteSent(slack, { account: "T0TEAM01", cid: "D0SELF", root: "", at: slack.browser.clock.now });
  slack.browser.stored.bentoSlackBackfillAt = slack.browser.clock.now;
  slack.hear("BENTO_SLACK_LIGHT");
  await slack.pass(1000);
  slack.leave();
  const next = loadApi(healthy, 14, { browser: slack.browser, onLoad: true });
  await next.pass(60000);
  assert.equal(next.diags().find((d) => d.slack_light).sent_read, 1);
});

test("light read: during a full one it gets its turn, and the two together keep one pace", async () => {
  const slack = loadApi(BUSY);
  const full = slack.api.backfill();
  await slack.pass(5000);
  const light = slack.api.freshen();
  let fullDone = false;
  full.then(() => { fullDone = true; });
  await light;
  assert.equal(fullDone, false);
  await full;
  assert.ok(slack.times.slice(1).every((at, i) => at - slack.times[i] >= 1300));
  assert.deepEqual(slack.truth().map((t) => t.removals), [false, true]);
});

test("light read: a send that comes during one is followed by another; a stalled one says so and takes no blame for names", async () => {
  let silent = true;
  const slack = loadApi(Object.assign({}, healthy, { "users.info": () => (silent ? unanswered() : healthy["users.info"]()) }));
  const both = [slack.api.freshen(), slack.api.freshen()];
  await slack.pass(20000);
  silent = false;
  await Promise.all(both);
  assert.deepEqual(slack.diags().map((d) => [d.ok, d.timed_out === true]), [[false, true], [true, false]]);
  assert.deepEqual(slack.rows().map((r) => r.from_name), ["Alex Rivera"]);
});

test("the page says it is reading for as long as a full or light read lasts, however it ends (a2805)", async () => {
  for (const read of ["backfill", "freshen"]) {
    for (const answers of [healthy, Object.assign({}, healthy, { "auth.test": () => { throw new Error("internal_error"); } })]) {
      const slack = loadApi(answers);
      assert.equal(slack.api.reading(), false);
      const done = slack.api[read]();
      assert.equal(slack.api.reading(), true, read);
      await done;
      assert.equal(slack.api.reading(), false, read);
    }
  }
});

// --- Platform phrase search (a2865 B9) -------------------------------------------------------
// BentoSlackApi.search(query, account) runs the account's OWN Slack search for the EXACT phrase and hands the
// matches back as ingest rows -- how Bento reaches messages older than the backfill window. Read-only, scoped
// to the account, and it never ingests inline (the worker takes the returned rows and posts them as a batch).

test("search: an exact phrase comes back as ingest rows, quoted so Slack matches it exactly", async () => {
  const slack = loadApi(healthy);
  const res = await slack.api.search("secret words", "T0TEAM01");
  assert.deepEqual(plain(res.rows).map((r) => r.source_message_id), [DM_MATCH.ts]);
  assert.equal(res.truncated, false);
  assert.deepEqual(slack.queries, ['"secret words"']); // the phrase, quoted; no in:/to: scoping added
  // A search is not a backfill: it reports nothing and ingests nothing itself -- the worker posts the rows.
  assert.equal(slack.rows().length, 0);
  assert.equal(slack.truth().length, 0);
});

test("search: embedded quotes are stripped before the phrase is quoted", async () => {
  const slack = loadApi(healthy);
  await slack.api.search('say "hi" now', "T0TEAM01");
  assert.deepEqual(slack.queries, ['"say hi now"']);
});

test("search: an empty or whitespace phrase does nothing and touches no Slack API", async () => {
  for (const q of ["", "   ", '""']) {
    const slack = loadApi(healthy);
    const res = await slack.api.search(q, "T0TEAM01");
    assert.deepEqual(plain(res), { rows: [], truncated: false });
    assert.equal(slack.calls.length, 0);
  }
});

test("search: a different account's workspace is never searched (scoped to this tab's account)", async () => {
  const slack = loadApi(healthy);
  const res = await slack.api.search("secret words", "E0OTHERORG");
  assert.deepEqual(plain(res), { rows: [], truncated: false });
  assert.equal(slack.queries.length, 0); // the one signed-in workspace is not this account, so no search runs
});

test("search: a refused search says the results are capped, not a clean no-match", async () => {
  const slack = loadApi(Object.assign({}, healthy, { "search.messages": () => { throw new Error("ratelimited"); } }));
  const res = await slack.api.search("secret words", "T0TEAM01");
  assert.deepEqual(plain(res.rows), []);
  assert.equal(res.truncated, true);
});

// ---- Native archive (a2870): close a DM/group DM, open on unarchive, never close a channel ----------

test("setConversationOpen: a DM archive asks conversations.info, then conversations.close", async () => {
  const slack = loadApi({ "conversations.info": (p) => ({ channel: { id: p.channel, is_im: true } }) });
  const r = await slack.api.setConversationOpen("D0ABC123", false);
  assert.deepEqual(plain(r), { ok: true, type: "dm" });
  assert.ok(slack.calls.includes("conversations.info"));
  assert.ok(slack.calls.includes("conversations.close"));
  assert.ok(!slack.calls.includes("conversations.open"));
});

test("setConversationOpen: a group DM (C-prefixed on Grid) is closed by its mpim type", async () => {
  const slack = loadApi({ "conversations.info": (p) => ({ channel: { id: p.channel, is_mpim: true } }) });
  const r = await slack.api.setConversationOpen("C0GROUP1", false);
  assert.deepEqual(plain(r), { ok: true, type: "mpim" });
  assert.ok(slack.calls.includes("conversations.close"));
});

test("setConversationOpen: unarchive reopens with conversations.open, not close", async () => {
  const slack = loadApi({ "conversations.info": (p) => ({ channel: { id: p.channel, is_im: true } }) });
  const r = await slack.api.setConversationOpen("D0ABC123", true);
  assert.deepEqual(plain(r), { ok: true, type: "dm" });
  assert.ok(slack.calls.includes("conversations.open"));
  assert.ok(!slack.calls.includes("conversations.close"));
});

test("setConversationOpen: a CHANNEL is NEVER closed", async () => {
  const slack = loadApi({ "conversations.info": (p) => ({ channel: { id: p.channel, name: "general", is_channel: true } }) });
  const r = await slack.api.setConversationOpen("C0CHAN99", false);
  assert.deepEqual(plain(r), { ok: false, reason: "channel" });
  assert.ok(slack.calls.includes("conversations.info"));
  assert.ok(!slack.calls.includes("conversations.close"));
  assert.ok(!slack.calls.includes("conversations.open"));
});

// ---- A new message to someone he never wrote to (a2941) ---------------------------------------------

const soon = () => Date.now() + 15000;

test("findPeople: Slack's people search, in its order, with a title or else the handle to tell namesakes apart", async () => {
  const asked = [];
  const slack = loadApi({ "search.modules.people": (p) => { asked.push([p.module, p.query]); return { items: [
    { id: "U0DEE", username: "ddunn", profile: { real_name: "Dee Dunn", title: "Baker", email: "dee@example.com" } },
    { id: "U0OTHER", username: "dee2", profile: { real_name: "Dee Dunn", title: "" } }] }; } });
  const got = await slack.api.findPeople({ account: "T0TEAM01", name: "Dee", deadline: soon() });
  assert.deepEqual(plain(got), { people: [{ id: "U0DEE", name: "Dee Dunn", headline: "Baker", connected: true },
    { id: "U0OTHER", name: "Dee Dunn", headline: "@dee2", connected: true }] });
  assert.deepEqual(asked, [["people", "Dee"]]);
  const refused = loadApi({ "search.modules.people": () => { throw new Error("team_is_restricted"); } });
  await assert.rejects(refused.api.findPeople({ account: "T0TEAM01", name: "Dee", deadline: soon() }), /team_is_restricted/);
});

test("openDm: opens the DM with that very person, and takes no other conversation for it", async () => {
  const asked = [];
  const open = (channel) => loadApi({ "conversations.open": (p) => { asked.push(p.users); return { channel }; } })
    .api.openDm({ account: "T0TEAM01", user: "U0DEE", deadline: soon() });
  assert.deepEqual(plain(await open({ id: "D0NEW01", is_im: true, user: "U0DEE" })), { cid: "D0NEW01" });
  assert.deepEqual(asked, ["U0DEE"]);
  for (const other of [{ id: "D0NEW01", is_im: true, user: "U0OTHER" }, { id: "D0NEW01", user: "U0DEE" }, { id: "C0CHAN99", is_im: true, user: "U0DEE" }, undefined]) {
    await assert.rejects(open(other), /with the person you picked/);
  }
});

test("the wrapper still refuses any other write", async () => {
  const slack = loadApi({});
  await assert.rejects(
    slack.api.call("chat.postMessage", "xoxc-secret", { channel: "D0ABC123", text: "hi" }),
    /refused non-allowlisted/,
  );
  assert.ok(!slack.calls.includes("chat.postMessage"));
});

test("hasDraft: finds Scott's unsent draft by its conversation, or by its thread (a2904)", async () => {
  const drafts = [
    { destinations: [{ channel_id: "D0GONE01" }], is_deleted: true },
    { destinations: [{ channel_id: "D0SENT01" }], is_sent: true },
    { destinations: [{ channel_id: "D0ABC123" }] },
    { destinations: [{ channel_id: "C0CHAN99", thread_ts: "1735241234.001200" }] },
  ];
  const { api } = loadApi({ "drafts.list": () => ({ drafts }) });
  const asked = [["D0ABC123", ""], ["C0CHAN99", "1735241234.001200"], ["C0CHAN99", ""], ["D0GONE01", ""], ["D0SENT01", ""]];
  const found = [];
  for (const [cid, root] of asked) found.push(await api.hasDraft(cid, root));
  assert.deepEqual(found, [true, true, false, false, false]);
});

test("hasDraft: a send's question goes ahead of a read under way, and doesn't wait for its pace (a2955)", async () => {
  const slack = loadApi(healthy);
  const read = slack.api.backfill();
  await slack.pass(2000); // in the thick of it
  const before = slack.browser.clock.now;
  await slack.api.hasDraft("D0ABC123", "1735241234.001200");
  assert.equal(slack.times[slack.calls.indexOf("drafts.list")], before);
  await read;
});

test("hasDraft: an answer it can't be sure of is never taken for no draft (a2904)", async () => {
  const other = { destinations: [{ channel_id: "D0OTHER1" }] };
  for (const answer of [
    () => { throw new Error("unknown_method"); },
    () => ({}),
    () => ({ drafts: [other], has_more: true }),
    () => ({ drafts: [{}] }),
    () => ({ drafts: [{ destinations: [{ user_ids: ["U0ALEX"] }] }] }),
  ]) assert.equal(await loadApi({ "drafts.list": answer }).api.hasDraft("D0ABC123", ""), null);
  const found = { drafts: [{}, { destinations: [{ channel_id: "D0ABC123" }] }], has_more: true };
  assert.equal(await loadApi({ "drafts.list": () => found }).api.hasDraft("D0ABC123", ""), true);
});

// ---- Reactions (a2903): put on and taken off through Slack's own API -------------------------------------

const DM_AT = { channel: "D0ABC123", timestamp: "1735241234.001200" };
const WANT = { account: "T0TEAM01", cid: DM_AT.channel, ts: DM_AT.timestamp, name: "tada", remove: false, replaces: [] };
// Slack keeping one message's reactions: name -> who. ``log`` is what it was asked to change, in order.
function reactingSlack(has = {}, more = {}) {
  const log = [];
  const on = (name) => (has[name] = has[name] || []);
  const slack = loadApi({
    "auth.test": () => ({ user_id: "U0ME" }),
    "reactions.add": (p) => {
      assert.deepEqual({ channel: p.channel, timestamp: p.timestamp }, DM_AT);
      log.push("+" + p.name);
      if (on(p.name).includes("U0ME")) throw new Error("already_reacted");
      on(p.name).push("U0ME");
    },
    "reactions.remove": (p) => {
      log.push("-" + p.name);
      if (!on(p.name).includes("U0ME")) throw new Error("no_reaction");
      has[p.name] = has[p.name].filter((u) => u !== "U0ME");
    },
    "reactions.get": () => ({ message: { reactions: Object.keys(has).filter((n) => has[n].length)
      .map((name) => ({ name, users: has[name], count: has[name].length })) } }),
    ...more,
  });
  const mine = () => Object.keys(has).filter((n) => has[n].includes("U0ME"));
  return { slack, log, mine };
}

test("react: a change puts the new one on, then takes the old one off", async () => {
  const { slack, log, mine } = reactingSlack({ "+1": ["U0ALEX", "U0ME"] });
  await slack.api.react({ ...WANT, replaces: ["+1"] });
  assert.deepEqual(log, ["+tada", "-+1"]);
  assert.deepEqual(mine(), ["tada"]);
});

test("react: asking twice changes nothing, and a removal leaves everyone else's", async () => {
  const { slack, mine } = reactingSlack({ tada: ["U0ME"], eyes: ["U0ALEX"] });
  await slack.api.react({ ...WANT, replaces: ["eyes"] });
  assert.deepEqual(mine(), ["tada"]);
  await slack.api.react({ ...WANT, remove: true });
  await slack.api.react({ ...WANT, remove: true });
  assert.deepEqual(mine(), []);
});

test("react: his old one is found whatever its skin tone", async () => {
  const { slack, mine } = reactingSlack({ "+1::skin-tone-3": ["U0ME"], "+1::skin-tone-5": ["U0ALEX"] });
  await slack.api.react({ ...WANT, replaces: ["+1"] });
  assert.deepEqual(mine(), ["tada"]);
});

test("react: when Slack refuses the new one he keeps the old one", async () => {
  const { slack, log, mine } = reactingSlack({ "+1": ["U0ME"] }, { "reactions.add": () => { throw new Error("too_many_reactions"); } });
  await assert.rejects(slack.api.react({ ...WANT, replaces: ["+1"] }), (e) => e.refused === true && e.code === "too_many_reactions");
  assert.deepEqual([log, mine()], [[], ["+1"]]);
});

test("react: a change of mind lands after what it changes, and the next still goes after a failure", async () => {
  const { slack, mine } = reactingSlack();
  const first = slack.api.react({ ...WANT, name: "+1" });
  const late = slack.api.react({ ...WANT, name: "eyes", deadline: 1 }); // the worker has stopped listening
  const last = slack.api.react({ ...WANT, replaces: ["+1"] });
  await first;
  await assert.rejects(late, /too slow/);
  await last;
  assert.deepEqual(mine(), ["tada"]);
});

test("react: in the middle of a full read it goes at once, and the read still counts", async () => {
  const { slack, mine } = reactingSlack({}, { "search.messages": oneMatch, "users.info": healthy["users.info"] });
  const read = slack.api.backfill();
  await slack.pass(2000);
  const began = slack.browser.clock.now;
  await slack.api.react(WANT);
  assert.ok(slack.browser.clock.now - began < 1000, "waited " + (slack.browser.clock.now - began) + " ms");
  assert.deepEqual(mine(), ["tada"]);
  await read;
  assert.equal(slack.truth()[0].complete, true);
});

test("react: told to slow down, it says so at once instead of waiting", async () => {
  const { slack } = reactingSlack({}, { "reactions.add": () => ({ failed: 429 }) });
  await assert.rejects(slack.api.react(WANT), (e) => /slow down/.test(e.message) && !e.refused);
  assert.deepEqual(slack.calls.filter((m) => m === "reactions.add").length, 1);
});

// ---- Read marks (a2908): Slack's own mark moved, through its own API -------------------------------------

const MARK = { account: "T0TEAM01", cid: "D0ABC123" };
// Slack keeping one conversation: its messages' times, newest first, and how far he has read.
function markingSlack(times, more = {}) {
  const at = { read: "", asked: [] };
  const slack = loadApi({
    "conversations.history": (p) => ({ messages: times.slice(0, Number(p.limit)).map((ts) => ({ ts })) }),
    "conversations.mark": (p) => { at.asked.push([p.channel, p.ts]); at.read = p.ts; },
    "conversations.info": () => ({ channel: { id: "D0ABC123", is_im: true, last_read: at.read } }),
    ...more,
  });
  return { slack, at };
}

test("mark: read is up to the newest message, unread up to the one before it (a2908)", async () => {
  const { slack, at } = markingSlack(["1735241234.001200", "1735241200.000100", "1735241100.000100"]);
  await slack.api.mark({ ...MARK, read: false });
  await slack.api.mark({ ...MARK, read: true });
  assert.deepEqual(at.asked, [["D0ABC123", "1735241200.000100"], ["D0ABC123", "1735241234.001200"]]);
});

test("mark: a conversation's only message is unread from just before it; an empty one has nothing to mark", async () => {
  for (const [times, asked] of [[["1735241234.001200"], [["D0ABC123", "1735241233.000000"]]], [[], []]]) {
    const { slack, at } = markingSlack(times);
    await slack.api.mark({ ...MARK, read: false });
    assert.deepEqual(at.asked, asked);
  }
});

test("mark: a mark that didn't stay where it was put is not called done; Slack not saying is taken at its word", async () => {
  const stuck = (read) => markingSlack(["1735241234.001200", "1735241200.000100"],
    { "conversations.info": () => ({ channel: read ? { last_read: read } : {} }) }).slack.api;
  await assert.rejects(stuck("1735241234.001200").mark({ ...MARK, read: false }), (e) => e.refused && /still shows it read/.test(e.message));
  await assert.rejects(stuck("1735241200.000100").mark({ ...MARK, read: true }), (e) => e.refused && /still shows it unread/.test(e.message));
  await stuck("1735241234.001900").mark({ ...MARK, read: true }); // a newer one read since
  await stuck("").mark({ ...MARK, read: false });
});

test("mark: in the middle of a full read it goes at once; past its deadline, or told to slow down, it changes nothing", async () => {
  const { slack, at } = markingSlack(["1735241234.001200", "1735241200.000100"], { "search.messages": oneMatch, "users.info": healthy["users.info"] });
  const read = slack.api.backfill();
  await slack.pass(2000);
  const began = slack.browser.clock.now;
  await slack.api.mark({ ...MARK, read: false });
  assert.ok(slack.browser.clock.now - began < 1000, "waited " + (slack.browser.clock.now - began) + " ms");
  await read;
  await assert.rejects(slack.api.mark({ ...MARK, read: true, deadline: 1 }), /too slow/);
  await assert.rejects(slack.api.setConversationOpen(MARK.cid, false, 1), /too slow/);
  assert.equal(at.asked.length, 1);
  const hurried = markingSlack(["1735241234.001200"], { "conversations.mark": () => ({ failed: 429 }) });
  await assert.rejects(hurried.slack.api.mark({ ...MARK, read: true }), (e) => /slow down/.test(e.message) && !e.refused);
});
