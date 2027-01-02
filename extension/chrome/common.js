// common.js — shared runtime for the Bento content scripts.
//
// Listed FIRST in each content_scripts entry (Gmail and Slack), so it runs in
// the same isolated world as the source-specific scraper that follows and hands
// it a small toolkit on window.Bento. It wires up the page-side sync triggers (a
// MutationObserver on the message list, a "scrape now" message from the service
// worker, and the phone-refresh long-poll it holds itself) and forwards only
// new/changed rows to the worker, which does the actual ingest POST so
// host_permissions bypass page CORS.
//
// The long-poll loop to GET /api/sync/wait is DRIVEN here, in the content script:
// a persistent open tab stays alive and re-opens the poll each cycle, whereas a
// worker that both held and re-opened the poll would be suspended between cycles,
// leaving the container believing no browser was connected. But the loopback
// FETCH itself no longer runs from the page. Chrome's Local Network Access block
// stops a content script on a public site (linkedin.com) from reaching 127.0.0.1
// at all, so each loopback request is proxied through the service worker, which
// holds host_permissions for http://127.0.0.1:8765/* and is exempt from the gate
// (see syncFetch below and the BENTO_LOOPBACK handler in background.js). The
// worker only holds one wait at a time; the still-alive tab re-asks for the next.
//
// It reads your own data with your own logged-in session, read-only, and your credentials never
// leave the page. Mostly that means scraping what the page already rendered. Where a backfill needs
// more than the DOM shows (Gmail's "view=om" raw source; Slack's web API for older DMs/threads), it
// makes SAME-ORIGIN fetches from the logged-in tab, so the session cookie rides along as it does for
// the page's own requests. Any token read for this (Slack's xoxc) stays in content-script memory --
// never sent to Bento, stored, or logged -- and only the methods slack-api.js lists are ever called:
// reads, closing or reopening a DM you archive in Bento, moving its read mark, and the reactions you pick there. Sending
// mail/messages stays on the explicit composer path.

// --- Pure helpers (also exercised under node:test, where there is no browser) ------------------

// How long this tab waits after relaying a reload signal before reloading ITSELF -- long enough for
// the extension to swap in its new build so the reloaded page gets the fresh content scripts.
var RELOAD_SELF_DELAY_MS = 2000;

// Google Messages' web client allows exactly one active web session, so reloading its tab risks
// evicting Scott's pairing (issue #46) -- background.js already keeps MESSAGES_MATCH out of
// refreshOpenTabs and the orphan sweep for that reason. The content script's own self-reload must
// honour the same rule, so this host never self-reloads: its pipeline re-opens when the worker
// re-injects common.js on the next scrape poke after the restart (or on Scott's manual refresh),
// without a page reload.
function isMessagesHost(hostname) {
  return hostname === "messages.google.com";
}

// Decide what the long-poll should do after one /api/sync/wait response. A reload signal (a newer
// build is served, or Scott clicked "Reload extension") means the extension is about to restart out
// from under this tab: relay it to the worker, then STOP polling and reload this page ourselves.
// chrome.runtime.reload() fired from the busy worker does not reliably revive the MV3 service worker,
// so the worker-side tab reload may never run; reloading from the still-alive page is what guarantees
// a fresh content script re-opens the long-poll and wakes a fresh worker. Otherwise, re-open the poll.
// `hostname` is the page's own location.hostname: on messages.google.com the page reload is withheld
// (see isMessagesHost) -- the signal is still relayed to the worker and polling still stops.
function planAfterPoll(pollResult, hostname) {
  if (pollResult && pollResult.reload) {
    return { relayReload: true, reloadPage: !isMessagesHost(hostname), repoll: false };
  }
  return { relayReload: false, reloadPage: false, repoll: true };
}

// Pace a wait from the SERVICE WORKER rather than a page timer. Chrome's intensive timer throttling clamps a
// chained setTimeout (chain depth >= 5) in a background tab hidden over 5 minutes to about once a MINUTE, which
// stretched the chat backfill's poll loops to tens of minutes and wedged it (a2795 M22). The worker is not
// tab-throttled, so it replies after its OWN setTimeout(ms) and the wait runs at real wall-clock time even while
// this tab is throttled. Any content script's background poll loop should pace with this instead of setTimeout.
// Falls back to a page timer when the worker can't be reached or goes away before it answers: the wait still takes
// its time, or whatever it was giving the page to do would be judged at once and called undone. Module-scope (not
// in the IIFE) so node:test can cover it.
function bgTick(ms) {
  return new Promise(function (resolve) {
    try {
      chrome.runtime.sendMessage({ type: "BENTO_BG_TICK", ms: ms }, function () {
        if (chrome.runtime.lastError) setTimeout(resolve, ms);
        else resolve();
      });
    } catch (e) {
      void e;
      setTimeout(resolve, ms); // no worker channel (orphaned/suspended): a page timer is better than hanging
    }
  });
}

// The observed_at stamp for a read this content script is about to hand the worker to post (a2985): the
// ISO-8601 UTC time the read STARTED, taken before the first DOM query or network request whose result goes
// in the post -- never the time of posting, and for a scrolling list walk the start of the whole walk. The
// worker forwards it untouched and adds sent_at itself, so the server can age the read by sent_at -
// observed_at and only then let it overwrite a user action that came earlier. ``ms`` is the start, captured
// by the caller with Date.now() (read through the caller so a test harness that fakes the clock controls it);
// it defaults to now only for a read with no earlier start to point to. Module-scope so node:test can cover it.
function bentoObservedAt(ms) {
  return new Date(typeof ms === "number" ? ms : Date.now()).toISOString();
}

// A search drives the site's own page, which may wait to be drawn, and Chrome draws nothing in a tab nobody is looking
// at. For ``ms``, or until searchMode(0), search-mode.js runs what the page asks to have drawn. It does nothing in a tab
// that is being looked at (a2979).
function searchMode(ms) {
  window.postMessage({ bento: "bento-search-mode", ms: ms }, window.location.origin);
}

// In search mode, have the page take whatever matches ``selector`` as scrolled into view, once, whether or not anyone is
// looking at the tab. Name only what the search needs: a page may load more by it, or mark things seen.
function markSeen(selector) {
  window.postMessage({ bento: "bento-search-mode", seen: selector }, window.location.origin);
}

// --- Inline media capture (shared by every chat source) --------------------------------------------------
// One conversation mirror renders an attachment's image in the page (the app already decrypted/drew it); Bento
// reads those bytes and files them in its own media table so the reader shows them inline offline. The capture
// is source-neutral -- Google Messages and Facebook Messenger share it (a2795) -- so it lives here, once.

// One rendered image's src, but only a same-origin blob:/data: one (what the app decrypted in page), or one on the
// app's own image servers when the source names them in ``cdn`` (a regex). "" to skip.
function photoSrc(img, cdn) {
  var src = img.currentSrc || img.src || "";
  return /^(blob|data):/.test(src) || (cdn && cdn.test(src)) ? src : "";
}

// A blob's bytes as base64 (no data: prefix), or null when they can't be read; never rejects.
function blobBase64(blob) {
  return new Promise(function (resolve) {
    var reader = new FileReader();
    reader.onload = function () {
      var out = String(reader.result || "");
      var comma = out.indexOf(",");
      resolve(comma >= 0 ? out.slice(comma + 1) : null);
    };
    reader.onerror = function () { resolve(null); };
    reader.readAsDataURL(blob);
  });
}

// Read one rendered image's bytes as base64 (no data: prefix) with its mime, capped at ``maxBytes``. Best-effort:
// resolves null on anything not safely capturable (not an image, over-cap, fetch failed); never rejects, and
// never logs a byte or a URL. No cookie, login or referrer is sent with it, unless ``credentials`` is "same-origin":
// then the page's own site, and no other, sees the sign-in the page itself has there (a2935).
function capturePhoto(img, maxBytes, cdn, credentials) {
  return new Promise(function (resolve) {
    fetch(photoSrc(img, cdn), { credentials: credentials || "omit", referrerPolicy: "no-referrer" })
      .then(function (r) { return r.ok ? r.blob() : null; })
      .then(function (blob) {
        if (!blob || !blob.type || blob.type.indexOf("image/") !== 0 || blob.size > maxBytes) {
          resolve(null);
          return;
        }
        blobBase64(blob).then(function (data) { resolve(data === null ? null : { mime: blob.type, data: data }); });
      })
      .catch(function (err) { void err; resolve(null); });
  });
}

// Counts-only diagnostic for a photo-capture pass: how many images were tried and how many yielded bytes, so a
// broken capture path is observable without logging a URL or a byte. ``type`` names the source's pass.
function sendPhotoDiag(type, attempted, captured, skipped) {
  if (!attempted) return;
  chrome.runtime.sendMessage(
    {
      type: "BENTO_DIAG",
      diag: {
        type: type,
        attempted: attempted,
        captured: captured,
        failed: attempted - captured,
        skipped: skipped || 0,
        host: location.host
      }
    },
    function () { void chrome.runtime.lastError; }
  );
}

// enrich hook body shared by every source's scrape: attach captured image bytes to the rows about to be sent.
// ``opts`` = {refs (map of source_message_id -> [img]), mediaId(id,index), maxPerMsg, maxPerBatch, maxBytes,
// diagType, skipped, and optionally cdn (see photoSrc), credentials (see capturePhoto) and maxTotal, the most base64 characters in one batch}. Flattens to a task list capped per-message AND per-batch, captures SERIALLY so an
// image-heavy sweep can't burst many simultaneous fetches, mutates rows in place, and always resolves so a
// capture failure never drops the batch. A re-walk re-runs it, so stored messages pick up media (idempotent,
// content-addressed). Counts-only: never a byte or a URL.
function enrichPhotos(rows, opts) {
  var tasks = [];
  for (var i = 0; i < rows.length && tasks.length < opts.maxPerBatch; i++) {
    var imgs = opts.refs[rows[i].source_message_id];
    if (!imgs || !imgs.length) continue;
    rows[i].photos = rows[i].photos || [];
    var n = Math.min(imgs.length, opts.maxPerMsg);
    for (var j = 0; j < n && tasks.length < opts.maxPerBatch; j++) {
      tasks.push({ row: rows[i], img: imgs[j], index: j });
    }
  }
  if (!tasks.length) return Promise.resolve();
  var attempted = 0;
  var captured = 0;
  var total = 0;
  return tasks
    .reduce(function (chain, t) {
      return chain.then(function () {
        if (opts.maxTotal && total >= opts.maxTotal) return undefined;
        attempted++;
        return capturePhoto(t.img, opts.maxBytes, opts.cdn, opts.credentials).then(function (p) {
          if (p) {
            captured++;
            total += p.data.length;
            t.row.photos.push({ id: opts.mediaId(t.row.source_message_id, t.index), mime: p.mime, data: p.data });
          }
        });
      });
    }, Promise.resolve())
    .then(function () {
      sendPhotoDiag(opts.diagType, attempted, captured, opts.skipped);
      for (var k = 0; k < rows.length; k++) {
        if (rows[k].photos && !rows[k].photos.length) delete rows[k].photos;
      }
    });
}

// Content-based fingerprint so we only forward new or changed rows. Google Messages adds the unread
// flag, the sender and the reactions, which come and go on an old text: its one row per conversation is rewritten in place, so a text read on the phone
// changes nothing else, and without the flag Bento kept showing it unread (a2819). Other sources keep the
// shorter fingerprint, because a Gmail row that looks changed re-fetches its full source.
function rowSignature(source, msg) {
  var parts = [
    source,
    msg.source_message_id || "",
    msg.subject || "",
    msg.snippet || "",
    msg.date || ""
  ];
  if (source === "messages" || source === "linkedin") parts.push(msg.from_address || "");
  if (source === "messages" || source === "messenger" || source === "linkedin") {
    parts.push(JSON.stringify(msg.reactions || []));
  }
  // A text's place in its minute is known only once the minute is whole; it goes again then (a2819).
  // So does a reply whose quote drew after it was first read (a2945).
  if (source === "messages" && (msg.source_message_id || "").charAt(0) === "M") parts.push(msg.ts || "", msg.reply_to || "");
  // A share's card, a quoted message or a picture can draw after its row was first read; the row goes again then
  // (a2795).
  if (source === "messenger") parts.push(JSON.stringify(msg.media || []), msg.reply_to || "", msg.pictures || "");
  // Its picture can draw later too (a2913), and it may be heard first without its files (a2924).
  if (source === "linkedin") parts.push(msg.pictures || "", (msg.files || []).length || "");
  // Read or unread is part of a chat list row's state; Gmail's and Slack's reach Bento by their own reads.
  if (source === "messages" || source === "messenger" || source === "linkedin") parts.push(msg.unread ? "unread" : "");
  return parts.join("|");
}

// What the de-dup cache files a row under. A chat list row ("L…") is its conversation's latest state, so it goes
// under the conversation and only the state it was LAST in is held back: read, then unread, then read again is a
// change each time (a2819). So is a Google Messages or LinkedIn message, whose reactions come and go. Everything
// else keeps one entry per state ever sent, because the page draws one message in more than one state with nothing
// changed:
// - Gmail: a message listed in two views. Its read state and labels come from the inbox read, not from here.
// - Slack: a message in both the channel and its thread pane, which file it under different threads.
// - a Messenger bubble: drawn before its card, every time it scrolls back in. Only its reactions go by the last state.
function seenKey(source, msg) {
  var id = msg.source_message_id || "";
  var chat = source === "messages" || source === "messenger" || source === "linkedin";
  if (chat && id.charAt(0) === "L" && msg.source_thread_id) return "L" + msg.source_thread_id;
  if (source === "messenger") return rowSignature(source, Object.assign({}, msg, { reactions: [] }));
  return chat && id ? id : rowSignature(source, msg);
}

// Whether an error means this content script was orphaned: the extension reloaded out from under it, so
// every chrome.* call throws from now on and the script must stop for good.
function isContextInvalidated(err) {
  return /extension context invalidated/i.test(String((err && err.message) || err || ""));
}

// --- Loopback fetch, worker-proxied -------------------------------------------------------------
// Chrome's Local Network Access block stops a content script running on a public site (linkedin.com)
// from reaching 127.0.0.1, so the sync long-poll and its ack can no longer fetch Bento from the page.
// syncFetch tries the page's own fetch first, and the first time Chrome refuses it, falls back to the
// service worker (which holds host_permissions for the loopback origin and is not subject to the gate)
// and STICKS with the worker for every later call -- re-trying the page fetch would only re-pay the
// refusal each cycle. These are module-scope (not in the IIFE) so node:test can cover them.

// Once a page-side loopback fetch has been refused, every later one goes via the worker.
var loopbackViaWorker = false;

// A minimal Response stand-in built from the worker's {status, body} reply: enough for the long-poll's
// res.status, res.ok, res.json() and res.text(). json() on an empty body yields null, matching a
// server that answered 204/empty rather than throwing.
function loopbackResponse(status, body) {
  return {
    status: status,
    ok: status >= 200 && status < 300,
    json: function () { return Promise.resolve(JSON.parse(body && body.length ? body : "null")); },
    text: function () { return Promise.resolve(body || ""); },
  };
}

// Ask the service worker to fetch a Bento loopback URL on our behalf and wrap its {status, body} reply.
// Rejects on a dead channel or an orphaned context (so the caller's context-invalidated / network-error
// handling still fires) and on a worker-side fetch failure (relayed as {error}).
function workerFetch(url, opts) {
  return new Promise(function (resolve, reject) {
    var msg = { type: "BENTO_LOOPBACK", url: url, method: (opts && opts.method) || "GET" };
    try {
      chrome.runtime.sendMessage(msg, function (reply) {
        var lastErr = chrome.runtime.lastError;
        if (lastErr) { reject(new Error(lastErr.message || "worker loopback channel lost")); return; }
        if (!reply) { reject(new Error("worker loopback: no reply")); return; }
        if (reply.error) { reject(new Error(reply.error)); return; }
        resolve(loopbackResponse(reply.status, reply.body));
      });
    } catch (e) {
      // sendMessage throws synchronously when the extension context is gone: surface it so the caller
      // recognises the orphan and shuts down rather than backing off and retrying forever.
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

// Fetch a Bento loopback URL, page-first then worker-sticky. An HTTP error (e.g. 426) comes back as a
// real Response and must NOT trip the fallback -- only a network-level rejection (Local Network Access
// refusal, Bento down) does. An orphaned context is re-thrown so the caller shuts the poll down.
function syncFetch(url, opts) {
  if (loopbackViaWorker) return workerFetch(url, opts);
  return fetch(url, opts).catch(function (err) {
    if (isContextInvalidated(err)) throw err;
    loopbackViaWorker = true;
    return workerFetch(url, opts);
  });
}

// Run extract(i) for each index and hand each truthy result to onRow; a row whose extract THROWS is
// counted, not fatal (one malformed DOM row must never sink the whole scrape). Returns the failure
// count, which the counts-only diagnostic reports so a selector drift is observable. Pure and
// DOM-free, so the recovery/counting contract is unit-testable without a browser. Shared by every
// chat source that scrapes a list (a3073).
function bentoCollect(count, extract, onRow) {
  var fails = 0;
  for (var i = 0; i < count; i++) {
    try {
      var row = extract(i);
      if (row) onRow(row);
    } catch (e) {
      fails++;
    }
  }
  return fails;
}

// The inbox-truth removal floor for a drawn conversation list, as epoch SECONDS, or null when no removal
// is safe. The list is recency-ordered from the top, so once the top is drawn every conversation NOT drawn
// is older than the oldest drawn row: a floor there keeps virtualised rows safe while a deleted (newer, now
// absent) one drops out. Each time rounds UP to its label's coarseness (a clock -> the whole minute, else
// the whole day) so no off-screen row sharing it is swept. A PINNED row is EXCLUDED, not aborting. Returns
// null when still untrustworthy: empty, all-pinned, or no parseable time. The source supplies how a label
// line is normalized (normWhen) and parsed (parseWhen); the floor algorithm is shared (a3073). DST-safe
// (Date arithmetic, not a fixed +86400). Pure and DOM-free.
function bentoRemovalFloor(rows, nowDate, normWhen, parseWhen) {
  var list = Array.isArray(rows) ? rows : [];
  if (!list.length) return null;
  var floor = null;
  for (var i = 0; i < list.length; i++) {
    var r = list[i] || {};
    if (r.pinned) continue;
    var t = normWhen(r.whenText);
    var base = parseWhen(t, nowDate);
    if (base === null) continue;
    var minuteCoarse = /^\d{1,2}:\d{2}\s*(AM|PM)?$/i.test(t);
    var c;
    if (minuteCoarse) { c = base + 60; }
    else { var d = new Date(base * 1000); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + 1); c = Math.floor(d.getTime() / 1000); }
    if (floor === null || c < floor) floor = c;
  }
  return floor;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    isContextInvalidated: isContextInvalidated,
    rowSignature: rowSignature,
    seenKey: seenKey,
    planAfterPoll: planAfterPoll,
    isMessagesHost: isMessagesHost,
    RELOAD_SELF_DELAY_MS: RELOAD_SELF_DELAY_MS,
    bgTick: bgTick,
    observedAt: bentoObservedAt,
    searchMode: searchMode,
    markSeen: markSeen,
    photoSrc: photoSrc,
    capturePhoto: capturePhoto,
    blobBase64: blobBase64,
    enrichPhotos: enrichPhotos,
    collect: bentoCollect,
    removalFloor: bentoRemovalFloor,
    syncFetch: syncFetch,
    workerFetch: workerFetch,
    loopbackResponse: loopbackResponse,
    // Test hooks: inspect and reset the module-scope stickiness between cases.
    _loopbackViaWorker: function () { return loopbackViaWorker; },
    _resetLoopback: function () { loopbackViaWorker = false; },
  };
}

(function () {
  "use strict";

  // Required under node:test (no browser) only for the pure exports above; skip all browser wiring so
  // requiring the file never touches window.
  if (typeof window === "undefined") return;

  // True once this copy's extension is gone: its runtime.id throws or is undefined then. Reads the runtime
  // this copy STARTED with, so an orphan never mistakes a replacement's live connection for its own.
  var ownRuntime = chrome.runtime;
  function isContextGone() {
    try {
      return !ownRuntime || !ownRuntime.id;
    } catch (e) {
      return true;
    }
  }

  // Re-injection guard: the service worker may inject these files into a tab
  // that already loaded them from the manifest. One LIVE copy per world: a copy
  // that has shut down, or whose extension was reloaded, does not block its replacement,
  // and neither does one from a build too old to have alive().
  if (window.Bento && window.Bento.alive && window.Bento.alive()) return;
  var orphaned = false;

  var MAX_ROWS = 200;
  var FETCHED_MAX_CHARS = 32 * 1024 * 1024;
  var FETCHED_MAX_ROWS = 5 * MAX_ROWS;
  var OBSERVER_DEBOUNCE_MS = 600;
  var LINE_AGAIN_MS = 10 * 60 * 1000;

  // Phone-refresh long-poll held by the content script (see file header). The extension's
  // version rides along as ?v=, so the container knows which build is installed and when it
  // last checked in (Settings flags a stale extension).
  var EXT_VERSION =
    (chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version) || "";
  var SYNC_WAIT_URL =
    "http://127.0.0.1:8765/api/sync/wait?v=" + encodeURIComponent(EXT_VERSION);
  var SYNC_HANDLED_URL =
    "http://127.0.0.1:8765/api/sync/handled?v=" + encodeURIComponent(EXT_VERSION);
  var SYNC_ERROR_BACKOFF_MS = 3000;

  // Fetch a sync URL from this page, or through the worker once the page's own fetch was refused: Chrome's Local
  // Network Access blocks some sites (LinkedIn) from reaching 127.0.0.1, and the worker is not blocked.
  var viaWorker = false;
  function workerFetch(url, method) {
    return new Promise(function (resolve, reject) {
      chrome.runtime.sendMessage({ type: "BENTO_LOOPBACK", path: url.replace(/^https?:\/\/[^/]+/, ""), method: method || "GET" }, function (r) {
        if (chrome.runtime.lastError || !r || r.error) { reject(new Error((r && r.error) || "worker fetch failed")); return; }
        resolve({ status: r.status, ok: r.status >= 200 && r.status < 300, json: function () { return Promise.resolve(JSON.parse(r.body || "null")); } });
      });
    });
  }
  function syncFetch(url, opts) {
    if (viaWorker) return workerFetch(url, opts && opts.method);
    return fetch(url, opts).catch(function (err) {
      if (isContextInvalidated(err)) throw err;
      viaWorker = true;
      return workerFetch(url, opts && opts.method);
    });
  }

  function text(el) {
    if (!el) return "";
    var t = el.textContent;
    return t ? t.trim() : "";
  }

  function linesOf(body) { return String(body || "").trim().split(/\r\n?|\n/); }

  // Whether the box draws the message's ``wanted`` lines (linesOf) with every break where he put it. ``plain`` gives a
  // line's words in the form the platform compares them in. A message of one line has no break to lose.
  // A drawn line ends at a <br> or at the end of a block. A newline character inside the text is not a break: an editor
  // can hold it there and still drop it from the message it sends (a2933).
  function keepsLines(box, wanted, plain) {
    if (wanted.length < 2) return true;
    var lines = [];
    var line = null; // the one being read, null between lines
    function end() { lines.push(plain(line || "")); line = null; }
    (function walk(node) {
      if (node.tagName === "BR") { end(); return; }
      var block = /^(DIV|P|LI)$/.test(node.tagName || "");
      if (block && line !== null) end();
      var kids = node.childNodes || [];
      if (kids.length) Array.prototype.forEach.call(kids, walk);
      else {
        var words = node.tagName === "IMG" ? attr(node, "alt") : node.textContent; // an emoji can be a picture
        if (words) line = (line || "") + words;
      }
      if (block && line !== null) end();
    })(box);
    if (line !== null) end();
    return lines.join("\n").trim() === wanted.map(plain).join("\n");
  }

  function attr(el, name) {
    if (!el) return "";
    var v = el.getAttribute(name);
    return v ? v.trim() : "";
  }

  // First match within a root, null-safe on the root. Selectors are static
  // literals, so querySelector cannot throw.
  function q(root, sel) {
    return root ? root.querySelector(sel) : null;
  }

  // First clickable control under `root` whose accessible label (aria-label,
  // title, or text) matches `re` and not `excludeRe` (optional), else null.
  // Both chat content scripts use it to find the app's OWN row/menu controls by
  // label before actuating one -- never to synthesise a control it doesn't offer.
  function controlMatching(root, re, excludeRe) {
    if (!root || !root.querySelectorAll) return null;
    var els = root.querySelectorAll(
      "button,[role='menuitem'],[role='menuitemcheckbox'],[role='button'],a"
    );
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var label = (el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || "").trim();
      if (re.test(label) && !(excludeRe && excludeRe.test(label))) return el;
    }
    return null;
  }

  // Wire the page-side triggers for one source. `scrapeAll` returns
  // {account, messages:[...]} for every rendered row; de-dup happens here.
  // `enrich` is optional: an async hook given ONLY the post-de-dup rows about to
  // be sent, so a source can fetch extra per-row data (Gmail's full source) for
  // new/changed messages only. It mutates the rows in place and must resolve.
  function start(source, scrapeAll, enrich) {
    var seen = Object.create(null);
    var lineSentAt = Object.create(null); // chat -> when its list line last went
    // The full source already asked of Gmail for rows Bento then didn't store, by signature ("" when it gave none), so
    // that sending them again doesn't ask again: Gmail locks an account that asks too much. Dropped at the next batch
    // Bento stores. While Bento stays down, sources past FETCHED_MAX_CHARS are let go: those rows go without, and
    // Bento asks for their source itself later. Past FETCHED_MAX_ROWS the oldest row goes altogether.
    var fetched = new Map();
    var fetchedChars = 0;
    function keepFetched(sig, eml) {
      if (fetched.has(sig)) return;
      var kept = fetchedChars + eml.length <= FETCHED_MAX_CHARS ? eml : "";
      fetched.set(sig, kept);
      fetchedChars += kept.length;
      if (fetched.size <= FETCHED_MAX_ROWS) return;
      var oldest = fetched.keys().next().value;
      fetchedChars -= fetched.get(oldest).length;
      fetched.delete(oldest);
    }
    var debounceTimer = null;
    var observer = null;
    var stopped = false;
    // The server's per-process id from the last long-poll. When it changes, the server has restarted --
    // which a DB wipe or restore always entails -- so a full re-send reconciles our view with its (the
    // de-dup cache below would otherwise keep suppressing rows the server lost). null until first seen.
    var bootId = null;

    // An orphaned content script -- one left in a Gmail/Slack tab that was open across an extension
    // update -- loses its connection to the (now replaced) service worker. Such a script must shut down
    // completely rather than keep long-polling Bento forever: before this guard, orphans were the "extra
    // copies" hammering the 426 gate. isContextGone is checked before every poll/fetch; a 426 (that copy
    // is stale) and an "Extension context invalidated" throw trip it too.
    function shutdown() {
      if (stopped) return;
      stopped = true;
      orphaned = orphaned || isContextGone();
      try {
        if (observer) observer.disconnect();
      } catch (e) {
        void e;
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    }

    // `forceAll` sends every scraped row regardless of the de-dup cache, and skips the
    // per-row enrichment. The label sweep uses it: a row already stored from the inbox view
    // must still be re-sent when seen in a label view so the server records that label and
    // its (non-inbox) membership -- the content fingerprint does not include the view, so
    // de-dup would otherwise drop it. Re-fetching its full source is pointless (the server
    // keeps the stored eml), so enrichment is skipped to keep the sweep fast and light.
    // `onStored`, optional, is told whether Bento stored every row this pass sent; `withExtras` enriches
    // the rows even on a forceAll pass.
    function syncNow(manual, forceAll, reconcile, onStored, withExtras) {
      try {
        scrapeAndSend(manual, forceAll, reconcile, onStored, withExtras);
      } catch (err) {
        if (!isContextInvalidated(err)) throw err;
        orphaned = true;
        shutdown();
      }
    }

    function scrapeAndSend(manual, forceAll, reconcile, onStored, withExtras) {
      // An orphaned script (extension updated out from under this tab) must not scrape or send.
      if (stopped || isContextGone()) { shutdown(); return; }
      // Default reconcile to true for ordinary scrapes; the sweep passes false on inbox pages.
      if (reconcile === undefined) reconcile = true;
      // scrapeAll guards each row itself and never returns a silent default, so
      // a catastrophic failure here propagates rather than masquerading as an
      // empty inbox.
      // observed_at: when this read STARTED, taken right before the DOM scrape whose rows go in the batch
      // (a2985) -- a single snapshot read, so its start is just before scrapeAll(). Carried on the batch and
      // forwarded by the worker; the worker adds sent_at at the POST.
      var observedAt = bentoObservedAt(Date.now());
      var scraped = scrapeAll();
      var fresh = [];
      var bare = []; // the fresh rows nothing has been fetched for yet
      var drawn = Object.create(null); // key -> the states it is drawn in on this pass; two at once is no change
      for (var i = 0; i < scraped.messages.length; i++) {
        var sig = rowSignature(source, scraped.messages[i]);
        var key = seenKey(source, scraped.messages[i]);
        var states = drawn[key] || (drawn[key] = Object.create(null));
        // A chat's list line also goes again after a while, changed or not. Where a click of Bento's was lost there, the
        // line never changes, and Bento would go on showing what was clicked (a2985).
        var line = /^L./.test(key) && key === "L" + scraped.messages[i].source_thread_id;
        var due = line && !(Date.now() - lineSentAt[key] < LINE_AGAIN_MS);
        if (forceAll || due || !(states[sig] || (seen[key] && seen[key][sig]))) {
          if (line) lineSentAt[key] = Date.now();
          fresh.push(scraped.messages[i]);
          if (fetched.has(sig)) scraped.messages[i].eml = fetched.get(sig);
          else bare.push(scraped.messages[i]);
        }
        states[sig] = true;
      }
      Object.assign(seen, drawn);
      // A manual "sync now" still reports back (so the worker can confirm it);
      // automatic ticks with nothing new stay silent.
      if (!fresh.length && !manual && !forceAll) {
        if (onStored) onStored(true); // all of it was sent before
        return;
      }

      function send() {
        chrome.runtime.sendMessage(
          {
            type: "BENTO_BATCH",
            source: source,
            account: scraped.account || "",
            account_name: scraped.account_name || "",
            account_url: scraped.account_url || "",
            messages: fresh,
            labels: scraped.labels || [],
            undownloaded: scraped.undownloaded || null,
            view: scraped.view || "",
            observed_at: observedAt,
            // reconcile:false on a paged inbox page -- the sweep reconciles once at the end
            // over the complete set, so no single page archives the rest.
            reconcile: reconcile,
            manual: !!manual
          },
          function (reply) {
            // Reading lastError clears the "no response" warning.
            void chrome.runtime.lastError;
            // The worker answers only once Bento has stored the batch. Anything else, no answer included, means it was
            // lost (Bento down or refusing): forget it was sent, so the next pass re-sends it.
            if (reply && reply.ok === true) {
              fetched.clear();
              fetchedChars = 0;
              // Bento stored these but set their read mark aside, as Scott's own isn't confirmed yet: the next pass
              // sends them again, changed or not (a2985).
              var again = Array.isArray(reply.again) ? reply.again : [];
              fresh.forEach(function (row) {
                if (again.indexOf(row.source_message_id) !== -1) delete seen[seenKey(source, row)];
              });
            } else {
              fresh.forEach(function (row) {
                delete seen[seenKey(source, row)];
                if (source === "gmail" && !forceAll) keepFetched(rowSignature(source, row), row.eml);
              });
            }
            if (onStored) onStored(!!reply && reply.ok === true && reply.stored === fresh.length);
          }
        );
      }

      // Enrich the fresh rows (if the source asked for it) before sending; send
      // regardless of enrich success so a failed enrichment never drops a batch.
      // A forceAll (sweep) send skips enrichment -- see syncNow's note.
      if (enrich && bare.length && (!forceAll || withExtras)) {
        enrich(bare).then(send, send);
      } else {
        send();
      }
    }

    // Let the source-specific script drive a scrape+send of the current view (the sweep uses
    // this after navigating to each inbox page / label). opts.forceAll bypasses de-dup and
    // enrichment; opts.manual reports back even when nothing is new; opts.reconcile:false marks
    // a paged inbox page so the server does not reconcile off it.
    window.Bento.syncNow = function (opts) {
      opts = opts || {};
      syncNow(!!opts.manual, !!opts.forceAll, opts.reconcile !== false, opts.onStored, !!opts.enrich);
    };

    function schedule() {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(function () {
        debounceTimer = null;
        // A background scrape must never crash the tab: the DOM can be momentarily unreadable (mid-render, a
        // recycled node), and this fires unattended on every mutation, so a transient read throw is swallowed.
        try { syncNow(false); } catch (e) { void e; }
      }, OBSERVER_DEBOUNCE_MS);
    }

    // Trigger 1: the list mutates (new mail, navigation) -> debounced sync.
    observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true
    });

    // This is the tab Bento works through: keep it from being frozen. Chrome doesn't freeze a page that holds a Web Lock,
    // and one taken here counts as the page's own. It is held until the page goes, and nothing ever waits for it.
    var kept = false;
    chrome.runtime.onMessage.addListener(function (message) {
      if (!message || message.type !== "BENTO_KEEP_RUNNING" || kept || isMessagesHost(location.hostname)) return;
      kept = true;
      navigator.locks.request("keep-running-" + Math.random().toString(36).slice(2), function () { return new Promise(function () {}); })
        .catch(function (err) { kept = false; console.warn("Bento: couldn't keep this tab running", err); });
    });
    try {
      chrome.runtime.sendMessage({ type: "BENTO_PAGE_READY" }, function () { void chrome.runtime.lastError; });
    } catch (e) { void e; } // an old script after an extension update: the page is about to be reloaded

    // Trigger 2: the service worker pokes us (periodic alarm, manual toolbar
    // click) -> immediate sync.
    chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
      if (!message || message.type !== "BENTO_SCRAPE_NOW") return;
      syncNow(!!message.manual);
      sendResponse({ ok: true });
    });

    // Bento hands this tab something to do in a chat: its list line may come to say what it said when last sent, as
    // when he marked the chat unread and then read, and Bento waits to hear it. So each line goes again on the next
    // pass, and after that for as long as Bento asks for it (a3009).
    chrome.runtime.onMessage.addListener(function (message) {
      if (message && /^BENTO_(APPLY_ACTIONS|LI_RUN)$/.test(message.type)) lineSentAt = Object.create(null);
    });

    // The server asked the extension to reload. The worker will call chrome.runtime.reload(), but
    // that does not reliably revive the MV3 worker, so re-establish the pipeline from the page side:
    // after a short wait (for the extension to swap in its new build) reload this tab, so a fresh
    // content script re-opens the long-poll and its first scrape wakes a fresh worker -- no manual
    // chrome://extensions reload needed. Guarded so one reload signal reloads this tab exactly once.
    var selfReloadTimer = null;
    function scheduleSelfReload() {
      if (stopped || selfReloadTimer) return;
      // Never reload the Google Messages tab: one active web session only, and a reload can evict
      // Scott's pairing (#46). planAfterPoll already withholds reloadPage for this host; this is the
      // last guard so no path through scheduleSelfReload can ever reload messages.google.com.
      if (isMessagesHost(location.hostname)) return;
      selfReloadTimer = setTimeout(function () {
        try { location.reload(); } catch (e) { void e; }
      }, RELOAD_SELF_DELAY_MS);
    }

    // Trigger 3: hold a long-poll to the container, HERE in the persistent tab so
    // it survives (unlike the suspended MV3 worker). It resolves {sync:true} when
    // the web client's Refresh is hit -> scrape and send now; {sync:false} after
    // the server's timeout -> just re-open. Either way re-open immediately; on a
    // network error back off then re-open so the channel self-heals when Bento
    // returns. Multiple open tabs each hold one wait; the server wakes all and
    // ingest is idempotent, so that is fine.
    function longPoll() {
      // Stop entirely if this script was orphaned by an extension update: no context, no polling.
      if (stopped) return;
      if (isContextGone()) { shutdown(); return; }
      syncFetch(SYNC_WAIT_URL)
        .then(function (res) {
          // 426 = this copy is older than the served build. STOP everything -- disconnect the
          // observer and timers too, not just the poll -- and flag it (the worker shows a badge);
          // the stale copy must not keep driving the tab with old logic. The legitimate copy
          // upgrades itself via the worker's /api/version check.
          if (res.status === 426) {
            try {
              chrome.runtime.sendMessage({ type: "BENTO_OUTDATED" }, function () {
                void chrome.runtime.lastError;
              });
            } catch (e) { void e; }
            shutdown();
            return null; // stop: do not re-poll
          }
          if (!res.ok) throw new Error("sync/wait HTTP " + res.status);
          return res.json();
        })
        .then(function (data) {
          if (data === null) return; // outdated (426): stopped, do not re-poll
          // Server restart detection: on a changed boot id (a wipe/restore/restart), re-send every
          // scraped row once, bypassing the de-dup cache, so a server that lost rows repopulates on its
          // own instead of waiting for a manual tab reload. The first sighting just records the id.
          if (data && data.boot_id) {
            if (bootId !== null && bootId !== data.boot_id) {
              syncNow(false, true, true); // forceAll: ignore the "already sent" cache, reconcile the lot
            }
            bootId = data.boot_id;
          }
          if (data && data.sync) {
            syncNow(false);
            // A Bento Refresh also kicks the worker to run a quick add-only inbox-truth pass, so new
            // inbox mail (and fresh membership) shows at once -- the foreground scrape alone can't set
            // inbox membership. Best-effort; the worker debounces.
            try {
              chrome.runtime.sendMessage({ type: "BENTO_REFRESH" }, function () {
                void chrome.runtime.lastError;
              });
            } catch (refreshErr) {
              void refreshErr;
            }
            // Ack the refresh so the phone's Refresh reads "up to date" even when the scrape
            // had nothing new (otherwise the server waits, then reports "didn't respond").
            try {
              syncFetch(SYNC_HANDLED_URL, { method: "POST" }).catch(function (err) { console.warn("Bento: sync-ack failed", err);});
            } catch (ackErr) {
              void ackErr;
            }
          }
          // Server-queued sweep (web "Resync now" / Connectors / a dev-seat curl): relay it to the
          // worker, which runs the full or quick sweep. Best-effort; the worker guards against overlap.
          if (data && data.sweep) {
            try {
              chrome.runtime.sendMessage(
                { type: "BENTO_TRIGGER_SWEEP", full: data.sweep.full !== false,
                  account: data.sweep.account || "" },
                function () { void chrome.runtime.lastError; }
              );
            } catch (sweepErr) {
              void sweepErr;
            }
          }
          // Scott pressed "Open in Google Messages": the worker brings the tab he already has forward.
          if (data && data.open_messages) {
            chrome.runtime.sendMessage({ type: "BENTO_OPEN_MESSAGES", conversation: data.open_messages }, function () {
              void chrome.runtime.lastError;
            });
          }
          // Web-UI source controls parked by the server (Settings' Read now / Wake / Re-attach / Open tab /
          // Close duplicates): relay each to the worker, which acts on it. Several tabs each hold a poll and
          // relay the same control; the worker handles it idempotently and the server pruned to the newest.
          if (data && Array.isArray(data.control)) {
            data.control.forEach(function (c) {
              if (!c || !c.action) return;
              try {
                chrome.runtime.sendMessage({ type: "BENTO_SOURCE_CONTROL", control: c }, function () { void chrome.runtime.lastError; });
              } catch (ctlErr) { void ctlErr; }
            });
          }
          // Self-update: the server says a newer build is served (or Scott asked). Relay it to the
          // worker (which reloads the extension), then reload THIS page ourselves rather than re-poll
          // into an orphaned death -- the page-driven reload is what brings the worker back when
          // chrome.runtime.reload() fails to revive it (see scheduleSelfReload, planAfterPoll).
          var plan = planAfterPoll(data, location.hostname);
          if (plan.relayReload) {
            try {
              chrome.runtime.sendMessage({ type: "BENTO_RELOAD_EXTENSION" }, function () {
                void chrome.runtime.lastError;
              });
            } catch (reloadErr) {
              void reloadErr;
            }
          }
          if (plan.reloadPage) {
            scheduleSelfReload();
          }
          if (plan.repoll) {
            longPoll();
          }
        })
        .catch(function (err) {
          if (isContextInvalidated(err)) { orphaned = true; shutdown(); return; }
          console.warn("Bento: sync/wait poll failed", err);
          setTimeout(longPoll, SYNC_ERROR_BACKOFF_MS);
        });
    }
    longPoll();

    // Initial pass once the list has had a moment to render.
    schedule();
  }

  window.Bento = {
    MAX_ROWS: MAX_ROWS,
    text: text,
    linesOf: linesOf,
    keepsLines: keepsLines,
    attr: attr,
    q: q,
    controlMatching: controlMatching,
    bgTick: bgTick,
    observedAt: bentoObservedAt,
    searchMode: searchMode,
    markSeen: markSeen,
    photoSrc: photoSrc,
    capturePhoto: capturePhoto,
    blobBase64: blobBase64,
    enrichPhotos: enrichPhotos,
    collect: bentoCollect,
    removalFloor: bentoRemovalFloor,
    alive: function () { return !orphaned && !isContextGone(); },
    start: start
  };
})();
