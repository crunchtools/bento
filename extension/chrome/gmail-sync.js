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
// {bento: "gm-resp", id, ...} back. Kinds: "ready", "session", "mutate", "snooze", "list", "refresh".
// Matches a Gmail user-label id: a caret, x, underscore, then digits. System folders and categories
// are not user labels and carry no learnable id, so they are excluded. Top-level and exported so the
// parse runs under node:test; the browser wiring below is skipped when there is no window.
var USER_LABEL_TOKEN = /^\^x_\d+$/;

// Walk a parsed sync response for the label catalog: every array that holds exactly one user-label id
// and at least one plausible NAME pairs the id with the first such name, returning a {name: '^x_N'}
// map (first name wins per id). A plausible name is a single-line string with a letter that is not a
// token -- not a label id ('^...'), a message/thread/contact ref, or a '#rrggbb' colour; a nested
// label reads as its path ("Customers/Acme"), which still has letters. An array of label tokens only
// (a message's label list) has no name and yields no pair, so message rows never mislead it. The
// pairing is deliberately generous because a wrong guess is harmless: the server only caches a name
// that already maps a Gmail label for the account and ignores every other. Pure and exported for tests.
function scanLabelCatalog(root) {
  var pairs = {};
  var seen = {};
  (function walk(node) {
    if (!Array.isArray(node)) return;
    var ids = [];
    var names = [];
    node.forEach(function (v) {
      if (typeof v !== "string" || !v) return;
      if (USER_LABEL_TOKEN.test(v)) {
        ids.push(v);
      } else if (v.length < 256 && v.charAt(0) !== "^" && v.charAt(0) !== "#"
          && !/^(msg|thread|group|contact)-/.test(v) && /[A-Za-z]/.test(v) && v.indexOf("\n") < 0) {
        names.push(v);
      }
    });
    if (ids.length === 1 && names.length && !seen[ids[0]]) {
      seen[ids[0]] = true;
      if (!(names[0] in pairs)) pairs[names[0]] = ids[0];
    }
    node.forEach(walk);
  })(root);
  return pairs;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { scanLabelCatalog: scanLabelCatalog };
}

(function () {
  "use strict";
  if (typeof window === "undefined") return; // node:test loads this file for the pure helpers above
  if (window.__bentoGmailSync) return;
  window.__bentoGmailSync = true;

  var SYNC_RE = /\/sync\/u\/\d+\/i\/(s|bv|fd)(\?|$)/;
  var session = null; // {url, headers} of Gmail's latest sync request
  var counter = 0;
  var READY_WAIT_MS = 10000;
  var RELOAD_DELAY_MS = 2000;
  var staleView = false; // Bento changed mail since this page loaded; reload before Scott reads it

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
  // The label name -> '^x_N' pairs seen so far this page, accumulated across every sync response. The
  // content script PULLS this (gm "labels") and feeds it to the id-learning the server already drives,
  // so an EMPTY label whose id a search can't find (a2821) still resolves. Pull, not push, so a fresh
  // load that scans before the content script is listening still hands over what it found. The count
  // the server learns per cycle already surfaces in its gmail-labels diagnostic, so nothing is logged
  // here -- no label name or id reaches the console.
  var discoveredLabels = {};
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
    // first sync stream and nowhere else Bento can reach, and fold the pairs into discoveredLabels. A
    // listener never clobbers Gmail's own onload; reading responseText is passive. Our own requests
    // ("__bentoOwn") are skipped. responseText throws for a non-text responseType, so it is guarded.
    if (match && !this.__bentoOwn) {
      var xhr = this;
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
        var pairs;
        try { pairs = scanLabelCatalog(JSON.parse(text)); } catch (err) { return; }
        Object.keys(pairs).forEach(function (name) { discoveredLabels[name] = pairs[name]; });
        observerStats.pairs = Object.keys(discoveredLabels).length;
      });
    }
    return origSend.apply(this, arguments);
  };

  // POST one body to /sync/u/N/i/<kind> with Gmail's own session headers. Resolves {status, text}.
  // A tab that has sent no sync request since this script loaded (a fresh load or a reload) has no
  // session yet. Gmail's own Refresh makes it send one, so press it and wait up to READY_WAIT_MS.
  function waitForSession() {
    if (session) return Promise.resolve();
    var button = Array.prototype.find.call(document.querySelectorAll('[act="20"]'), function (el) {
      return el.getClientRects().length > 0;
    });
    if (button) {
      ["mousedown", "mouseup", "click"].forEach(function (type) {
        button.dispatchEvent(new MouseEvent(type, { bubbles: true, view: window }));
      });
    }
    return new Promise(function (resolve) {
      var started = Date.now();
      (function check() {
        if (session || Date.now() - started >= READY_WAIT_MS) { resolve(); return; }
        setTimeout(check, 250);
      })();
    });
  }

  function post(kind, payload) {
    return waitForSession().then(function () { return new Promise(function (resolve) {
      if (!session) { resolve({ status: 0, text: "", error: "no Gmail session seen yet" }); return; }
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

  function idOf(value, prefix) {
    return typeof value === "string" && value.indexOf(prefix) === 0 ? value.slice(prefix.length) : "";
  }

  // Build one parsed thread row from an itemlist node. A thread entry is [subject, snippet, ts,
  // "thread-f:<id>", [message, ...], ...]; a message is ["msg-f:<id>", [1, email, name], ..., ts at 6,
  // ..., snippet at 9, labels at 10]. ``msgId`` pulls each message's decimal id -- normal mail strips
  // "msg-f:", drafts accept "msg-a:" too -- so parseThreads and parseDrafts share this one builder and
  // differ only in how they walk and gate the tree. A message whose id does not parse is dropped.
  function threadRow(node, thread, msgId) {
    return {
      thread: thread,
      subject: typeof node[0] === "string" ? node[0] : "",
      snippet: typeof node[1] === "string" ? node[1] : "",
      ts: typeof node[2] === "number" ? node[2] : 0,
      messages: node[4].map(function (m) {
        var from = Array.isArray(m[1]) ? m[1] : [];
        return {
          id: msgId(m[0]),
          email: typeof from[1] === "string" ? from[1] : "",
          name: typeof from[2] === "string" ? from[2] : "",
          ts: typeof m[6] === "number" ? m[6] : 0,
          snippet: typeof m[9] === "string" ? m[9] : "",
          labels: Array.isArray(m[10]) ? m[10].filter(function (l) { return typeof l === "string"; }) : []
        };
      }).filter(function (m) { return m.id; })
    };
  }

  function msgFId(value) { return idOf(value, "msg-f:"); }

  // Normal mail: a node with a "thread-f:" thread id and a "msg-f:" first message is a thread.
  function parseThreads(root) {
    var out = [];
    var seen = {};
    (function walk(node) {
      if (!Array.isArray(node)) return;
      var thread = idOf(node[3], "thread-f:");
      if (thread && Array.isArray(node[4]) && Array.isArray(node[4][0]) && msgFId(node[4][0][0])) {
        if (!seen[thread]) {
          seen[thread] = true;
          out.push(threadRow(node, thread, msgFId));
        }
        return;
      }
      node.forEach(walk);
    })(root);
    return out;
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
      threads = parseThreads(JSON.parse(text));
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

  // Strip "msg-f:" or "msg-a:" off a draft message id and keep the decimal remainder. Draft message
  // ids do not all use "msg-f:" the way normal mail does (a draft may be "msg-a:<id>"), so accept
  // either; "" for anything that matches neither (that message is then dropped).
  function draftMsgId(value) {
    return idOf(value, "msg-f:") || idOf(value, "msg-a:");
  }

  // Classify an id slot into a short, CONTENT-FREE prefix token for the shapes tally: the part up to
  // and including the first ":" of a "prefix:..." string, "(bare)" for a non-empty string with no
  // ":", "(none)" for anything absent or non-string. Carries a prefix only, never any id body.
  function shapeToken(value) {
    if (typeof value !== "string" || !value) return "(none)";
    var colon = value.indexOf(":");
    return colon >= 0 ? value.slice(0, colon + 1) : "(bare)";
  }

  // Draft-aware parse, kept separate from parseThreads so the normal path is untouched. Walks the
  // same itemlist tree but tolerates Gmail's draft id shapes, which differ from normal mail and are
  // not fully known: a message id may be "msg-a:" rather than "msg-f:", and a brand-new compose draft
  // may carry NO "thread-f:" thread id. Returns {threads, shapes}: threads has parseThreads' row
  // shape (thread "" when the node has no thread-f: id, so the content script falls it back to the
  // message id); shapes is a content-free tally of the id prefixes seen in node[3] and node[4][*][0]
  // of each candidate node, so the server can log what draft id shapes Gmail really uses without any
  // subject, snippet, address, name or raw id leaking out.
  function parseDrafts(root) {
    var out = [];
    var shapes = {};
    var seen = {};
    function tally(token) { shapes[token] = (shapes[token] || 0) + 1; }
    (function walk(node) {
      if (!Array.isArray(node)) return;
      if (Array.isArray(node[4]) && Array.isArray(node[4][0]) && draftMsgId(node[4][0][0])) {
        // Content-free id-shape tally over this candidate node's thread and message id slots.
        tally(shapeToken(node[3]));
        node[4].forEach(function (m) { tally(shapeToken(Array.isArray(m) ? m[0] : null)); });
        var thread = idOf(node[3], "thread-f:");
        var key = thread || draftMsgId(node[4][0][0]);
        if (!seen[key]) {
          seen[key] = true;
          out.push(threadRow(node, thread, draftMsgId));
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

    // The label name -> '^x_N' pairs this tab has seen in Gmail's own sync stream so far, plus the
    // content-free observer counts. The content script merges the pairs into the ids it learns, so a
    // label a search can't resolve (an empty one) still gets its id, and forwards the counts to the
    // worker diagnostic. A plain read of accumulated state; sends nothing to Gmail.
    labels: function () {
      return Promise.resolve({
        pairs: Object.assign({}, discoveredLabels),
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
        var messages = change.messages.map(function (m) { return "msg-f:" + m; });
        return [i + 2, ["thread-f:" + change.thread,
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
      var thread = "thread-f:" + req.thread;
      var latest = "msg-f:" + req.latest;
      var messages = (Array.isArray(req.messages) ? req.messages : []).map(function (m) { return "msg-f:" + m; });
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

    // A Gmail search in one request: the list request Gmail sends for a search (view type 123),
    // rebuilt for any query, since Gmail's inbox view sends a shape that takes none. Replies with
    // {status, threads: [{thread, subject, snippet, ts, messages: [{id, email, name, ts, snippet,
    // labels}]}]}, ids decimal.
    list: function (req) {
      var query = String(req.query || "");
      var count = Number(req.count) || 50;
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
        if (resp.status !== 200) return { status: resp.status, error: resp.error || "list failed" };
        // Draft mode (req.parse === "drafts") uses the draft-tolerant parse and also returns a
        // content-free id-shape tally; every other caller keeps the normal threads parse unchanged.
        if (req.parse === "drafts") {
          var drafts = parseDrafts(JSON.parse(resp.text));
          return { status: 200, threads: drafts.threads, shapes: drafts.shapes };
        }
        return { status: 200, threads: parseThreads(JSON.parse(resp.text)) };
      });
    },

    // Show Bento's changes in this tab. Gmail's page keeps its own copy of the mailbox and never
    // rereads a change this tab's session sent, and its Refresh fetches only new mail, so only a page
    // reload shows them. A hidden tab reloads when Scott next looks at it; a visible one reloads once
    // the reply to Bento is out. Never while a compose or reply is open.
    refresh: function () {
      staleView = true;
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
