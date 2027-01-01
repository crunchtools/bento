// The size limits an attachment meets on its way through the extension (a3046). Each file that carries one is loaded on
// its own, so the numbers are written out in each; here they are held to the server's.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const MB = 1024 * 1024;
const read = (file) => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");
function megabytes(file, name) {
  const found = new RegExp("\\b" + name + " = (\\d+) \\* 1024 \\* 1024\\b").exec(read(file));
  assert.ok(found, name + " in " + file);
  return Number(found[1]);
}

test("every platform hands over files up to the size the server keeps, Gmail's own 25 MB", () => {
  assert.deepEqual([
    megabytes("src/bento/store/media.py", "_MEDIA_MAX_BYTES"),
    megabytes("extension/chrome/background.js", "FILE_MAX_BYTES"), // Slack and Google Messages
    megabytes("extension/chrome/linkedin-content.js", "LINKEDIN_MAX_FILE_BYTES"),
    megabytes("extension/chrome/messenger-content.js", "MSGR_MAX_FILE_BYTES"),
  ], [25, 25, 25, 25]);
});

test("a Gmail message with an attachment of that size goes to Bento whole", () => {
  const server = megabytes("src/bento/webserver/_constants.py", "MAX_BODY_BYTES");
  const request = megabytes("extension/chrome/background.js", "BODIES_REPORT_MAX_BYTES");
  const source = megabytes("extension/chrome/content.js", "BODY_MAX_BYTES");
  const batch = megabytes("extension/chrome/content.js", "BODY_BATCH_MAX_BYTES");
  const line = JSON.stringify("x".repeat(76) + "\r\n").length - 2;
  assert.ok((25 * MB * 4 / 3 / 76) * line + MB < source * MB, "the attachment, encoded, and its message");
  assert.ok(source < request && request < server, "each has room for what is wrapped around it");
  assert.ok(source <= batch && batch < 64, "Chrome drops a message to the worker over 64 MB");
});
