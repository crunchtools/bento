"use strict";

// Unit tests for the pure date helpers in app-helpers.js. The file's load-time theme/UI bootstrap touches
// a few browser globals, so stub the minimum here BEFORE requiring it; only formatListDate/parseDate are
// exercised. Mirrors tests/js/app.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");

global.window = { matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }) };
global.localStorage = { getItem: () => null, setItem() {} };
global.document = { documentElement: { classList: { toggle() {} } }, querySelector: () => null };

const { formatListDate, parseDate } = require("../../web/static/app-helpers.js");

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
