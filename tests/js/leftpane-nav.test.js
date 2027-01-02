"use strict";
// Clicking Inbox, a folder or a label is a list navigation and must leave any open conversation behind:
// each select* closes the thread pane and drops the thread out of the hash (replaceState listHash(), not
// history.back -- a nav click goes to the NEW view). leaveThreadForNav runs AFTER the selection is set, so
// the hash it writes names the just-clicked view (a2890 #3). The four functions are sliced from the shipped
// app-leftpane.js and run over a stub shell, so the test tracks the real source.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../../web/static/app-leftpane.js"), "utf8");

function sliceFn(name) {
  const start = SOURCE.indexOf("function " + name + "(");
  assert.ok(start >= 0, "found " + name + " in app-leftpane.js");
  let depth = 0;
  for (let j = SOURCE.indexOf("{", start); j < SOURCE.length; j++) {
    const c = SOURCE[j];
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return SOURCE.slice(start, j + 1);
  }
  throw new Error("unbalanced braces slicing " + name);
}

// A stub shell: the select* helpers' collaborators, each recording that it ran and in what order. listHash
// derives from the CURRENT selection, so a replaceState with the new view's hash proves leaveThreadForNav
// ran only after the selection was set.
function shell() {
  const calls = { order: [], replaced: [], closedThread: 0, loadThreads: 0, drawer: 0 };
  const ctx = vm.createContext({
    selection: null,
    renderSidebar: () => calls.order.push("renderSidebar"),
    closeThreadPane: () => { calls.closedThread += 1; calls.order.push("closeThreadPane"); },
    listHash: function () { return "#v=" + (ctx.selection ? ctx.selection.kind : "none"); },
    searchInput: { value: "x" },
    closeFolderDrawer: () => { calls.drawer += 1; },
    loadThreads: () => { calls.loadThreads += 1; },
    history: { replaceState: (_s, _t, hash) => { calls.replaced.push(hash); calls.order.push("replaceState"); } },
  });
  vm.runInContext(
    [sliceFn("leaveThreadForNav"), sliceFn("selectAllInboxes"), sliceFn("selectFolder"), sliceFn("selectLabel")].join("\n"),
    ctx, { filename: "leftpane-nav.js" });
  return { ctx, calls };
}

test("selectAllInboxes / selectFolder / selectLabel each close the thread and drop it from the hash", () => {
  for (const run of [
    { call: (c) => c.selectAllInboxes(), kind: "allinboxes" },
    { call: (c) => c.selectFolder("a@x.com", "inbox"), kind: "folder" },
    { call: (c) => c.selectLabel("", 7, "Work"), kind: "label" },
  ]) {
    const { ctx, calls } = shell();
    run.call(ctx);
    assert.equal(calls.closedThread, 1, run.kind + ": the thread pane was closed exactly once");
    // The hash written is the NEW view's (derived from selection), proving the thread-leave ran after the
    // selection was set -- a back() or a stale hash would be the bug this guards.
    assert.deepEqual(calls.replaced, ["#v=" + run.kind], run.kind + ": the thread is dropped from the hash for the new view");
    assert.equal(calls.loadThreads, 1, run.kind + ": the new view's list loads");
  }
});

test("the thread is left only after the sidebar re-renders for the new selection", () => {
  const { ctx, calls } = shell();
  ctx.selectLabel("", 7, "Work");
  const sidebar = calls.order.indexOf("renderSidebar");
  const closed = calls.order.indexOf("closeThreadPane");
  const replaced = calls.order.indexOf("replaceState");
  assert.ok(sidebar >= 0 && closed > sidebar && replaced > closed,
    "renderSidebar -> closeThreadPane -> replaceState, in that order");
});
