"use strict";

// Unit tests for tabpick.js, the pure tie-break the worker's tabsByAccount uses to choose among tabs that
// share an account (or a URL key): with two tabs open on one account, a stale tab that answers WHOAMI first
// must not win over a live one. URL-keyed routing itself lives in background.js (see background.test.js).

const test = require("node:test");
const assert = require("node:assert/strict");

const { tabPicker } = require("../../extension/chrome/tabpick.js");

test("tabPicker: a live tab replaces a stale one that answered first", () => {
  const p = tabPicker();
  p.offer({ account: "a@example.com", session: false }, 1);
  p.offer({ account: "a@example.com", session: true }, 2);
  assert.equal(p.byAccount.get("a@example.com"), 2);
});

test("tabPicker: a stale tab never replaces a live one", () => {
  const p = tabPicker();
  p.offer({ account: "a@example.com", session: true }, 1);
  p.offer({ account: "a@example.com", session: false }, 2);
  assert.equal(p.byAccount.get("a@example.com"), 1);
});

test("tabPicker: among live tabs, and among stale ones, the first to answer wins", () => {
  const live = tabPicker();
  live.offer({ account: "a@example.com", session: true }, 1);
  live.offer({ account: "a@example.com", session: true }, 2);
  assert.equal(live.byAccount.get("a@example.com"), 1);
  const stale = tabPicker();
  stale.offer({ account: "a@example.com" }, 3);
  stale.offer({ account: "a@example.com" }, 4);
  // A stale tab is still used when it is the only kind open: its Refresh press may yet bring a session.
  assert.equal(stale.byAccount.get("a@example.com"), 3);
});

test("tabPicker: accounts are chosen independently", () => {
  const p = tabPicker();
  p.offer({ account: "a@example.com", session: false }, 1);
  p.offer({ account: "b@example.com", session: true }, 2);
  p.offer({ account: "a@example.com", session: true }, 3);
  assert.deepEqual([...p.byAccount.entries()].sort(), [["a@example.com", 3], ["b@example.com", 2]]);
});

test("tabPicker: a missing reply or one with no account is ignored", () => {
  const p = tabPicker();
  assert.equal(p.offer(undefined, 1), false);
  assert.equal(p.offer({ session: true }, 2), false);
  assert.equal(p.byAccount.size, 0);
});
