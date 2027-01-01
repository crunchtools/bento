"use strict";

// search-mode.js in a site's own page (a2979): in a tab nobody looks at, and only while Bento searches there, it runs
// the page's animation frames and tells it that what Bento names is in view. common.js's two helpers switch it.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = (name) => fs.readFileSync(path.join(__dirname, "../../extension/chrome", name), "utf8");
const ORIGIN = "https://www.messenger.com";

/** A page with the script in it. Chrome's own frames and observers are only noted, as in a hidden tab. */
function open({ hidden = true } = {}) {
  const page = { now: 1e6, timers: new Map(), hearing: [], chrome: [], els: {} };
  let ids = 0;
  class Observer {
    constructor(callback, options) { this.options = options; }
    observe(el) { page.chrome.push(["observe", el.name]); }
    unobserve(el) { page.chrome.push(["unobserve", el.name]); }
    disconnect() { page.chrome.push(["disconnect"]); }
  }
  const window = {
    document: { hidden, querySelectorAll: (selector) => page.els[selector] || [] },
    location: { origin: ORIGIN }, Date: { now: () => page.now }, performance: { now: () => page.now - 1e6 },
    setTimeout: (fn, ms) => { page.timers.set(++ids, { at: page.now + ms, fn }); return ids; },
    clearTimeout: (id) => page.timers.delete(id),
    requestAnimationFrame: () => { page.chrome.push(["frame"]); return 7; },
    cancelAnimationFrame: (id) => page.chrome.push(["cancel", id]),
    IntersectionObserver: Observer, Chrome: Observer,
    addEventListener: (type, fn) => page.hearing.push(fn),
    postMessage: (data, origin) => { assert.equal(origin, ORIGIN); page.say(data); },
  };
  window.window = window;
  page.say = (data, source = page.self) => page.hearing.forEach((fn) => fn({ source, data }));
  page.pass = (ms) => {
    page.now += ms;
    for (const [id, { at, fn }] of [...page.timers]) if (at <= page.now) { page.timers.delete(id); fn(); }
  };
  page.add = (name) => { page.els[name] = [{ name, getBoundingClientRect: () => ({ top: 5 }) }]; return page.els[name][0]; };
  const context = vm.createContext(window);
  page.self = vm.runInContext("window", context);
  vm.runInContext(read("search-mode.js"), context);
  const bento = vm.createContext({ module: { exports: {} } }); // the extension's side, which shares only the window's messages
  vm.runInContext(read("common.js"), bento);
  bento.window = window;
  const { searchMode, markSeen } = bento.module.exports;
  return Object.assign(page, { window, context, searchMode, markSeen });
}

test("frames are Chrome's own, but for a search in a tab nobody looks at", () => {
  const page = open();
  const drawn = [];
  const ask = () => page.window.requestAnimationFrame((at) => drawn.push(at));
  assert.equal(ask(), 7);
  page.searchMode(1000);
  ask();
  page.pass(16);
  assert.deepEqual(drawn, [16]);
  page.searchMode(0);
  ask();
  page.searchMode(1000);
  page.pass(1000); // it ends by itself
  ask();
  page.searchMode(1000);
  page.window.document.hidden = false; // he looks at the tab
  ask();
  page.pass(1000);
  assert.equal(drawn.length, 1);
  assert.deepEqual(page.chrome, [["frame"], ["frame"], ["frame"], ["frame"]]);
});

test("a frame is cancelled where it was asked for", () => {
  const page = open();
  page.window.cancelAnimationFrame(7);
  page.searchMode(1000);
  const id = page.window.requestAnimationFrame(() => assert.fail("it was cancelled"));
  page.searchMode(0);
  page.window.cancelAnimationFrame(id);
  page.pass(100);
  assert.deepEqual(page.chrome, [["cancel", 7]]);
});

test("whoever watches what Bento names is told it is in view, each time, and nobody else is", () => {
  const page = open();
  const told = [];
  const [top, bottom] = [page.add(".top"), page.add(".bottom")];
  const observer = new page.window.IntersectionObserver(function (entries, self) { told.push([entries, self, this]); }, { threshold: 1 });
  observer.observe(top);
  observer.observe(bottom);
  page.markSeen(".top"); // no search is on
  assert.equal(told.length, 0);
  page.searchMode(1000);
  page.markSeen(".top");
  page.markSeen(".top");
  page.markSeen(".nothing");
  assert.equal(told.length, 2);
  const [[entry], self, by] = told[0];
  assert.deepEqual([entry.target, entry.isIntersecting, entry.intersectionRatio, entry.boundingClientRect.top], [top, true, 1, 5]);
  assert.ok(self === observer && by === observer);
  assert.ok(observer instanceof page.window.Chrome && observer.options.threshold === 1); // Chrome's own, and still at work
  assert.deepEqual(page.chrome, [["observe", ".top"], ["observe", ".bottom"]]);
});

test("an observer that stopped watching is not told, until it watches again", () => {
  const page = open();
  let told = 0;
  const top = page.add(".top");
  const observer = new page.window.IntersectionObserver(() => { told++; });
  page.searchMode(1000);
  observer.observe(top);
  observer.unobserve(top);
  page.markSeen(".top");
  observer.observe(top);
  observer.disconnect();
  page.markSeen(".top");
  assert.equal(told, 0);
  observer.observe(top);
  page.markSeen(".top");
  assert.equal(told, 1);
  observer.unobserve(page.add(".never"));
  assert.deepEqual(page.chrome.map(([what]) => what), ["observe", "unobserve", "observe", "disconnect", "observe", "unobserve"]);
});

test("nothing but this page switches it, and a second copy changes nothing", () => {
  const page = open();
  page.say({ bento: "bento-search-mode", ms: 1000 }, { other: "window" });
  page.say({ bento: "something-else", ms: 1000 });
  page.say(null);
  page.window.requestAnimationFrame(() => assert.fail("not in search mode"));
  const { requestAnimationFrame, IntersectionObserver } = page.window;
  vm.runInContext(read("search-mode.js"), page.context);
  assert.ok(page.window.requestAnimationFrame === requestAnimationFrame && page.window.IntersectionObserver === IntersectionObserver);
  assert.deepEqual([page.hearing.length, page.chrome], [1, [["frame"]]]);
});
