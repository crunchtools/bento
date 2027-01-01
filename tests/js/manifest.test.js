"use strict";

// The Chrome extension manifest is the extension: if its content_scripts or background worker go
// missing, the loaded extension scrapes nothing and drives no account -- and no other test parses it,
// so a bad merge or a botched conflict resolution can silently gut it. This guards that every source
// Bento supports is still wired, and that the manifest stays valid JSON.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const MANIFEST = path.join(__dirname, "../../extension/chrome/manifest.json");
const { BENTO_DRIVERS } = require("../../extension/chrome/drivers.js");

function manifest() {
  return JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
}

test("manifest.json is valid JSON and an MV3 extension", () => {
  const m = manifest();
  assert.equal(m.manifest_version, 3);
  assert.equal(m.name, "Bento");
  assert.match(String(m.version), /^\d+\.\d+\.\d+$/);
});

test("manifest content_scripts cover every supported source host", () => {
  const m = manifest();
  const matches = (m.content_scripts || []).flatMap((cs) => cs.matches || []);
  for (const host of [
    "mail.google.com",
    "app.slack.com",
    "messages.google.com",
    "www.messenger.com",
    "www.linkedin.com/messaging",
  ]) {
    assert.ok(
      matches.some((pat) => pat.includes(host)),
      `no content_script match pattern covers ${host} (have: ${matches.join(", ")})`
    );
  }
});

test("manifest no longer asks for the debugger permission: Messages sends in the page now (a2999)", () => {
  const m = manifest();
  assert.ok(
    !(m.permissions || []).includes("debugger"),
    `manifest.permissions must NOT include "debugger": the CTO rule is no debugger anywhere in Bento (have: ${(m.permissions || []).join(", ")})`
  );
});

test("manifest registers the background service worker", () => {
  const m = manifest();
  assert.ok(m.background, "manifest has no background section");
  assert.equal(typeof m.background.service_worker, "string");
  assert.ok(m.background.service_worker.length > 0, "background.service_worker is empty");
});

test("every source the manifest loads scripts into has a driver, and no driver names a host the manifest doesn't", () => {
  const m = manifest();
  const idleScripts = (m.content_scripts || []).filter((cs) => cs.world !== "MAIN");
  const manifestMatches = new Set(idleScripts.flatMap((cs) => cs.matches || []));
  const driverMatches = new Set(Object.values(BENTO_DRIVERS).map((d) => d.match));
  assert.deepEqual([...driverMatches].sort(), [...manifestMatches].sort(),
    "the driver table and the manifest's page-world content_scripts cover different hosts");
});

test("search mode is in every source's own page before the page's scripts run (a2979)", () => {
  const entry = manifest().content_scripts.find((cs) => cs.js.includes("search-mode.js"));
  assert.deepEqual([entry.world, entry.run_at], ["MAIN", "document_start"]);
  assert.deepEqual([...entry.matches].sort(), Object.values(BENTO_DRIVERS).map((d) => d.match).sort());
});

test("manifest may read Slack's file server, which lets no page read it (a2903)", () => {
  assert.ok(manifest().host_permissions.includes("https://files.slack.com/*"));
});
