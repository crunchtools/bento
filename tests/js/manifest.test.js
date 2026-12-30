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

test("manifest registers the background service worker", () => {
  const m = manifest();
  assert.ok(m.background, "manifest has no background section");
  assert.equal(typeof m.background.service_worker, "string");
  assert.ok(m.background.service_worker.length > 0, "background.service_worker is empty");
});
