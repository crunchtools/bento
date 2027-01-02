"use strict";

// The worker's half of a LinkedIn job: which tab, taking it to the conversation and back, waiting while it is in
// use, and what Bento is told. The page's half is linkedin-page.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "../../extension/chrome");
const THREADS = "https://www.linkedin.com/messaging/thread/";

const GONE = "the page loaded again and ended the script";

// A worker with one LinkedIn tab (or none, or ``tabs``), a queue on the server, and a clock that jumps over every wait.
// A tab's own ``look`` answers BENTO_LI_LOOK, null when it is silent, and its ``walk`` answers BENTO_LI_WALK.
// ``platformTabs`` are open tabs for the fixed chat sources OTHER than LinkedIn (messenger, messages), each
// ``{ match, id, url, searchReply }``: ``match`` is the driver's tab-query pattern, ``searchReply`` is what its
// tab answers BENTO_SEARCH with -- an object, or null for a tab that never answers (its search times out).
function loadWorker({ tab = { id: 7, url: THREADS + "2-home==/" }, tabs = tab ? [tab] : [], busy = () => "", run = () => ({ ok: true }), sends = [], actions = [], people = [], searches = {}, search = null, platformTabs = [] }) {
  const heard = (m, id) => typing.forEach((fn) => fn(m, { tab: { id } }, noop));
  const log = { walks: [], looks: [], visited: [], jobs: [], reports: [], searched: [], fetched: [], diags: [] };
  let now = 1e12;
  const noop = () => undefined;
  const listener = { addListener: noop };
  const updated = new Set();
  const typing = [];
  const answers = {
    BENTO_LI_LOOK: (m, tab) => {
      log.looks.push({ tab: tab.id, wanted: !!m.wanted });
      const said = tab.look ? tab.look(now, m) : {};
      return said && { open: (tab.url.match(/thread\/([^/]+)/) || [])[1] || "", busy: busy(now), walking: false, front: false, ...said };
    },
    BENTO_LI_WALK: (m, tab) => { log.walks.push({ tab: tab.id, late: now > m.before, cid: m.cid, at: tab.url }); return tab.walk ? tab.walk(now) : { started: true }; },
    BENTO_WHOAMI: () => ({}),
    BENTO_SEARCH: (m, tab) => { log.searched.push(tab.id); return tab && "searchReply" in tab ? tab.searchReply : (search ? search(tab) : null); },
    BENTO_LI_RUN: (m, tab) => { log.jobs.push({ tab: tab.id, at: tab.url, job: m.job }); return run(m.job, tab, () => typing.forEach((fn) => fn({ type: "BENTO_LI_TYPING", id: m.job.draft.id }, {}, noop))); }
  };
  const chrome = {
    runtime: { onMessage: { addListener: (fn) => typing.push(fn) }, onInstalled: listener, lastError: undefined, reload: noop },
    alarms: { get: noop, create: noop, onAlarm: listener }, action: { onClicked: listener },
    storage: { local: { get: noop, set: async () => undefined } },
    tabs: {
      query: (filter, callback) => {
        const source = filter.url === "https://www.linkedin.com/messaging/*" ? tabs : platformTabs.filter((t) => t.match === filter.url);
        const found = source.map((t) => ({ ...t }));
        if (callback) callback(found);
        return Promise.resolve(found);
      },
      get: (id, callback) => callback({ ...[...tabs, ...platformTabs].find((t) => t.id === id) }),
      sendMessage: (id, m, callback) => {
        const reply = answers[m.type] && answers[m.type](m, [...tabs, ...platformTabs].find((t) => t.id === id));
        if (reply === GONE) chrome.runtime.lastError = { message: "The message port closed before a response was received." };
        if (reply !== null) callback(reply === GONE ? undefined : reply);
        chrome.runtime.lastError = undefined;
      },
      update: (id, change, callback) => {
        tabs.find((t) => t.id === id).url = change.url;
        log.visited.push(change.url);
        callback();
        updated.forEach((fn) => fn(id, { status: "complete" }));
      },
      onUpdated: { addListener: (fn) => updated.add(fn), removeListener: (fn) => updated.delete(fn) }, reload: noop, remove: noop
    }
  };
  const fetch = async (url, init) => {
    const at = url.replace(/^.*\/api\//, "").replace(/[?&]v=[^&]*/, "");
    log.fetched.push(at);
    if (init && init.method === "POST") log[at === "diag" ? "diags" : "reports"].push(JSON.parse(init.body));
    const body = /^sends\/pending-accounts/.test(at) ? { accounts: sends.length ? ["linkedin"] : [] } : /^sends\/pending/.test(at) ? { sends }
      : /^actions\/pending-accounts/.test(at) ? { accounts: actions.length ? ["linkedin"] : [] } : /^actions\/pending/.test(at) ? { actions }
      : /^people\/pending/.test(at) ? { searches: people }
      : /^search\/pending-accounts/.test(at) ? { accounts: Object.keys(searches) }
      : /^search\/pending/.test(at) ? { searches: (searches[new URLSearchParams(at.split("?")[1]).get("account")] || []).map((query) => ({ query })) } : {};
    return { ok: true, status: 200, json: async () => body };
  };
  class FakeDate extends Date { static now() { return now; } }
  const context = vm.createContext({ chrome, fetch, URL, URLSearchParams, Date: FakeDate, console: { ...console, warn: noop }, clearTimeout,
    setTimeout: (fn, ms) => setTimeout(() => { now += ms; fn(); }, ms >= 30000 ? 400 : 1) });
  context.importScripts = (name) => vm.runInContext(fs.readFileSync(path.join(EXT, name), "utf8"), context, { filename: name });
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), context, { filename: "background.js" });
  return { log, visit: (id, cid) => heard({ type: "BENTO_LI_VISIT", cid }, id), drainSends: () => context.drainSends(), drainActions: () => context.drainActions(), drainPeople: () => context.drainPeople(), drainSearches: () => context.drainSearches(), poke: () => context.requestScrape(false) };
}

const results = (log) => log.reports.flatMap((r) => r.results).map((r) => ({ ...r }));
const draft = { id: 3, thread_id: "linkedin:2-ann==", to: "", body: "Hi" };

test("a send opens its conversation in the tab he has, then puts the tab back", async () => {
  const worker = loadWorker({ sends: [draft] });
  await worker.drainSends();
  assert.deepEqual(worker.log.jobs.map((j) => [j.at, j.job.draft.body]), [[THREADS + "2-ann==/", "Hi"]]);
  assert.deepEqual(worker.log.visited, [THREADS + "2-ann==/", THREADS + "2-home==/"]);
  assert.deepEqual(results(worker.log).map((r) => [r.id, r.ok]), [[3, true]]);
});

test("the conversation already open isn't loaded again, and a message to nobody in particular is refused", async () => {
  const worker = loadWorker({ tab: { id: 7, url: THREADS + "2-ann==/" }, sends: [draft, { ...draft, id: 4, thread_id: "", to: "Dee Dunn" }] });
  await worker.drainSends();
  assert.deepEqual([worker.log.jobs.length, worker.log.visited.length], [1, 0]);
  assert.deepEqual(results(worker.log).map((r) => [r.id, r.ok]), [[3, true], [4, false]]);
});

test("a reaction in a conversation begun after the tab loaded is reloaded so it can be applied (a3040)", async () => {
  // The tab IS at the conversation's thread URL, but the conversation began after the page loaded and the page
  // never fetched its messages, so linkedin-content.js can't recognise it: its LOOK reports shown:false. Before the
  // fix the worker saw open===cid and refused to reload (moved stayed false), so the reaction was held forever
  // ("waiting for the conversation to open in LinkedIn"). The fix reloads the tab; the page refetches, the
  // conversation is recognised (shown flips true), and the reaction goes on.
  let reloaded = false; // the page can show the conversation only once a (re)load has made it fetch it
  let url = THREADS + "2-new==/";
  const tab = { id: 7, look: () => ({ shown: reloaded }) };
  Object.defineProperty(tab, "url", { enumerable: true, get: () => url, set: (v) => { url = v; reloaded = true; } });
  const worker = loadWorker({
    tab,
    run: () => (reloaded ? { ok: true } : { ok: false, retry: true, error: "waiting for the conversation to open in LinkedIn" }),
    actions: [{ id: 9, action: "react", thread_id: "linkedin:2-new==", emoji: "👍" }],
  });
  await worker.drainActions();
  assert.ok(worker.log.visited.includes(THREADS + "2-new==/"), "the tab is reloaded to make the page fetch the conversation");
  assert.deepEqual(results(worker.log).map((r) => [r.id, r.ok]), [[9, true]]);
});

test("a conversation the tab already shows is not reloaded (a3040 guards against a needless reload)", async () => {
  const tab = { id: 7, url: THREADS + "2-ann==/", look: () => ({ shown: true }) };
  const worker = loadWorker({ tab, actions: [{ id: 9, action: "react", thread_id: "linkedin:2-ann==", emoji: "👍" }] });
  await worker.drainActions();
  assert.deepEqual(worker.log.visited, []);
  assert.equal(results(worker.log)[0].ok, true);
});

test("with no LinkedIn tab a send is held and says why, and an action isn't even taken off the queue", async () => {
  const worker = loadWorker({ tab: null, sends: [draft], actions: [{ id: 5, action: "archive", thread_id: "linkedin:2-ann==" }] });
  await worker.drainSends();
  assert.deepEqual(results(worker.log).map((r) => [r.ok, r.retry, r.error]), [[false, true, "LinkedIn messaging isn't open in Chrome"]]);
  await worker.drainActions();
  assert.equal(worker.log.fetched.some((f) => f.startsWith("actions/pending?")), false);
});

test("a tab in use is waited for, then left alone and the job tried again later", async () => {
  const start = 1e12;
  const soon = loadWorker({ busy: (now) => (now < start + 5000 ? "in use" : ""), sends: [draft] });
  await soon.drainSends();
  assert.equal(results(soon.log)[0].ok, true);
  const never = loadWorker({ busy: () => "in use", sends: [draft] });
  await never.drainSends();
  assert.deepEqual([never.log.jobs.length, never.log.visited.length, results(never.log)[0].retry], [0, 0, true]);
});

test("a tab that dies on the job is never asked twice", async () => {
  const worker = loadWorker({ run: () => null, sends: [draft] });
  await worker.drainSends();
  assert.equal(worker.log.jobs.length, 1);
  const [r] = results(worker.log);
  assert.deepEqual([r.ok, r.retry, r.maybe_sent], [false, false, true]);
  assert.match(r.error, /check LinkedIn before trying again$/);
});

test("a job that throws in the worker: a message may have gone and is never sent again, and the next still runs", async () => {
  const run = (job) => { if (job.draft.id === 3) throw new Error("tab crashed"); return { ok: true }; };
  const worker = loadWorker({ run, sends: [draft, { ...draft, id: 4 }] });
  await worker.drainSends();
  const [thrown, next] = results(worker.log);
  assert.deepEqual([thrown.id, thrown.ok, thrown.retry, thrown.maybe_sent], [3, false, false, true]);
  assert.match(thrown.error, /check LinkedIn before trying again$/);
  assert.deepEqual([next.id, next.ok], [4, true]);
  assert.deepEqual(worker.log.jobs.map((j) => j.job.draft.id), [3, 4]);
});

test("a page load mid-job: an action or an untyped message is tried again, one that may have gone is not", async () => {
  const action = loadWorker({ run: () => GONE, actions: [{ id: 5, action: "archive", thread_id: "linkedin:2-ann==" }] });
  await action.drainActions();
  assert.deepEqual(results(action.log).map((r) => [r.id, r.ok, r.retry]), [[5, false, true]]);
  const untyped = loadWorker({ run: () => GONE, sends: [draft] });
  await untyped.drainSends();
  assert.deepEqual(results(untyped.log).map((r) => [r.ok, r.retry, "maybe_sent" in r]), [[false, true, false]]);
  const typed = loadWorker({ run: (job, tab, type) => { type(); return GONE; }, sends: [draft] });
  await typed.drainSends();
  assert.deepEqual(results(typed.log).map((r) => [r.ok, r.retry, r.maybe_sent]), [[false, false, true]]);
  assert.match(results(typed.log)[0].error, /check LinkedIn before trying again/);
  assert.deepEqual([action, untyped, typed].map((w) => w.log.jobs.length), [1, 1, 1]);
});

test("what the page says of a message that may have gone reaches Bento, and the page gets the whole draft", async () => {
  const said = { ok: false, retry: false, maybe_sent: true, error: "couldn't confirm it was sent; check LinkedIn before trying again" };
  const worker = loadWorker({ sends: [{ ...draft, turn: 4 }], run: () => said });
  await worker.drainSends();
  const [{ id, copy_gone, ...told }] = results(worker.log);
  assert.deepEqual(told, { ...said, turn: 4 });
  assert.equal(worker.log.jobs[0].job.draft.turn, 4);
});

test("each action is done and reported by itself, and archiving still brings the tab home", async () => {
  const worker = loadWorker({ actions: [{ id: 5, action: "archive", thread_id: "linkedin:2-ann==" }, { id: 6, action: "react", thread_id: "linkedin:2-bob==" }],
    run: (job, tab) => { if (job.action.action === "archive") tab.url = "https://www.linkedin.com/messaging/"; return job.action.action === "archive" ? { ok: true } : { ok: false, error: "no" }; } });
  await worker.drainActions();
  assert.deepEqual(results(worker.log).map((r) => [r.id, r.ok, r.error]), [[5, true, ""], [6, false, "no"]]);
  assert.deepEqual(worker.log.visited.map((u) => u.slice(THREADS.length)), ["2-ann==/", "2-home==/", "2-bob==/", "2-home==/"]);
});

test("every LinkedIn report names the try it was handed out for, whatever became of it (a2828)", async () => {
  const mute = { action: "mute", thread_id: draft.thread_id };
  const acts = [{ ...mute, id: 1, turn: 2 }, { ...mute, id: 2, turn: 7 }, { ...mute, id: 3 }];
  const doing = loadWorker({ actions: acts, run: (job) => ({ 1: { ok: true }, 2: GONE, 3: { ok: false, error: "no" } })[job.action.id] });
  await doing.drainActions();
  assert.deepEqual(results(doing.log).map((r) => [r.id, r.ok, r.turn]), [[1, true, 2], [2, false, 7], [3, false, undefined]]);
  const sending = loadWorker({ run: () => null, sends: [{ ...draft, turn: 5 }] }); // the tab fell silent
  await sending.drainSends();
  assert.deepEqual(results(sending.log).map((r) => [r.maybe_sent, r.turn]), [[true, 5]]);
});

test("a tab he used while the job ran is left where he took it", async () => {
  const action = { id: 1, action: "archive", thread_id: "linkedin:2-ann==" };
  const worker = loadWorker({ actions: [action], run: (job, tab) => { tab.url = THREADS + "2-cat==/"; return { ok: true, touched: true }; } });
  await worker.drainActions();
  assert.deepEqual(worker.log.visited, [THREADS + "2-ann==/"]);
  assert.equal(results(worker.log)[0].ok, true);
});

test("a thread id that isn't one never reaches the address bar, and the log holds no ids", async () => {
  const worker = loadWorker({ sends: [{ ...draft, thread_id: "linkedin:../../feed?x=1" }, draft] });
  await worker.drainSends();
  assert.deepEqual(worker.log.visited.length, 2);
  assert.deepEqual(results(worker.log).map((r) => r.ok), [false, true]);
  assert.doesNotMatch(JSON.stringify(worker.log.diags), /2-ann|2-home|Hi/);
});

// ---- One history walk between several tabs --------------------------------------------------------------------------
const settled = () => new Promise((resolve) => setTimeout(resolve, 60));
const li = (id, more) => ({ id, url: THREADS + "2-t" + id + "==/", active: false, ...more });
const walking = () => ({ walking: true, busy: "still running" });
const walkers = (worker) => worker.log.walks.map((w) => w.tab);

test("with two LinkedIn tabs, a poke starts one walk, in the tab that isn't on his screen", async () => {
  const worker = loadWorker({ tabs: [li(1, { active: true }), li(2)] });
  worker.poke();
  await settled();
  assert.deepEqual(walkers(worker), [2]);
});

test("asking the tabs never tells a walk to give way", async () => {
  const worker = loadWorker({ tabs: [li(1), li(2)] });
  worker.poke();
  await settled();
  assert.ok(worker.log.looks.length >= 2 && worker.log.looks.every((l) => !l.wanted));
});

test("two pokes close together start one walk, even before any tab has answered", async () => {
  const worker = loadWorker({ tabs: [li(1), li(2)] });
  worker.poke();
  worker.poke();
  await settled();
  assert.equal(worker.log.walks.length, 1);
});

test("while any tab is still walking, a poke starts nothing, and once it is closed another takes over", async () => {
  const tabs = [li(1), li(2, { look: () => ({ walking: true, busy: "still running" }) })];
  const worker = loadWorker({ tabs });
  worker.poke();
  await settled();
  assert.deepEqual(walkers(worker), []);
  tabs.pop();
  worker.poke();
  await settled();
  assert.deepEqual(walkers(worker), [1]);
});

test("a tab that doesn't answer isn't picked, isn't waited on, and doesn't stop another from walking", async () => {
  const worker = loadWorker({ tabs: [li(1, { look: () => null }), li(2)] });
  worker.poke();
  await settled();
  assert.deepEqual(walkers(worker), [2]);
  const alone = loadWorker({ tabs: [li(1, { look: () => null })] });
  alone.poke();
  await settled();
  assert.deepEqual(walkers(alone), []);
  alone.poke(); // and the pick before it isn't still going
  await settled();
  assert.equal(alone.log.looks.length, 2);
});

test("a tab he is in, one that is busy and one with no conversation open are passed over", async () => {
  const worker = loadWorker({ tabs: [li(1, { look: () => ({ front: true }) }), li(2, { look: () => ({ busy: "unsent words" }) }), li(3, { look: () => ({ open: "" }) }), li(4)] });
  worker.poke();
  await settled();
  assert.deepEqual(walkers(worker), [4]);
});

test("a tab told to walk that says it didn't is followed by the next; one that says nothing is not", async () => {
  const refused = loadWorker({ tabs: [li(1, { walk: () => ({ started: false }) }), li(2)] });
  refused.poke();
  await settled();
  assert.deepEqual(walkers(refused), [1, 2]);
  const silent = loadWorker({ tabs: [li(1, { walk: () => null }), li(2)] });
  silent.poke();
  await settled();
  assert.deepEqual(walkers(silent), [1]); // it may have started
});

// ---- A visit to an archived conversation, which the list has no row to open ------------------------------------------
const HOME = THREADS + "2-t1==/";
const OLD = THREADS + "2-old==/";
const onOld = (tab) => tab.url === OLD;

test("a visit loads the archived conversation, walks it there, and brings the tab back when it is done", async () => {
  let polls = 0;
  const tab = li(1);
  tab.look = () => (onOld(tab) && polls++ < 5 ? walking() : {});
  const worker = loadWorker({ tabs: [tab, li(2)] });
  worker.visit(1, "2-old==");
  worker.visit(1, "2-old=="); // one at a time
  worker.poke();
  await settled();
  assert.deepEqual(worker.log.walks.map((w) => [w.tab, w.cid, w.at, w.late]), [[1, "2-old==", OLD, false]]); // and no walk beside it
  assert.deepEqual(worker.log.visited, [OLD, HOME]);
  assert.ok(polls > 5 && worker.log.looks.every((l) => !l.wanted));
  worker.poke();
  await settled();
  assert.equal(worker.log.walks.length, 2);
});

test("no visit is made in a tab he is using, nor to anything but a conversation id", async () => {
  for (const [look, cid] of [[{ front: true }, "2-old=="], [{ busy: "unsent words" }, "2-old=="], [{}, "../../feed?x=1"], [{}, ""]]) {
    const worker = loadWorker({ tabs: [li(1, { look: () => look })] });
    worker.visit(1, cid);
    await settled();
    assert.deepEqual(worker.log.visited, [], JSON.stringify([look, cid]));
  }
});

test("after a visit the tab stays where it is if he has come to it, or if going back would mark a new message read", async () => {
  for (const after of [{ touched: true }, { front: true }, { unread: true }]) {
    const tab = li(1);
    tab.look = (now, m) => (!onOld(tab) ? {} : "unread" in after ? { unread: m.about === "2-t1==" } : after);
    const worker = loadWorker({ tabs: [tab] });
    worker.visit(1, "2-old==");
    await settled();
    assert.deepEqual(worker.log.visited, [OLD], JSON.stringify(after));
  }
});

test("a send doesn't wait for a visit to finish: the visit gives way, and the tab ends where it began", async () => {
  const tab = li(1);
  let stopped = false;
  tab.look = (now, m) => { stopped = stopped || !!m.wanted; return onOld(tab) && !stopped ? walking() : {}; };
  const worker = loadWorker({ tabs: [tab], sends: [draft] });
  worker.visit(1, "2-old==");
  await new Promise((resolve) => setTimeout(resolve, 20));
  await worker.drainSends();
  assert.deepEqual(results(worker.log).map((r) => r.ok), [true]);
  assert.deepEqual(worker.log.visited, [OLD, HOME, THREADS + "2-ann==/", HOME]);
});

test("a visit that never ends is told to stop, then ended", async () => {
  const tab = li(1);
  tab.look = () => (onOld(tab) ? walking() : {});
  const worker = loadWorker({ tabs: [tab] });
  worker.visit(1, "2-old==");
  while (worker.log.visited.length < 2) await settled();
  assert.deepEqual(worker.log.visited, [OLD, HOME]);
  const asked = worker.log.looks.filter((l) => l.wanted).length;
  assert.ok(asked > 0 && asked <= 25, String(asked));
});

// ---- Which tab does what he asked for -------------------------------------------------------------------------------
const jobTabs = (worker) => worker.log.jobs.map((j) => j.tab);

test("a job takes the free tab, not the one he is using, and doesn't wait", async () => {
  const worker = loadWorker({ tabs: [li(1, { active: true, look: () => ({ front: true, busy: "in use" }) }), li(2)], sends: [draft] });
  await worker.drainSends();
  assert.deepEqual([jobTabs(worker), results(worker.log)[0].ok], [[2], true]);
  assert.equal(worker.log.looks.filter((l) => l.tab === 1).length, 1); // asked once, not waited for
});

test("the order: a free tab already there, another free one off his screen, a free one on it, then a walking one", async () => {
  const there = { url: THREADS + "2-ann==/" };
  const order = [
    [[li(1), li(2, { active: true, ...there })], 2],
    [[li(1, { active: true }), li(2)], 2],
    [[li(1, { look: walking, ...there }), li(2, { active: true })], 2],
  ];
  for (const [tabs, wanted] of order) {
    const worker = loadWorker({ tabs, sends: [draft] });
    await worker.drainSends();
    assert.deepEqual(jobTabs(worker), [wanted]);
    assert.equal(worker.log.looks.some((l) => l.wanted), false); // and no walk was disturbed
  }
});

test("with no free tab, the walking one is asked to give way and then does the job", async () => {
  let asked = 0;
  const tabs = [li(1, { look: () => ({ front: true, busy: "in use" }) }), li(2)];
  const worker = loadWorker({ tabs, sends: [draft] });
  tabs[1].look = () => { asked = worker.log.looks.filter((l) => l.tab === 2 && l.wanted).length; return asked > 1 ? {} : walking(); };
  await worker.drainSends();
  assert.deepEqual([jobTabs(worker), results(worker.log)[0].ok], [[2], true]);
  assert.equal(worker.log.looks.some((l) => l.tab === 1 && l.wanted), false);
});

test("a message goes to one tab only: if that one falls silent, no other is ever given it", async () => {
  for (const run of [() => null, (job, tab, type) => { type(); return GONE; }]) {
    const worker = loadWorker({ tabs: [li(1), li(2), li(3)], run, sends: [draft] });
    await worker.drainSends();
    assert.equal(worker.log.jobs.length, 1);
    assert.deepEqual(results(worker.log).map((r) => [r.ok, r.retry]), [[false, false]]);
    assert.match(results(worker.log)[0].error, /check LinkedIn before trying again/);
  }
});

test("a silent tab doesn't keep a job from one that answers", async () => {
  const worker = loadWorker({ tabs: [li(1, { look: () => null }), li(2)], sends: [draft] });
  await worker.drainSends();
  assert.deepEqual(jobTabs(worker), [2]);
});

test("a new message opens LinkedIn's form on the person picked, by id, and the tab goes back", async () => {
  const worker = loadWorker({ sends: [{ ...draft, thread_id: "linkedin:new:ACoAdee", to: "Dee Dunn" }] });
  await worker.drainSends();
  const form = "https://www.linkedin.com/messaging/compose/?recipient=ACoAdee";
  assert.deepEqual(worker.log.jobs.map((j) => j.at), [form]);
  assert.deepEqual(worker.log.visited, [form, THREADS + "2-home==/"]);
  assert.deepEqual(results(worker.log).map((r) => [r.id, r.ok]), [[3, true]]);
});

test("a message to several people opens LinkedIn's form on all of them at once, as one job (a2937)", async () => {
  const worker = loadWorker({ sends: [{ ...draft, thread_id: "linkedin:new:ACoAdee,ACoAbob", to: "Dee Dunn, Bob Baker" }] });
  await worker.drainSends();
  const form = worker.log.visited[0];
  assert.equal(form.split("?")[0], "https://www.linkedin.com/messaging/compose/");
  assert.deepEqual([...new URL(form).searchParams], [["recipients", "List(urn:li:fsd_profile:ACoAdee,urn:li:fsd_profile:ACoAbob)"]]);
  assert.deepEqual(worker.log.jobs.map((j) => j.at), [form]);
  assert.deepEqual(results(worker.log).map((r) => [r.id, r.ok]), [[3, true]]);
});

test("a person's id that could change the address is refused before anything opens", async () => {
  for (const id of ["ACoA&recipient=x", "ACoAdee,ACoA)&x", "ACoAdee,", ",ACoAdee"]) {
    const worker = loadWorker({ sends: [{ ...draft, thread_id: "linkedin:new:" + id, to: "Dee Dunn" }] });
    await worker.drainSends();
    assert.deepEqual([worker.log.jobs.length, worker.log.visited.length, results(worker.log)[0].ok], [0, 0, false], id);
  }
});

test("a people search runs on the New message form and is answered either way, never held", async () => {
  const person = { id: "ACoAdee", name: "Dee Dunn", headline: "Baker", connected: true };
  const asked = [{ account: "linkedin", name: "Dee Dunn" }];
  const worker = loadWorker({ people: asked, run: () => ({ ok: true, people: [person] }) });
  await worker.drainPeople();
  assert.deepEqual(worker.log.visited, [THREADS + "new/", THREADS + "2-home==/"]);
  assert.deepEqual(worker.log.reports, [{ ...asked[0], people: [person], error: "" }]);
  const none = loadWorker({ tab: null, people: asked });
  await none.drainPeople();
  assert.deepEqual(none.log.reports, [{ ...asked[0], people: [], error: "LinkedIn messaging isn't open in Chrome" }]);
});

// ---- A phrase search (a2968) -----------------------------------------------------------------------------------
const settle = async (done) => { for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 2)); };
const EVE = { name: "Eve East", url: THREADS + "2-eve==/", unread: true };

test("a search reports the matches it couldn't check, and the tab goes back to where it was", async () => {
  const tab = { id: 7, url: THREADS + "2-home==/" };
  const worker = loadWorker({ tab, searches: { linkedin: ["harvest"] }, search: (t) => {
    t.url = THREADS + "2-dot==/?searchTerm=";
    return { rows: [], truncated: false, error: "", unchecked: [EVE], home: "2-home==", at: "2-dot==" };
  } });
  await worker.drainSearches();
  await settle(() => worker.log.visited.length && worker.log.reports.length);
  assert.deepEqual(JSON.parse(JSON.stringify(worker.log.reports)), [{ account: "linkedin", query: "harvest", found: 0, done: true, unchecked: [EVE] }]);
  assert.deepEqual(worker.log.visited, [THREADS + "2-home==/"]);
});

test("the tab isn't taken back when it is in use, has moved on, or that would open an unread conversation", async () => {
  for (const look of [{ busy: "in use" }, { open: "2-else==" }, { unread: true }]) {
    const worker = loadWorker({ tab: { id: 7, url: THREADS + "2-dot==/", look: () => look }, searches: { linkedin: ["harvest"] },
      search: () => ({ rows: [], error: "", home: "2-home==", at: "2-dot==" }) });
    await worker.drainSearches();
    await settle(() => worker.log.looks.length);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(worker.log.visited, [], JSON.stringify(look));
  }
});

test("the other services' searches don't wait for LinkedIn's, and its own take turns (a2968, a2973)", async () => {
  const worker = loadWorker({ searches: { linkedin: ["harvest", "moon"], messenger: ["harvest"] } }); // linkedin's tab never answers
  await worker.drainSearches();
  await settle(() => worker.log.reports.length === 3);
  // messenger (no tab) settles without waiting out linkedin's two no-answer timeouts: one report, not stuck behind them.
  assert.equal(worker.log.reports.filter((r) => r.account === "messenger").length, 1);
  // LinkedIn's own two queries take turns -- serial within the one account -- so two separate BENTO_SEARCH round trips.
  assert.equal(worker.log.searched.length, 2);
  const linkedin = worker.log.reports.filter((r) => r.account === "linkedin");
  assert.deepEqual(linkedin.map((r) => [r.query, r.reason]), [["harvest", "no_answer"], ["moon", "no_answer"]]);
});

test("two services search side by side: one answering doesn't wait out another's no-answer (a2973)", async () => {
  // Two NON-LinkedIn services (neither on a slow turn before this fix): Slack's tab is open but never answers, so
  // its search runs the full no-answer timeout; Messenger's answers at once. Slack is handed out first (sorted,
  // "T0SLACK" < "messenger"), so on the old serial drain Messenger's report waited the whole minute behind Slack.
  // Side by side, Messenger settles first -- each chip settles the moment ITS platform answers.
  const worker = loadWorker({
    tab: null, // no LinkedIn in play
    searches: { T0SLACK: ["harvest"], messenger: ["harvest"] },
    platformTabs: [
      { match: "https://app.slack.com/*", id: 31, url: "https://app.slack.com/client/T0SLACK/C1", searchReply: null },
      { match: "https://www.messenger.com/*", id: 32, url: "https://www.messenger.com/", searchReply: { rows: [], error: "" } },
    ],
  });
  await worker.drainSearches();
  await settle(() => worker.log.reports.length === 2);
  assert.deepEqual(worker.log.reports.map((r) => r.account), ["messenger", "T0SLACK"]);
  assert.equal(worker.log.reports.find((r) => r.account === "messenger").reason, undefined); // answered -> a clean "found"
  assert.equal(worker.log.reports.find((r) => r.account === "T0SLACK").reason, "no_answer");
});
