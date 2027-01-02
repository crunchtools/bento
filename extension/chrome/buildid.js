// buildid.js — the running build's id, the one thing the worker and the Bento server must agree on byte for
// byte. Loaded by background.js with importScripts, and required by node:test; pure, no chrome.* calls.
//
// A build id is a short content hash over the files this build is MADE of. The extension tags its long-poll
// with it (?b=) and the server, which serves the same files, hashes them the same way: while the two differ a
// deploy has landed that the open extension is not yet running, so the server keeps asking for a reload on
// every check-in until the id the extension reports matches the one it serves (a2998). This never depends on a
// semver bump, so a build that changed only a script still reloads, and it is not one-shot, so a deploy cannot
// be lost because no tab happened to be polling at that instant.
//
// The scheme is mirrored in Python by _build_id_digest() / _ext_build_id() in src/bento/webserver/_extension.py,
// and a shared fixture (tests/js/build-id.test.js and tests/test_extension_version.py) pins the two together:
// if the framing here ever drifts from the server's, the two hashes would never match and the extension would
// reload forever, so the contract below is load-bearing and must not change on one side only.

// The files a build is hashed over: manifest.json, every content-script the manifest declares, the background
// service worker it names, and the worker's importScripts deps the manifest never lists (this file and
// drivers.js). Deduplicated and sorted, so both sides hash the identical set in the identical order.
function bentoBuildFiles(manifest) {
  var files = { "manifest.json": true, "buildid.js": true, "drivers.js": true };
  var scripts = (manifest && manifest.content_scripts) || [];
  scripts.forEach(function (cs) {
    (cs && cs.js || []).forEach(function (f) { if (typeof f === "string") files[f] = true; });
  });
  var worker = manifest && manifest.background && manifest.background.service_worker;
  if (typeof worker === "string") files[worker] = true;
  return Object.keys(files).sort();
}

// The build id from the bytes of those files: for each {path, bytes} sorted by path, feed
// utf8(path) + 0x00 + bytes + 0x00 into SHA-256, and take the first 12 hex. ``bytes`` is a Uint8Array.
// Async: crypto.subtle.digest is the only SHA-256 in a service worker. Mirrors Python's _build_id_digest.
function bentoBuildIdFrom(entries) {
  var enc = new TextEncoder();
  var ordered = entries.slice().sort(function (a, b) {
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  var chunks = [];
  var total = 0;
  ordered.forEach(function (e) {
    var path = enc.encode(e.path);
    chunks.push(path, new Uint8Array([0]), e.bytes, new Uint8Array([0]));
    total += path.length + 1 + e.bytes.length + 1;
  });
  var all = new Uint8Array(total);
  var at = 0;
  chunks.forEach(function (c) { all.set(c, at); at += c.length; });
  return crypto.subtle.digest("SHA-256", all).then(function (digest) {
    var hex = Array.prototype.map
      .call(new Uint8Array(digest), function (b) { return b.toString(16).padStart(2, "0"); })
      .join("");
    return hex.slice(0, 12);
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { bentoBuildFiles: bentoBuildFiles, bentoBuildIdFrom: bentoBuildIdFrom };
}
