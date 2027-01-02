// gmail-sync.js — runs in the MAIN world of every Gmail tab, at document_start.
//
// Bento reads and changes Gmail the way Gmail's own web client does: small requests to Gmail's sync
// service (/sync/u/N/i/...) sent from a tab Scott already has open. Nothing here opens a tab, loads a
// page or clicks a control. Opening hidden Gmail tabs to scrape and click got the account locked for
// unusual activity.
//
// Gmail's own requests carry the session headers (X-Gmail-BTAI, X-Framework-Xsrf-Token, X-Google-BTD,
// X-Gmail-Storage-Request). This script watches Gmail's requests, keeps the latest headers in this
// closure, and reuses them for Bento's requests. They never leave the page: the isolated content
// script gets only results (status codes and thread/message ids, senders, subjects, snippets, labels).
//
// The content script asks over window.postMessage ({bento: "gm-req", id, kind, ...}) and gets
// {bento: "gm-resp", id, ...} back. Kinds: "ready", "session", "labels", "mutate", "snooze",
// "draft", "list", "inInbox", "refresh". Unasked, it posts only {bento: "gm-mail", ids}: new inbox mail Gmail's page was told of.
// Matches a Gmail user-label id: a caret, x, underscore, then digits. System folders and categories
// are not user labels and carry no learnable id, so they are excluded. Top-level and exported so the
// parse runs under node:test; the browser wiring below is skipped when there is no window.
var USER_LABEL_TOKEN = /^\^x_\d+$/;

// Walk a parsed sync response for the label catalog and return it as {'^x_N': path}. Gmail sends one
// row per user label, [id, full path, ...], in the first "s" response of a page load (seen live on a
// 20-label and a 1,014-label account, a2821; every row matched the sidebar's path). Only that shape
// counts, id first and path second, because Bento stores these ids and labels real mail with them: a
// looser match could tie an id to a subject line. A message's own label list holds tokens only, so it
// never matches. Pure and exported for tests.
function scanLabelCatalog(root) {
  var catalog = {};
  (function walk(node) {
    if (!Array.isArray(node)) return;
    if (typeof node[0] === "string" && USER_LABEL_TOKEN.test(node[0])
        && typeof node[1] === "string" && node[1] && node[1].charAt(0) !== "^") {
      catalog[node[0]] = node[1];
      return;
    }
    node.forEach(walk);
  })(root);
  return catalog;
}

// The most conversations to ask Gmail for in one list. It never returns more than 250, and at 250 it says
// there is no more even when there is (seen live on a longer Trash). Below that its answer is right.
var LIST_MAX = 249;

// Whether a list response holds everything that matched. Gmail puts 1 in slot 3 when there is more and 0
// when there isn't; anything else is an answer Bento can't read, so it counts as cut off and nothing is
// removed on its word. Pure and exported for tests.
function listIsWhole(root) {
  return Array.isArray(root) && root[3] === 0;
}

// Whether a Gmail URL hash is the inbox: '#inbox' (optionally paged, '#inbox/p2'), or the bare app root
// (no hash), which opens the inbox too. Used to tell an Inbox-folder (fd) load from any other folder's,
// so only the real inbox fd is taken for inbox truth. Pure and exported for tests.
function isInboxHash(hash) {
  var h = String(hash || "").replace(/^#/, "");
  return h === "" || h === "inbox" || h.indexOf("inbox/") === 0;
}

// A hash's Inbox-folder capture bucket, or null when the hash is not part of the Inbox: 'primary' for the
// Inbox view (isInboxHash), or the category token ('promotions', ...) for one of Gmail's category TABS, which
// are inbox mail too. The fd folder capture spans all of them, so the inbox-truth it feeds covers the whole
// Inbox and not just Primary -- a thread under a non-Primary tab was otherwise never in the folder listing and
// so never restored (a2876). One snapshot is kept per bucket so each tab's fd load accumulates into the union
// instead of the last tab clobbering the others. Pure and exported for tests.
function inboxFolderBucket(hash) {
  var m = /^#?category\/([a-z]+)/i.exec(String(hash || ""));
  if (m) return m[1].toLowerCase();
  return isInboxHash(hash) ? "primary" : null;
}

// Drop the oldest keys of an insertion-ordered object until it holds at most ``max``. The content-script maps
// below would otherwise grow one entry per thread/message seen for the life of the tab -- a content script, with
// no MV3 worker recycle to clear them.
function capOldest(obj, max) {
  var keys = Object.keys(obj);
  for (var i = 0; i < keys.length - max; i++) delete obj[keys[i]];
}

var INBOX_LABELS_MAX = 2000;

// Keep what Gmail says of each message in ``threads``: whether it carries the inbox label. ``known`` is {thread id:
// {message id: true|false}}, by message because an answer may hold only some of a conversation's. A message that came
// with no labels at all says nothing. It is the only proof Bento takes that a drawn row is inbox mail: the address
// changes before the list does, and the lists of folders looked at earlier stay in the page, so rows of Sent can be
// read under "#inbox" (a2904). Bounded to the most-recently-seen threads (see capOldest); the reader only needs the
// threads Gmail is currently showing. Pure and exported for tests.
function noteInboxLabels(known, threads) {
  threads.forEach(function (t) {
    if (!t.thread) return;
    var touched = false;
    t.messages.forEach(function (m) {
      if (!m.labels.length) return;
      if (!known[t.thread]) known[t.thread] = Object.create(null);
      known[t.thread][m.id] = m.labels.indexOf("^i") >= 0;
      touched = true;
    });
    if (touched) {
      // Move a re-seen thread to the most-recent end (keeping its accumulated rows) so eviction drops the
      // least-recently-seen thread, never one Gmail is actively showing.
      var rows = known[t.thread];
      delete known[t.thread];
      known[t.thread] = rows;
    }
  });
  capOldest(known, INBOX_LABELS_MAX);
}

// The labels Gmail's own client puts on a draft it saves. The request below names no others.
var DRAFT_LABELS = ["^all", "^r", "^r_bt", "^io_im", "^io_imc3"];

// The request Gmail's own reply box sends to save or discard a draft (recorded from it, a2821), as one
// change to one conversation. ``req``: {op, draft, thread, parent, from, name, to, cc, subject, html, length,
// ts}, with thread and parent as Gmail's own ids. A new draft goes in slot 1 of the change, an edit of one
// in slot 13, and slot 9 takes one out. Those three are all this can build. Sending is a different request,
// with a token only Gmail's page can make, and none of that is here. null for anything that isn't exactly
// one of the three on a draft id of the kind Bento makes. Pure and exported for tests.
function draftRequest(req, now) {
  var nulls = function (n) { return new Array(n).fill(null); };
  if (!/^msg-a:r\d+$/.test(req.draft || "") || !/^thread-[af]:/.test(req.thread || "")) return null;
  var change;
  if (req.op === "discard") {
    change = nulls(9).concat([[req.draft]]);
  } else if ((req.op === "create" || req.op === "update") && /^msg-[af]:/.test(req.parent || "")) {
    var people = function (list) { return list.length ? list.map(function (a) { return [1, a]; }) : null; };
    var number = BigInt(req.draft.slice(7)).toString(36);
    var message = nulls(78);
    message[0] = req.draft;
    message[1] = [1, req.from, req.name || ""].concat(nulls(6), [req.from]);
    message[2] = people(req.to);
    message[3] = people(req.cc);
    message[6] = req.ts;
    message[7] = req.subject;
    message[8] = [null, [[0, req.html]], null, null, null, null, 1];
    message[10] = DRAFT_LABELS;
    message[15] = "<CA" + number + "-" + number + "@mail.gmail.com>";
    message[17] = req.ts;
    message[35] = nulls(5).concat([0]);
    message[36] = nulls(3).concat([0]);
    message[41] = 0;
    message[42] = [0, 0, req.length, null, 0];
    message[77] = [];
    change = nulls(req.op === "create" ? 1 : 13).concat([[message, req.parent, 1, null, [now]]]);
  } else {
    return null;
  }
  return [null, [[[2, [req.thread, change]]]], [1, now % 100000000, null, null, [null, 0], null, 1], [now, 2, now, 0, 77], 2];
}

(function () {
  "use strict";
  // Where a thread row and a message row carry the legacy hex id (see decimalId).
  var THREAD_HEX_SLOT = 19;
  var MESSAGE_HEX_SLOT = 55;
  // The parsers are pure: node:test loads this file for them, and stops before the browser wiring.
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { scanLabelCatalog: scanLabelCatalog, listIsWhole: listIsWhole, draftRequest: draftRequest,
      parseThreads: parseThreads, parseDrafts: parseDrafts, isInboxHash: isInboxHash,
      inboxFolderBucket: inboxFolderBucket, noteInboxLabels: noteInboxLabels,
      capOldest: capOldest, INBOX_LABELS_MAX: INBOX_LABELS_MAX,
      inboxFolderCapture: inboxFolderCapture, freshInboxFolder: freshInboxFolder,
      freshInboxFolderUnion: freshInboxFolderUnion };
  }
  if (typeof window === "undefined") return;
  if (window.__bentoGmailSync) return;
  window.__bentoGmailSync = true;

  var SYNC_RE = /\/sync\/u\/\d+\/i\/(s|bv|fd)(\?|$)/;
  var session = null; // {url, headers} of Gmail's latest sync request
  var counter = 0;
  var READY_WAIT_MS = 10000;
  var RELOAD_DELAY_MS = 2000;
  // How long a captured Inbox-folder snapshot stays usable. Past this it is stale -- Gmail may have changed
  // the folder since -- so it is not re-posted as inbox truth (a2862 gatehouse). Comfortably over a sweep
  // interval so an active tab's capture is always fresh, short enough that a stale one expires quickly.
  var INBOX_FOLDER_TTL_MS = 10 * 60 * 1000;
  var staleView = false; // Bento changed mail since this page loaded; reload before Scott reads it
  // Conversations from Gmail's own Inbox-folder (fd) loads, one snapshot per inbox bucket (Primary and each
  // category tab): {key: {threads, whole, at}}. The fd request is the one the Inbox page itself makes, read
  // off the LABEL index -- unlike the in:inbox SEARCH, which Gmail's search index can lag, hiding a thread the
  // Inbox still shows (a2862). The worker reads the UNION of the fresh buckets (gm "inboxFolder") to ADD back
  // any thread the search omits, covering the whole Inbox and not only the tab last viewed (a2876). Empty
  // until an inbox or category fd is seen.
  var inboxFolders = {};
  var inboxLabels = Object.create(null); // see noteInboxLabels: from every answer this page has had from Gmail
  // The inbox mail Bento has been told of from here, by id. Gmail's page hears of new mail within a second, whatever it
  // is showing, while the list Bento scrapes may not be on screen at all (a2938).
  var toldOf = Object.create(null);
  var NEW_MAIL_MS = 5 * 60 * 1000; // filed longer ago than this, it isn't news
  var TOLD_MAX = 5000; // far more than one NEW_MAIL_MS window of inbox mail; keeps toldOf from growing for the tab's life

  function reloadIfStale() {
    if (staleView && !document.querySelector('[g_editable="true"]')) location.reload();
  }
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) reloadIfStale();
  });

  var origOpen = XMLHttpRequest.prototype.open;
  var origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  var origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__bentoUrl = String(url || "");
    this.__bentoHeaders = {};
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (this.__bentoHeaders) this.__bentoHeaders[name] = value;
    return origSetHeader.apply(this, arguments);
  };
  // Gmail's label catalog as this page has seen it, {'^x_N': path}. Keyed by id so a label renamed
  // while the tab is open replaces its old path. The content script PULLS it (gm "labels"): a load that
  // scans before the content script is listening still hands over what it found. No label name or id
  // reaches the console.
  var labelCatalog = {};
  var catalogWhole = false; // the catalog holds every label, because Bento asked Gmail for the list
  // What Gmail posts to "s" when it starts with an empty cache; the answer holds every user label. Gmail
  // often starts from its cache and never sends it, so a tab can stay open for days without the list.
  var CATALOG_REQUEST = [[1, null, null, 0], null, [1, null, null, null, [null, 25], null, 1], [null, 0, null, 0], 1];
  // Content-free observability for the scan (a2821): top-level COUNTS only, never a name, an id or any
  // body. The content script reads these (gm "labels") and the worker logs them so a reload shows where
  // the chain breaks -- 0 responses means the hook never saw Gmail's stream, ids but 0 pairs means the
  // pairing walk is wrong. xIds is the distinct count of '^x_' tokens seen across every scanned body.
  var observerStats = { responses: 0, bytes: 0, pairs: 0 };
  var xIdsSeen = {};

  XMLHttpRequest.prototype.send = function (body) {
    var match = SYNC_RE.exec(this.__bentoUrl || "");
    if (match && !this.__bentoOwn && this.__bentoHeaders["X-Framework-Xsrf-Token"]) {
      session = { url: this.__bentoUrl, headers: Object.assign({}, this.__bentoHeaders) };
    }
    // Watch Gmail's own sync responses at load for the label catalog (name -> id), which rides the
    // first sync stream and nowhere else Bento can reach, and fold it into labelCatalog. A
    // listener never clobbers Gmail's own onload; reading responseText is passive. Our own requests
    // ("__bentoOwn") are skipped. responseText throws for a non-text responseType, so it is guarded.
    if (match && !this.__bentoOwn) {
      var xhr = this;
      var kind = match[1];
      xhr.addEventListener("load", function () {
        var text;
        try {
          if (xhr.responseType && xhr.responseType !== "text") return;
          text = xhr.responseText || "";
        } catch (err) { return; }
        if (!text) return;
        observerStats.responses += 1;
        observerStats.bytes += text.length;
        (text.match(/\^x_\d+/g) || []).forEach(function (t) { xIdsSeen[t] = true; });
        // Parse the response once for the label catalog. A body Bento can't read bails the passive observer
        // for this cycle, leaving the last good catalog in place -- the next sync stream refreshes it.
        var root;
        try {
          root = JSON.parse(text);
          Object.assign(labelCatalog, scanLabelCatalog(root));
          observerStats.pairs = Object.keys(labelCatalog).length;
        } catch (err) { return; }
        // When this is Gmail's own Inbox-folder (fd) load, capture its conversations so the worker can add
        // to the inbox truth any thread the in:inbox search omits (a2862). Its own try, so a capture failure
        // is COUNTED (observable in the diag, not silently indistinguishable from "no inbox fd this cycle")
        // and leaves the last good capture in place. rememberNativeIds here, not in the pure capture helper.
        try {
          var threads = parseThreads(root);
          noteInboxLabels(inboxLabels, threads);
          var fresh = [];
          threads.forEach(function (t) {
            t.messages.forEach(function (m) {
              // A message id's high bits are the millisecond Gmail filed it.
              if (toldOf[m.id] || m.labels.indexOf("^i") < 0 || Date.now() - Number(BigInt(m.id) >> 20n) > NEW_MAIL_MS) return;
              toldOf[m.id] = true;
              fresh.push(m.id);
            });
          });
          capOldest(toldOf, TOLD_MAX); // bound the told-set; a rare re-notify of an evicted fresh id is harmless (ingest is idempotent)
          if (fresh.length) window.postMessage({ bento: "gm-mail", ids: fresh }, location.origin);
          var snap = inboxFolderCapture(kind, location.hash, root, Date.now());
          if (snap) {
            snap.threads = rememberNativeIds(snap.threads);
            inboxFolders[snap.key] = snap;
          }
        } catch (err) {
          observerStats.inboxFolderErrors = (observerStats.inboxFolderErrors || 0) + 1;
          // The error KIND only (e.g. "SyntaxError", "TypeError"), so the diag says WHY the capture failed
          // without an error message that could echo response content into the log.
          observerStats.inboxFolderErrorKind = (err && err.name) || "Error";
        }
      });
    }
    return origSend.apply(this, arguments);
  };

  // POST one body to /sync/u/N/i/<kind> with Gmail's own session headers. Resolves {status, text}.
  // A tab that has sent no sync request since this script loaded (a fresh load or a reload) has no
  // session yet. Gmail's own Refresh makes it send one, so press it, once it is drawn (a page still loading has none
  // yet, a2986), and wait up to READY_WAIT_MS.
  function waitForSession() {
    if (session) return Promise.resolve();
    return new Promise(function (resolve) {
      var started = Date.now();
      var button = null;
      (function check() {
        if (session || Date.now() - started >= READY_WAIT_MS) { resolve(); return; }
        if (!button) {
          button = Array.prototype.find.call(document.querySelectorAll('[act="20"]'), function (el) {
            return el.getClientRects().length > 0;
          });
          if (button) {
            ["mousedown", "mouseup", "click"].forEach(function (type) {
              button.dispatchEvent(new MouseEvent(type, { bubbles: true, view: window }));
            });
          }
        }
        setTimeout(check, 250);
      })();
    });
  }

  function post(kind, payload) {
    return waitForSession().then(function () { return new Promise(function (resolve) {
      if (!session) { resolve({ status: 0, text: "", error: "no Gmail session seen yet", unsent: true }); return; }
      var url = new URL(session.url, location.href);
      url.pathname = url.pathname.replace(/\/i\/(s|bv|fd)$/, "/i/" + kind);
      var base = Number(url.searchParams.get("c") || 0);
      counter += 1;
      url.searchParams.set("c", String(base + counter));
      var xhr = new XMLHttpRequest();
      xhr.__bentoOwn = true;
      xhr.open("POST", url.toString(), true);
      Object.keys(session.headers).forEach(function (name) {
        xhr.setRequestHeader(name, session.headers[name]);
      });
      xhr.onload = function () { resolve({ status: xhr.status, text: xhr.responseText || "" }); };
      xhr.onerror = function () { resolve({ status: 0, text: "", error: "network error" }); };
      xhr.send(JSON.stringify(payload));
    }); });
  }

  // Gmail names the same mail two ways. Mail that arrived is "thread-f:<decimal>" / "msg-f:<decimal>".
  // Mail composed in Gmail -- a conversation Scott started, or his reply in someone else's -- is
  // "thread-a:r<n>" / "msg-a:r<n>", whose number is NOT the id Bento, the page and Gmail's links use.
  // Both rows carry that id too, as hex, in a fixed slot (see the slots above). Reading only the "f" form hid 43 of the last
  // 100 sent conversations and three in four sent messages from Bento (seen live, a2821).
  // The decimal id Bento uses for a native Gmail id, or "" when it can't be told.
  function decimalId(native, hex) {
    var parts = /^(?:thread|msg)-([af]):(.+)$/.exec(typeof native === "string" ? native : "");
    if (!parts) return "";
    if (parts[1] === "f") return /^\d+$/.test(parts[2]) ? parts[2] : "";
    return typeof hex === "string" && /^[0-9a-f]{10,16}$/.test(hex) ? BigInt("0x" + hex).toString() : "";
  }

  // Native ids of the "a" kind seen in any list this page read, by decimal id. A change must name mail
  // by its native id, or Gmail has no such message to change.
  var natives = {}; // "thread" or "msg" plus the decimal id -> the native id
  function rememberNativeIds(threads) {
    threads.forEach(function (t) {
      if (/^thread-a:/.test(t.native)) natives["thread" + t.thread] = t.native;
      t.messages.forEach(function (m) { if (/^msg-a:/.test(m.native)) natives["msg" + m.id] = m.native; });
    });
    return threads;
  }
  function nativeId(kind, decimal) { return natives[kind + decimal] || kind + "-f:" + decimal; }

  // Build one parsed thread row from an itemlist node. A thread entry is [subject, snippet, ts,
  // "thread-f:<id>", [message, ...], ...]; a message is ["msg-f:<id>", [1, email, name], ..., ts at 6,
  // ..., snippet at 9, labels at 10]. ``draft`` says which of its messages to keep: drafts (Gmail's ^r
  // label) or real mail. A thread holds both once a reply to it is started, and an unsent draft must
  // not read as a message of the conversation. A message whose id does not parse is dropped.
  function threadRow(node, draft) {
    return {
      thread: decimalId(node[3], node[THREAD_HEX_SLOT]),
      native: typeof node[3] === "string" ? node[3] : "",
      subject: typeof node[0] === "string" ? node[0] : "",
      snippet: typeof node[1] === "string" ? node[1] : "",
      ts: typeof node[2] === "number" ? node[2] : 0,
      messages: node[4].filter(Array.isArray).map(function (m) {
        var from = Array.isArray(m[1]) ? m[1] : [];
        return {
          id: decimalId(m[0], m[MESSAGE_HEX_SLOT]),
          native: m[0],
          email: typeof from[1] === "string" ? from[1] : "",
          name: typeof from[2] === "string" ? from[2] : "",
          ts: typeof m[6] === "number" ? m[6] : 0,
          snippet: typeof m[9] === "string" ? m[9] : "",
          labels: Array.isArray(m[10]) ? m[10].filter(function (l) { return typeof l === "string"; }) : []
        };
      }).filter(function (m) { return m.id && (m.labels.indexOf("^r") >= 0) === draft; })
    };
  }

  // A thread entry has its messages at 4, each led by a native message id.
  function isThreadNode(node) {
    return Array.isArray(node[4]) && Array.isArray(node[4][0]) && /^msg-[af]:/.test(node[4][0][0]);
  }

  // Normal mail: every conversation in the response with the real messages it holds.
  function parseThreads(root) {
    var out = [];
    var seen = {};
    (function walk(node) {
      if (!Array.isArray(node)) return;
      if (isThreadNode(node) && /^thread-[af]:/.test(node[3])) {
        var row = threadRow(node, false);
        if (row.thread && row.messages.length && !seen[row.thread]) {
          seen[row.thread] = true;
          out.push(row);
        }
        return;
      }
      node.forEach(walk);
    })(root);
    return out;
  }

  // The Inbox-folder snapshot to keep from one sync response, or null when the response is not an Inbox
  // folder load (not the fd endpoint, or the page is not on the inbox) and the caller should keep its last
  // good capture. ``now`` stamps the snapshot so freshInboxFolder can expire it. The fd request is the one
  // Gmail's Inbox page itself makes, off the LABEL index -- unlike the in:inbox SEARCH, which Gmail's search
  // index can lag, hiding a thread the Inbox still shows (a2862). The address may already say inbox while this
  // is another folder's answer, so only conversations Gmail labels as inbox are kept (a2904). Pure (no
  // rememberNativeIds side effect, so the caller does that) and exported for tests.
  function inboxFolderCapture(kind, hash, root, now) {
    if (kind !== "fd") return null;
    var bucket = inboxFolderBucket(hash);
    if (!bucket) return null;
    var threads = parseThreads(root).filter(function (t) {
      return t.messages.some(function (m) { return m.labels.indexOf("^i") >= 0; });
    });
    return { key: bucket, threads: threads, whole: listIsWhole(root), at: now };
  }

  // The captured Inbox folder if it is still fresh enough to act on, else null. A snapshot older than
  // ``ttlMs`` is stale -- Gmail may have changed the folder since, and re-posting a stale list as add-only
  // inbox truth would resurrect a thread archived after the capture (a2862 gatehouse) -- so it is not used.
  // Pure and exported for tests.
  function freshInboxFolder(snapshot, now, ttlMs) {
    return snapshot && now - snapshot.at <= ttlMs ? snapshot : null;
  }

  // The union of every still-fresh per-category Inbox-folder snapshot (a2876): the whole Inbox, not just the
  // tab Scott last had open. ``folders`` maps bucket key -> snapshot; threads are deduped by thread id so a
  // conversation listed under one tab is counted once, and a stale bucket (older than ``ttlMs``) is dropped
  // for the same gatehouse reason freshInboxFolder enforces. ``whole`` is false -- a union is never a single
  // complete page, and the folder read only ever ADDS (removals stay on the search path), so removal never
  // reads it. ``at`` is the OLDEST fresh bucket's, as the union is only as fresh as that: a thread archived since
  // must not come back by it (a2985). null when nothing fresh was captured. Pure and exported for tests.
  function freshInboxFolderUnion(folders, now, ttlMs) {
    var fresh = Object.keys(folders || {})
      .map(function (k) { return folders[k]; })
      .filter(function (s) { return s && now - s.at <= ttlMs; });
    if (!fresh.length) return null;
    var byThread = {};
    var at = 0;
    fresh.forEach(function (s) {
      if (!at || s.at < at) at = s.at;
      (s.threads || []).forEach(function (t) {
        if (t && t.thread && !byThread[t.thread]) byThread[t.thread] = t;
      });
    });
    return { threads: Object.keys(byThread).map(function (id) { return byThread[id]; }), whole: false, at: at };
  }

  // The affected conversations out of a mutate ("s") response, as a content-free
  // {decimalThreadId: [label,...]} map: each thread's labels are the UNION of its messages' labels
  // (so a label ANY message carries counts present, and a system label like ^i counts gone only when
  // NO message carries it -- the thread is out of the inbox when none of its messages is). Reuses
  // parseThreads to walk the itemlist tree the sync response echoes, then keeps only the label tokens,
  // dropping every content field (subject, snippet, sender). Returns undefined when the body is empty
  // or will not parse, so the caller falls back to trusting the HTTP status.
  function confirmLabels(text) {
    if (!text) return undefined;
    var threads;
    try {
      threads = rememberNativeIds(parseThreads(JSON.parse(text)));
      noteInboxLabels(inboxLabels, threads);
    } catch (err) {
      // A body that is not the itemlist JSON we expect: surface WHY (so a changed response shape is
      // visible in the console), then leave confirmation to the HTTP status rather than guess.
      console.warn("Bento: mutate response not parseable for confirmation", err);
      return undefined;
    }
    if (!threads.length) return undefined;
    var map = {};
    threads.forEach(function (t) {
      if (!t.thread) return;
      var labels = {};
      (t.messages || []).forEach(function (m) {
        (m.labels || []).forEach(function (l) { if (typeof l === "string") labels[l] = true; });
      });
      map[t.thread] = Object.keys(labels);
    });
    return Object.keys(map).length ? map : undefined;
  }

  // Classify an id slot into a short, CONTENT-FREE prefix token for the shapes tally: the part up to
  // and including the first ":" of a "prefix:..." string, "(bare)" for a non-empty string with no
  // ":", "(none)" for anything absent or non-string. Carries a prefix only, never any id body.
  function shapeToken(value) {
    if (typeof value !== "string" || !value) return "(none)";
    var colon = value.indexOf(":");
    return colon >= 0 ? value.slice(0, colon + 1) : "(bare)";
  }

  // Draft-aware parse, kept separate from parseThreads because a brand-new compose draft may carry no
  // thread id at all. Returns {threads, shapes}: threads has parseThreads' row shape, holding only the
  // drafts (thread "" when the node has none, so the content script falls it back to the message id);
  // shapes is a content-free tally of the id prefixes seen in node[3] and node[4][*][0] of each
  // candidate node, so the server can log what draft id shapes Gmail really uses without any subject,
  // snippet, address, name or raw id leaking out.
  function parseDrafts(root) {
    var out = [];
    var shapes = {};
    var seen = {};
    function tally(token) { shapes[token] = (shapes[token] || 0) + 1; }
    (function walk(node) {
      if (!Array.isArray(node)) return;
      if (isThreadNode(node)) {
        // Content-free id-shape tally over this candidate node's thread and message id slots.
        tally(shapeToken(node[3]));
        node[4].forEach(function (m) { tally(shapeToken(Array.isArray(m) ? m[0] : null)); });
        var row = threadRow(node, true);
        var key = row.messages.length ? row.thread || row.messages[0].id : "";
        if (key && !seen[key]) {
          seen[key] = true;
          out.push(row);
        }
        return;
      }
      node.forEach(walk);
    })(root);
    return { threads: out, shapes: shapes };
  }

  // One handler per request kind; each resolves the reply's fields.
  var HANDLERS = {
    // A tab that has sent no sync request since this script loaded has no session yet. Gmail's own
    // Refresh makes it send one, so press it and wait up to READY_WAIT_MS for the session.
    ready: function () {
      return waitForSession().then(function () { return { ready: !!session }; });
    },

    // Whether this tab has already seen one of Gmail's own sync requests, without pressing Refresh
    // or waiting. Lets the worker pick, among several tabs on one account, a tab that can act now.
    session: function () {
      return Promise.resolve({ session: !!session });
    },

    // The conversations from Gmail's own last Inbox-folder (fd) load -- the Inbox label view, which the
    // in:inbox search index can lag (a2862). The worker reads this to ADD to the inbox truth any thread
    // the search omits. {status:0} until an inbox fd load has been seen. This replays nothing: it hands
    // back what Gmail's own page already fetched, so it never makes a request of its own.
    inboxFolder: function () {
      var union = freshInboxFolderUnion(inboxFolders, Date.now(), INBOX_FOLDER_TTL_MS);
      if (!union) return Promise.resolve({ status: 0, error: "no fresh inbox folder load seen yet" });
      return Promise.resolve({ status: 200, whole: union.whole, threads: union.threads, at: union.at });
    },

    // Which of ``threads`` (decimal ids) Gmail has labelled as inbox, by what this page has heard: those with any
    // message there. Asks Gmail nothing.
    inInbox: function (req) {
      return Promise.resolve({ threads: req.threads.filter(function (thread) {
        var messages = inboxLabels[thread] || {};
        return Object.keys(messages).some(function (id) { return messages[id]; });
      }) });
    },

    // The label name -> '^x_N' pairs this tab has seen in Gmail's own sync stream so far, plus the
    // content-free observer counts. The content script hands every pair to the worker, so a label a
    // search can't resolve (an empty one) still gets its id, and forwards the counts to the worker
    // diagnostic. ``ask`` first requests the whole list from Gmail, one read per page load; without it
    // nothing is sent. ``whole`` in the reply means a label missing from pairs is not in Gmail.
    labels: function (req) {
      if (req.ask && !catalogWhole) {
        return post("s", CATALOG_REQUEST).then(function (resp) {
          if (resp.status !== 200) return { status: resp.status, error: resp.error || "label list failed" };
          labelCatalog = scanLabelCatalog(JSON.parse(resp.text));
          catalogWhole = true;
          return HANDLERS.labels({});
        });
      }
      var pairs = {};
      Object.keys(labelCatalog).forEach(function (id) { pairs[labelCatalog[id]] = id; });
      return Promise.resolve({
        pairs: pairs,
        whole: catalogWhole,
        stats: { responses: observerStats.responses, bytes: observerStats.bytes,
          xIds: Object.keys(xIdsSeen).length, pairs: observerStats.pairs }
      });
    },

    // Label changes on threads, the request Gmail sends for archive, delete, read, star and label.
    // Each change is {thread, messages, add, remove}; thread and messages are Gmail's decimal ids.
    // Gmail ignores a change that names no message, so the caller always passes the thread's messages.
    // The ``s`` response echoes the affected conversations with their NEW labels; we parse it into a
    // content-free {decimalThreadId: [label,...]} map (``confirm``, label tokens only) so the content
    // script can verify Gmail actually applied the change instead of trusting a bare 200 that changed
    // nothing. ``confirm`` is undefined (caller falls back to the HTTP status) when the body will not parse.
    mutate: function (req) {
      var changes = Array.isArray(req.changes) ? req.changes : [];
      var ops = changes.map(function (change, i) {
        var messages = change.messages.map(function (m) { return nativeId("msg", m); });
        return [i + 2, [nativeId("thread", change.thread),
          [null, null, null, null, null, null, [change.add, change.remove, messages]]]];
      });
      var now = Date.now();
      var payload = [null, [ops], [1, now % 100000000, null, null, [null, 0], null, 1], [now, 2, now, 0, 77], 2];
      return post("s", payload).then(function (resp) {
        return { status: resp.status, error: resp.error || "", confirm: confirmLabels(resp.text) };
      });
    },

    // Snooze one thread until wakeMs, the request Gmail's own Snooze sends: two ops in one post.
    // The first moves the thread out of the inbox into Snoozed (^t_z) over its messages; the second
    // sets the wake time on the thread's latest message, with the date in the browser's local time.
    // req: {thread, messages, latest, wakeMs}, ids decimal. Unsnooze is a plain mutate.
    snooze: function (req) {
      var thread = nativeId("thread", req.thread);
      var latest = nativeId("msg", req.latest);
      var messages = (Array.isArray(req.messages) ? req.messages : [])
        .map(function (m) { return nativeId("msg", m); });
      var wakeMs = Number(req.wakeMs);
      var wake = new Date(wakeMs);
      var now = Date.now();
      var nulls = function (n) { return new Array(n).fill(null); };
      var move = [["^t_z"], ["^i"], messages, now, null, null, null, null, [now]];
      var schedule = [[latest, "", null, Math.floor(wakeMs / 1000), 3, 2].concat(nulls(6), [now, null,
        [wake.getFullYear(), wake.getMonth() + 1, wake.getDate(),
          [wake.getHours(), wake.getMinutes(), wake.getSeconds()], 1, null, wakeMs], 1]),
        latest, null, null, null, [null, 1, null, null, [latest]], null, null, now, [now]];
      var ops = [
        [2, [thread, nulls(6).concat([move])]],
        [3, [thread, nulls(14).concat([schedule])]]
      ];
      var payload = [null, [ops], [1, now % 100000000, null, null, [null, 0], null, 1], [now, 2, now, 0, 77], 2];
      return post("s", payload).then(function (resp) {
        return { status: resp.status, error: resp.error || "" };
      });
    },

    // Save or discard one of Bento's own drafts (see draftRequest); thread and parent come as decimal ids.
    draft: function (req) {
      var payload = draftRequest(Object.assign({}, req, { thread: nativeId("thread", req.thread),
        parent: req.parent ? nativeId("msg", req.parent) : "" }), Date.now());
      if (!payload) return Promise.resolve({ status: 0, error: "not a draft request" });
      return post("s", payload).then(function (resp) { return { status: resp.status, error: resp.error || "" }; });
    },

    // A Gmail search in one request: the list request Gmail sends for a search (view type 123),
    // rebuilt for any query, since Gmail's inbox view sends a shape that takes none. Replies with
    // {status, whole, threads: [{thread, subject, snippet, ts, messages: [{id, email, name, ts, snippet,
    // labels}]}]}, ids decimal; ``whole`` is false when the list was cut off (see listIsWhole).
    list: function (req) {
      var query = String(req.query || "");
      var count = Math.min(Number(req.count) || 50, LIST_MAX);
      var now = Date.now();
      var tzOffsetMs = -new Date().getTimezoneOffset() * 60000;
      var options = [null, null, null, null, 0, null, null, null, null, null, null, now, tzOffsetMs,
        null, null, null, null, null, null, null, null, null, null, 0, 0, 0, 0];
      var client = [1, 0, 0, null, null, 0, 1, crypto.randomUUID().toUpperCase(), null, 1, null, null, 1,
        null, 1, null, null, null, null, null, 0];
      var payload = [[123, count, null, query, options, "itemlist-ViewType(123)-1", 1, 2000, null, 0, null,
        null, null, 1, null, client, null, null, 1, null, null, 0, 1, 0, [[[2, count]]], 0, 0, null, null,
        null, null, null, [now, null, null, 738]], null, [0, 5, null, null, 1, 1, 1]];
      return post("bv", payload).then(function (resp) {
        if (resp.status !== 200) return { status: resp.status, error: resp.error || "list failed", unsent: !!resp.unsent };
        // Draft mode (req.parse === "drafts") uses the draft-tolerant parse and also returns a
        // content-free id-shape tally; every other caller keeps the normal threads parse unchanged.
        var root = JSON.parse(resp.text);
        var whole = listIsWhole(root);
        if (req.parse === "drafts") {
          var drafts = parseDrafts(root);
          return { status: 200, whole: whole, threads: rememberNativeIds(drafts.threads), shapes: drafts.shapes };
        }
        var threads = rememberNativeIds(parseThreads(root));
        noteInboxLabels(inboxLabels, threads);
        return { status: 200, whole: whole, threads: threads };
      });
    },

    // Add an emoji reaction to one message. Gmail sends a reaction as a small reply carrying the emoji, and this is the
    // request its own page sends (recorded from it, a2942): one change adds that reply, addressed to the other person on
    // the mail, and one marks the message as answered. Gmail turns it down (400) without the recipient, the subject
    // and, in slot 15, the Message-ID of the mail it answers, so those are read from the conversation first. Sending the
    // same id again leaves one reaction (tried live), so a try nobody heard of can be repeated. There is NO remove.
    // req: {thread, parent, emoji, from, gmail_id}, thread and parent decimal. ``unsent``: nothing went out.
    react: function (req) {
      var thread = nativeId("thread", req.thread);
      var parent = nativeId("msg", req.parent);
      var nulls = function (n) { return new Array(n).fill(null); };
      // Why Gmail turned a request down: the HTTP status, then what its answer says without the markup, cut short.
      // Without this a refusal reached Bento blank.
      var refusal = function (resp) {
        if (resp.error || resp.status === 200) return resp.error || "";
        var said = resp.text.replace(/^\)\]\}'/, "").replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, " ")
          .replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
        return "Gmail answered " + resp.status + (said ? ": " + said : " and gave no reason");
      };
      return post("fd", [[[thread, 1]], 1]).then(function (read) {
        if (read.status !== 200) return { status: read.status, error: refusal(read), unsent: true };
        // The message is there twice: a row with its sender (1) and Message-ID (39), and [id, body], the body with the
        // To (0) and Cc (1) lists and the subject (4).
        var row = null;
        var body = null;
        (function walk(node) {
          if (!Array.isArray(node)) return;
          if (node[0] === parent && typeof node[39] === "string") row = node;
          else if (node[0] === parent && node.length === 2 && Array.isArray(node[1])) body = node[1];
          else node.forEach(walk);
        })(JSON.parse(read.text));
        // 404 and 422 are Bento's own words here, for a refusal no second try would change.
        if (!row || !body) return { status: 404, error: "Gmail doesn't show the message to react to", unsent: true };
        var me = String(req.from || "").toLowerCase();
        var people = [row[1]].concat(body[0] || [], body[1] || [])
          .filter(function (p) { return Array.isArray(p) && typeof p[1] === "string"; });
        var others = people.filter(function (p, i) {
          var address = p[1].toLowerCase();
          return address !== me && people.findIndex(function (q) { return q[1].toLowerCase() === address; }) === i;
        });
        if (!me || others.length !== 1) {
          return { status: 422, error: "Bento can only react to Gmail mail between you and one other person", unsent: true };
        }
        var self = people.find(function (p) { return p[1].toLowerCase() === me; });
        var name = (self && self[2]) || req.from;
        var now = Date.now();
        var message = nulls(78);
        message[0] = req.gmail_id;
        message[1] = [1, req.from, name].concat(nulls(6), [req.from]);
        message[2] = [[1, others[0][1], others[0][2] || ""]];
        message[6] = now;
        message[7] = /^re:/i.test(body[4] || "") ? body[4] : "Re: " + (body[4] || "");
        // Escape the emoji into the HTML the same way the name is, even though the server's is_single_emoji
        // already vets it: defence in depth, so a crafted req.emoji can't inject markup if that ever loosens.
        message[8] = [null, [[0, '<div><p style="font-size:50px;margin-top:0;margin-bottom:0;">'
          + req.emoji.replace(/&/g, "&amp;").replace(/</g, "&lt;")
          + '</p><p style="margin-top:10px;margin-bottom:0;">' + name.replace(/&/g, "&amp;").replace(/</g, "&lt;")
          + " reacted via Gmail</p></div>"]], null, null, null, null, 1];
        message[10] = ["^all", "^pfg", "^f_bt", "^f_btns", "^f_cl"];
        message[15] = row[39];
        message[17] = now;
        message[41] = 0;
        message[70] = [req.emoji];
        message[74] = 4; // a reaction
        message[77] = [];
        var ops = [
          [2, [thread, [null, [message, parent, 1, null, [now]]]]],
          [3, [thread, nulls(6).concat([[["^io_re"], ["^io_fwd"], [parent]]])]]
        ];
        return post("s", [null, [ops], [1, now % 100000000, null, null, [null, 0], null, 1], [now, 2, now, 0, 77], 2])
          .then(function (resp) { return { status: resp.status, error: refusal(resp), unsent: !!resp.unsent }; });
      });
    },

    // Show Bento's changes in this tab. Gmail's page keeps its own copy of the mailbox and never
    // rereads a change this tab's session sent, and its Refresh fetches only new mail, so only a page
    // reload shows them. A hidden tab reloads when Scott next looks at it; a visible one reloads once
    // the reply to Bento is out. Never while a compose or reply is open.
    refresh: function () {
      staleView = true;
      // Bento just changed mail, so the captured Inbox folders predate the change: drop them all rather than
      // re-post a pre-change list that could re-add a thread Bento just archived (a2862). The next inbox fd
      // loads recapture current ones.
      inboxFolders = {};
      if (!document.hidden) setTimeout(function () { reloadIfStale(); }, RELOAD_DELAY_MS);
      return Promise.resolve({ refreshed: !document.hidden });
    }
  };

  window.addEventListener("message", function (event) {
    var req = event.data;
    if (event.source !== window || !req || req.bento !== "gm-req" || !HANDLERS[req.kind]) return;
    HANDLERS[req.kind](req).catch(function (err) {
      return { status: 0, error: String(err) };
    }).then(function (fields) {
      window.postMessage(Object.assign({ bento: "gm-resp", id: req.id }, fields), location.origin);
    });
  });
})();
