"use strict";

// Unit tests for the pure date helpers in app-helpers.js. The file's load-time theme/UI bootstrap touches
// a few browser globals, so stub the minimum here BEFORE requiring it; only formatListDate/parseDate are
// exercised. Mirrors tests/js/app.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");

// A tiny DOM node, enough for the toast showToast builds (deleteDraft's 409 path uses it).
function makeNode(tag) {
  return {
    tagName: String(tag), className: "", textContent: "", id: "", children: [],
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}, addEventListener() {},
    appendChild(c) { this.children.push(c); return c; },
  };
}
function flatten(node, out) {
  out = out || [];
  if (!node || !node.children) return out;
  for (const c of node.children) { out.push(c); flatten(c, out); }
  return out;
}

global.window = { matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }) };
global.localStorage = { getItem: () => null, setItem() {} };
global.document = { documentElement: { classList: { toggle() {} } }, querySelector: () => null,
  getElementById: () => null, createElement: makeNode, body: makeNode("body") };

const { formatListDate, parseDate, deleteDraft } = require("../../web/static/app-helpers.js");

const now = new Date();
const midnightToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
const afternoonToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 14, 30, 0);
const midnightLastYear = new Date(now.getFullYear() - 1, 5, 15, 0, 0, 0);

// The fix: a day-only source label lands at local midnight; show the date, never a fabricated "12:00 AM",
// even when it is today.
test("formatListDate: a midnight-today (day-only) time shows the date, not a clock", () => {
  assert.equal(
    formatListDate(midnightToday, ""),
    midnightToday.toLocaleDateString(undefined, { month: "short", day: "numeric" })
  );
});

test("formatListDate: a real time today still shows the clock", () => {
  assert.equal(
    formatListDate(afternoonToday, ""),
    afternoonToday.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
  );
});

test("formatListDate: an older day-only time shows the short numeric date", () => {
  assert.equal(
    formatListDate(midnightLastYear, ""),
    midnightLastYear.toLocaleDateString(undefined, { year: "2-digit", month: "numeric", day: "numeric" })
  );
});

test("parseDate: parses a value or returns null for empty/invalid", () => {
  assert.ok(parseDate("2026-12-29T12:00:00Z") instanceof Date);
  assert.equal(parseDate(""), null);
  assert.equal(parseDate(null), null);
  assert.equal(parseDate("not a date"), null);
});

test("deleteDraft: a 409 (already being sent) is announced and resolves false, so a discard can't look done (a2828)", async () => {
  global.fetch = async () => ({ status: 409, ok: false });
  global.document.body = makeNode("body");
  const gone = await deleteDraft("d1");
  assert.equal(gone, false); // refused: the caller must NOT treat it as deleted
  assert.ok(flatten(global.document.body).some((n) => /already being sent/.test(n.textContent || "")),
    "the toast says plainly it is already being sent");
});

test("deleteDraft: any other refusal is an error for the caller, not a delete and not 'already being sent' (a2828)", async () => {
  global.fetch = async () => ({ status: 500, ok: false });
  global.document.body = makeNode("body");
  await assert.rejects(deleteDraft("d3"), /^Error: HTTP 500$/);
  assert.equal(flatten(global.document.body).length, 0);
});

test("deleteDraft: a normal delete resolves true and says nothing (a2828)", async () => {
  global.fetch = async () => ({ status: 200, ok: true });
  global.document.body = makeNode("body");
  assert.equal(await deleteDraft("d2"), true);
  assert.equal(flatten(global.document.body).length, 0, "no toast on a clean delete");
});
