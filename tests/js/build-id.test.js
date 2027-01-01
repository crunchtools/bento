"use strict";

// The build-id hash the extension reports to Bento (extension/chrome/buildid.js) must agree BYTE FOR BYTE
// with the server's (_build_id_digest / _ext_build_id in src/bento/webserver/_extension.py). If the two ever
// drift, the reported id would never match the served one and the server would ask an open tab to reload on
// every check-in, forever. build-id.fixture.json pins the contract; the Python side asserts the same value
// from the same entries (tests/test_extension_version.py), so the two languages are held together here.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { bentoBuildFiles, bentoBuildIdFrom } = require("../../extension/chrome/buildid.js");
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, "build-id.fixture.json"), "utf8"));
const enc = new TextEncoder();
const entriesFrom = (list) => list.map((e) => ({ path: e.path, bytes: enc.encode(e.text) }));

test("bentoBuildIdFrom matches the shared cross-language fixture (a2998)", async () => {
  assert.equal(await bentoBuildIdFrom(entriesFrom(FIXTURE.entries)), FIXTURE.build_id);
});

test("bentoBuildIdFrom sorts its input, so order in never changes the id", async () => {
  const shuffled = entriesFrom(FIXTURE.entries.slice().reverse());
  assert.equal(await bentoBuildIdFrom(shuffled), FIXTURE.build_id);
});

test("bentoBuildIdFrom is a 12-char lowercase hex, and any byte change moves it", async () => {
  const base = await bentoBuildIdFrom(entriesFrom(FIXTURE.entries));
  assert.match(base, /^[0-9a-f]{12}$/);
  const tweaked = entriesFrom(FIXTURE.entries);
  tweaked[0].bytes = enc.encode(FIXTURE.entries[0].text + " "); // one extra byte in one file
  assert.notEqual(await bentoBuildIdFrom(tweaked), base);
});

test("bentoBuildFiles enumerates manifest + its scripts + the worker's importScripts deps, sorted (a2998)", () => {
  const manifest = {
    background: { service_worker: "background.js" },
    content_scripts: [
      { js: ["common.js", "content.js"], world: undefined },
      { js: ["gmail-sync.js"], world: "MAIN" },
      { js: ["common.js"] }, // a repeat collapses to one entry
    ],
  };
  const files = bentoBuildFiles(manifest);
  assert.deepEqual(files, [...files].sort(), "returned sorted");
  assert.deepEqual(new Set(files), new Set([
    "manifest.json", "buildid.js", "drivers.js", "background.js", "common.js", "content.js", "gmail-sync.js",
  ]));
});

test("bentoBuildFiles over the real manifest lists every shipped script plus the worker deps", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../../extension/chrome/manifest.json"), "utf8"));
  const files = bentoBuildFiles(manifest);
  for (const required of ["manifest.json", "buildid.js", "drivers.js", "background.js", "common.js", "gmail-sync.js", "linkedin-graphql.js"]) {
    assert.ok(files.includes(required), `${required} missing from the build-id file set`);
  }
});
