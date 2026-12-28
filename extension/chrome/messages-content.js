// messages-content.js — Bento Google Messages scraper (https://messages.google.com/*).
//
// Loads after common.js in the same ISOLATED world and registers a "messages" source. Reads the
// rendered conversation LIST (one row per conversation) and the OPEN conversation's messages from
// the DOM -- the Slack model -- and sends nothing but message fields. The Messages web client
// encrypts its own network traffic and limits concurrent web sessions, so Bento never issues a
// Messages RPC and never opens, reloads or focuses a tab (issue #46): it reads only what the tab
// Scott already has open has already decrypted and drawn. No token, cookie or pairing secret is
// ever read or sent; message text and phone numbers never enter a log (diags carry counts only).
//
// DOM map (captured live, spec 002 T1):
//   conversation list : mws-conversation-list-item > a.list-item[href="/web/conversations/<id>"]
//                       name    = [data-e2e-conversation-name]
//                       unread  = a[data-e2e-is-unread="true"]
//                       group   = mws-group-avatar present (vs mws-conversation-avatar)
//                       snippet = mws-conversation-snippet
//   open conversation : mws-message-wrapper (skip mws-tombstone-message-wrapper)
//                       text    = mws-text-message-part / .text-msg-content
//                       self    = an .outgoing class on/under the wrapper (else incoming)
//                       time    = mws-absolute-timestamp / mws-relative-timestamp (TEXT only -- the
//                                 client exposes NO machine-readable timestamp, so time is parsed
//                                 best-effort from the rendered text; see parseWhen)
//
// The pure helpers and row builders below sit at module scope (no DOM), so they are unit-testable
// under node exactly like content.js; the IIFE does the DOM reading and calls them.

var MESSAGES_SNIPPET_LEN = 200;

// The one fixed Messages account. The page does not expose Scott's own number (T1), and the pairing
// session is never an identity, so every text files under this single account. Kept in step with
// src/bento/models.py MESSAGES_ACCOUNT, which routes it to the personal summary provider, fail-closed.
var MESSAGES_ACCOUNT = "messages";
var MESSAGES_ACCOUNT_NAME = "Messages";

function bentoMsgToSnippet(body) {
  var one = (body || "").replace(/\s+/g, " ").trim();
  return one.length > MESSAGES_SNIPPET_LEN ? one.slice(0, MESSAGES_SNIPPET_LEN) : one;
}

// Google Messages prefixes a conversation's LIST preview with "You: " when the latest line is one
// Scott sent. Detect that, and strip the prefix from displayed text. True only for the list preview;
// the open conversation marks an outgoing bubble structurally (f.outgoing), so this never applies
// there. The match is "You:" followed by whitespace (the snippet is already collapsed and trimmed).
var BENTO_MSG_YOU_PREFIX = /^You:\s/;
function bentoMsgIsOwnPreview(snippet) {
  return BENTO_MSG_YOU_PREFIX.test(snippet || "");
}
function bentoMsgStripYouPrefix(snippet) {
  return (snippet || "").replace(/^You:\s+/, "");
}

function bentoMsgFirstLineOf(body) {
  var lines = (body || "").split("\n");
  for (var i = 0; i < lines.length; i++) {
    var ln = lines[i].replace(/\s+/g, " ").trim();
    if (ln) return ln.length > MESSAGES_SNIPPET_LEN ? ln.slice(0, MESSAGES_SNIPPET_LEN) : ln;
  }
  return "";
}

// A short, stable, COLON-FREE hash. source_message_id must carry no colon: the server's
// set_inbox_truth splits an id at its first colon to match message_id, so a colon would misalign it.
function bentoMsgHash(s) {
  var h = 5381;
  var str = String(s || "");
  for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// The conversation id out of a "/web/conversations/<id>" href (or path). "" when absent.
function bentoMsgConvIdFromHref(href) {
  var m = (href || "").match(/conversations\/([^/?#]+)/);
  return m ? m[1] : "";
}

// Parse the rendered time text to epoch SECONDS, best-effort and STABLE for a given text (the client
// exposes no machine time). Absolute forms (a clock time today, a weekday this week, a month/day, a
// numeric date) parse to a fixed past instant, which is what the archive guard and ordering need.
// Returns null for empty or a drifting relative form ("2 min", "now") -- the server then orders that
// row by received_at. ``nowDate`` is injectable so tests are deterministic.
function bentoMsgParseWhen(s, nowDate) {
  var t = (s || "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  var now = nowDate || new Date();
  var mdy = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/); // numeric date: M/D/YY or M/D/YYYY
  if (mdy) {
    var yy = parseInt(mdy[3], 10);
    if (yy < 100) yy += 2000;
    var dt = new Date(yy, parseInt(mdy[1], 10) - 1, parseInt(mdy[2], 10));
    return isNaN(dt.getTime()) ? null : Math.floor(dt.getTime() / 1000);
  }
  var clock = t.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i); // 2:47 PM or 14:47 -> today
  if (clock) {
    var h = parseInt(clock[1], 10);
    var min = parseInt(clock[2], 10);
    var ap = (clock[3] || "").toUpperCase();
    if (ap === "PM" && h < 12) h += 12;
    if (ap === "AM" && h === 12) h = 0;
    var c = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, min);
    return Math.floor(c.getTime() / 1000);
  }
  var md = t.match(/^([A-Za-z]{3,})\s+(\d{1,2})$/); // "Dec 25"
  if (md) {
    var mi = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
      .indexOf(md[1].slice(0, 3).toLowerCase());
    if (mi >= 0) {
      var m2 = new Date(now.getFullYear(), mi, parseInt(md[2], 10));
      if (m2.getTime() > now.getTime() + 86400000) m2 = new Date(now.getFullYear() - 1, mi, parseInt(md[2], 10));
      return Math.floor(m2.getTime() / 1000);
    }
  }
  var days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  var wd = days.indexOf(t.slice(0, 3).toLowerCase());
  if (wd >= 0) { // a weekday this week, at most 6 days back
    var back = (now.getDay() - wd + 7) % 7;
    if (back === 0) back = 7;
    var d2 = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    return Math.floor(d2.getTime() / 1000);
  }
  if (/^yesterday$/i.test(t)) {
    var y2 = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    return Math.floor(y2.getTime() / 1000);
  }
  return null; // relative/unrecognised -> server falls back to received_at
}

// The inbox-truth removal floor for a drawn Messages list, as epoch SECONDS, or null when no removal is
// safe. The list is recency-ordered from the top, so once the top is drawn every conversation NOT drawn
// is older than the oldest drawn row: a floor there keeps virtualised rows safe while a deleted (newer,
// now absent) one drops out. Each time rounds UP to its label's coarseness (a clock -> the whole minute,
// else the whole day) so no off-screen row sharing it is swept. A PINNED row is EXCLUDED, not aborting:
// pins sit out of recency order so never anchor the floor, and being always drawn are never swept anyway.
// Returns null when still untrustworthy: empty, all-pinned, or no parseable time. Pure and DOM-free;
// bentoMsgRemovalPass wraps this with the DOM gates and the skip reason.
function bentoMsgRemovalFloor(rows, nowDate) {
  var list = Array.isArray(rows) ? rows : [];
  if (!list.length) return null;
  var floor = null;
  for (var i = 0; i < list.length; i++) {
    var r = list[i] || {};
    if (r.pinned) continue; // a pin sits out of recency order -> skip it; the unpinned rows set the floor
    var t = (r.whenText || "").replace(/\s+/g, " ").trim();
    var base = bentoMsgParseWhen(t, nowDate);
    if (base === null) continue; // a relative ("2 min") top row contributes no floor; skip it
    var minuteCoarse = /^\d{1,2}:\d{2}\s*(AM|PM)?$/i.test(t); // a clock time -> minute granularity
    var c;
    if (minuteCoarse) {
      c = base + 60; // a clock label names a whole minute -> the next minute
    } else {
      // A day-coarse label names a whole local calendar day; round up to the NEXT local midnight. Use
      // Date arithmetic, not a fixed +86400: a daylight-saving day is 23 or 25 hours, so a flat day
      // could land before the next midnight (25h day) and leave a later row above the floor.
      var d = new Date(base * 1000);
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() + 1);
      c = Math.floor(d.getTime() / 1000);
    }
    if (floor === null || c < floor) floor = c; // the OLDEST drawn row sets the floor
  }
  return floor;
}

// Decide the removal pass for a scrape and say WHY when it can't run, as {floor, reason}. The caller
// gates the server's removal on floor !== null and reports the reason in the live diagnostic, so a pass
// that silently never fires is visible. The order of checks is the order of trust: a truncated list (hit
// the row cap, so its tail is undrawn) or one not scrolled to its newest row ("top-not-drawn") can't be
// trusted at all; an empty list has nothing to floor; an all-pinned drawn block has no recency row to
// anchor a floor ("pinned"); and a list whose unpinned rows carry no parseable time yields no floor
// ("no-time"). reason is "" exactly when floor is non-null. Pure and DOM-free (the two booleans are read
// from the DOM by the caller), so every branch is unit-testable.
function bentoMsgRemovalPass(rows, listTruncated, topDrawn, nowDate) {
  if (listTruncated) return { floor: null, reason: "truncated" };
  if (!topDrawn) return { floor: null, reason: "top-not-drawn" };
  var list = Array.isArray(rows) ? rows : [];
  if (!list.length) return { floor: null, reason: "empty" };
  var unpinned = 0;
  for (var i = 0; i < list.length; i++) if (!(list[i] && list[i].pinned)) unpinned++;
  if (!unpinned) return { floor: null, reason: "pinned" };
  var floor = bentoMsgRemovalFloor(list, nowDate);
  if (floor === null) return { floor: null, reason: "no-time" };
  return { floor: floor, reason: "" };
}

// The skip-reason diag key for a removal reason, camelCased: "top-not-drawn" -> "removalSkipTopNotDrawn".
// The reason rides in the KEY because the server's /api/diag logger reduces a string VALUE to its length
// (so the word would be invisible) but prints key names verbatim. Pure.
function bentoMsgRemovalSkipKey(reason) {
  var parts = String(reason || "").split("-");
  var suffix = "";
  for (var i = 0; i < parts.length; i++) suffix += parts[i].charAt(0).toUpperCase() + parts[i].slice(1);
  return "removalSkip" + suffix;
}

/**
 * Build the counts-only "messages-scrape" diagnostic payload. Content-free by construction: only counts,
 * the open flag, the host, and the removal pass's PRIVACY-SAFE outcome ever go in -- never a name, number,
 * or any message text. Takes an options object (like the bentoMsgRow builders) so the eight fields are
 * named at the call site. Pure: ``open``/``host``/``now`` are passed in, so both branches are unit-testable.
 *
 * @param {Object} d
 * @param {number} d.conversations  conversations seen in the drawn list (-> diag.conversations)
 * @param {number} d.rows           total message rows scraped, list + open conversation (-> diag.rows)
 * @param {number} d.unread         unread rows among them (-> diag.unread)
 * @param {number} d.failures       rows that threw while scraping, a selector-drift signal (-> diag.failures)
 * @param {{floor: (number|null), reason: string}} d.removal  the removal pass result (bentoMsgRemovalPass)
 * @param {number} d.open           1 when a conversation is open, else 0
 * @param {string} d.host           location.host of the scraped tab
 * @param {Date} [d.now]            injectable "now" for the coarse floor age; defaults to new Date()
 * @returns {Object} the payload: {type:"messages-scrape", conversations, rows, unread, failures, open,
 *   host} PLUS the removal outcome -- when the pass fired, removalFired:true and removalFloorAgeDays (the
 *   floor's age in WHOLE DAYS, floored at 0, never the floor's exact epoch); when it stood down, a single
 *   camelCase boolean key naming why (removalSkipPinned / removalSkipTruncated / removalSkipTopNotDrawn /
 *   removalSkipEmpty / removalSkipNoTime). Scalars and key names are what /api/diag logs verbatim.
 */
function bentoMsgScrapeDiag(d) {
  var o = d || {};
  var diag = {
    type: "messages-scrape",
    conversations: o.conversations,
    rows: o.rows,
    unread: o.unread,
    failures: o.failures,
    open: o.open,
    host: o.host
  };
  var removal = o.removal;
  if (removal && removal.floor !== null && removal.floor !== undefined) {
    diag.removalFired = true;
    var now = Math.floor((o.now || new Date()).getTime() / 1000);
    diag.removalFloorAgeDays = Math.max(0, Math.floor((now - removal.floor) / 86400));
  } else if (removal && removal.reason) {
    diag[bentoMsgRemovalSkipKey(removal.reason)] = true;
  }
  return diag;
}

// The one builder that knows the Messages row contract. Its caller supplies a conversation id, an id
// prefix + colon-free seed, the sender fields, the displayed text, and (list rows only) an unread
// flag; this assembles the stored shape, groups on the conversation id, labels the DM-style chip, and
// parses an absolute time to a ts. Returns null without a conversation id (nothing to group on).
function bentoMsgRow(f, nowDate) {
  var cid = f.cid || "";
  if (!cid) return null;
  var row = {
    source: "messages",
    source_message_id: f.prefix + cid + "_" + bentoMsgHash(f.idSeed),
    source_thread_id: cid,
    from_name: f.from_name,
    from_address: f.from_address,
    to: f.to || "",
    subject: f.subject,
    chip: f.group ? "Group DM" : "DM",
    date: f.whenText || "",
    snippet: f.snippet,
    body_text: f.body_text,
    body_html: "",
    eml: ""
  };
  if (typeof f.unread === "boolean") row.unread = f.unread;
  var ts = bentoMsgParseWhen(f.whenText || "", nowDate);
  if (ts !== null) row.ts = ts;
  return row;
}

// A conversation's LIST row -- its latest rendered state. The id is keyed on the sender, the snippet,
// and the PARSED (absolute) time -- never the raw displayed time. A drifting relative label parses to
// null and so contributes nothing, so "2 min" -> "3 min" keeps the same id and never resurrects a
// conversation the user archived in Bento with no new message. A genuinely new message changes the
// snippet or (for a repeated identical text) the absolute time, minting a new id that resurfaces it.
function bentoMsgListRow(f, nowDate) {
  var name = f.name || "";
  var snippet = bentoMsgToSnippet(f.snippet || "");
  var parsed = bentoMsgParseWhen(f.whenText || "", nowDate);
  // A "You: …" preview is a line Scott sent: mark it his own (self), like an outgoing bubble, and
  // strip the prefix from the stored text. Seed the id on the RAW name and UNSTRIPPED snippet so a
  // row already stored under the old shape upserts in place rather than duplicating.
  var own = bentoMsgIsOwnPreview(snippet);
  var idSeed = name + "\x1f" + snippet + "\x1f" + (parsed === null ? "" : String(parsed));
  var shown = own ? bentoMsgStripYouPrefix(snippet) : snippet;
  return bentoMsgRow({
    cid: f.cid || "",
    prefix: "L",
    idSeed: idSeed,
    from_name: own ? "me" : name,
    from_address: own ? "self" : "", // an incoming preview has no reliable sender; the open scrape marks self
    // Always record who the conversation is with so the list and header can name the contact, never a
    // bare "me" (a2782). A self ("You:") preview is from "me", so the OTHER party -- the conversation
    // name -- is the recipient; an incoming preview is from the contact (from_name above), so it was
    // sent TO "me". The web list derives the contact from either the sender or this to_line.
    to: own ? name : "me",
    subject: bentoMsgFirstLineOf(shown) || name,
    group: f.group,
    whenText: f.whenText,
    snippet: shown,
    body_text: shown,
    unread: !!f.unread
  }, nowDate);
}

// One message in the OPEN conversation. Null for an empty body (image-only messages are step 3); the
// sender is "self" for an outgoing bubble, else the conversation's contact or group.
function bentoMsgMessageRow(f, nowDate) {
  var body = f.body || "";
  if (!body) return null;
  return bentoMsgRow({
    cid: f.cid || "",
    prefix: "M",
    idSeed: f.rawId ? f.rawId : (String(f.index || 0) + "\x1f" + body),
    from_name: f.outgoing ? "me" : (f.convName || ""),
    from_address: f.outgoing ? "self" : "",
    // An outgoing bubble is from "me", so the conversation name is the recipient; an incoming bubble is
    // from the contact (from_name above) and needs no to-line. Keeps the header naming the contact even
    // on a thread whose only stored rows are Scott's own sends (a2782).
    to: f.outgoing ? (f.convName || "") : "",
    subject: bentoMsgFirstLineOf(body) || f.convName || bentoMsgToSnippet(body),
    group: f.group,
    whenText: f.whenText,
    snippet: bentoMsgToSnippet(body),
    body_text: body
  }, nowDate);
}

// Run extract(i) for each index and hand each truthy result to onRow; a row whose extract THROWS is
// counted, not fatal (one malformed DOM row must never sink the whole scrape). Returns the failure
// count, which the counts-only diagnostic reports so a selector drift is observable. Pure and
// DOM-free, so the recovery/counting contract is unit-testable without a browser.
function bentoMsgCollect(count, extract, onRow) {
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

// --- Archive/read mirror back to the Messages web client (behind the server's capability flag, OFF
// by default) and photo capture. Pure helpers here; the IIFE does the DOM driving. ---

// Photo capture caps: a text rarely has many images, and each is small; these bound a runaway scrape
// and match the server's own caps. The server re-caps, so these are only a first fence.
var MESSAGES_MAX_PHOTOS_PER_MSG = 6;
// A whole-batch cap too, so a scrape that sees many image-heavy conversations can't queue a large
// burst of captures; combined with serial capture (one at a time) this bounds peak memory and work.
var MESSAGES_MAX_PHOTOS_PER_BATCH = 24;
var MESSAGES_MAX_PHOTO_BYTES = 5 * 1024 * 1024;

// A stable, colon-free media id for the Nth image of a message. Keyed on the message id + position,
// NOT the blob: URL (which the app remints each render), so a re-scrape yields the same id and the
// server's INSERT-OR-IGNORE keeps one copy. Colon-free: ids with a colon misalign set_inbox_truth.
function bentoMsgMediaId(sourceMessageId, index) {
  return "P" + bentoMsgHash(String(sourceMessageId || "") + "#" + String(index));
}

// The reply for an apply-batch that found the Messages tab not ready (the conversation list hasn't
// rendered): NOTHING was tried, so each action is reported retry:true -- the server HOLDS it pending
// with a backoff (hold_action_not_ready) instead of failing it, so a tab briefly not ready never
// bounces the conversation back into the inbox. Mirrors content.js's bentoNotReadyResults for Gmail.
function bentoMsgNotReadyResults(actions) {
  return (Array.isArray(actions) ? actions : []).map(function (a) {
    return { id: a.id, ok: false, retry: true, error: "Messages tab not ready" };
  });
}

// Which message verb an action maps to for the web client: "archive" drives the conversation's own
// Archive control; "read"/"unread" drive mark-as-(un)read. Anything else is not mirrored here (the
// server only ever queues archive/read/unread for Messages). Pure, for node tests.
function bentoMsgActionKind(action) {
  if (action === "archive") return "archive";
  if (action === "read" || action === "unread") return "read";
  return "";
}

(function () {
  "use strict";

  // Pure-helper require under node (tests) skips all browser wiring.
  if (typeof window === "undefined") return;
  // Needs common.js; guard against double-start on re-injection.
  if (!window.Bento || window.__bentoMessagesStarted) return;
  window.__bentoMessagesStarted = true;

  var Bento = window.Bento;
  var q = Bento.q;
  var attr = Bento.attr;
  var text = Bento.text;

  // Image elements found in the open conversation, keyed by the row's source_message_id, filled by
  // scrapeOpen and read by enrichPhotos. Reset at the start of each scrape so it only ever holds the
  // current render's elements (a blob: URL is invalid once the app rerenders). Never logged.
  var photoRefs = Object.create(null);

  function openConvId() {
    return bentoMsgConvIdFromHref(location.pathname || "");
  }

  // The rendered time text nearest a scope (absolute preferred -- the more precise form).
  function whenText(scope) {
    return text(q(scope, "mws-absolute-timestamp")) || text(q(scope, "mws-relative-timestamp")) || "";
  }

  // The list item for the open conversation, so its name/group flag label the open messages.
  function activeItem() {
    var openId = openConvId();
    var items = document.querySelectorAll("mws-conversation-list-item");
    for (var i = 0; i < items.length; i++) {
      var a = q(items[i], "a[href]");
      if (a && openId && bentoMsgConvIdFromHref(attr(a, "href")) === openId) return items[i];
    }
    var sel = q(document, "mws-conversation-list-item a[aria-selected='true']");
    return sel && sel.closest ? sel.closest("mws-conversation-list-item") : null;
  }

  function itemName(item) {
    return text(q(item, "[data-e2e-conversation-name]"));
  }

  // Whether a conversation list item is PINNED. Pins sit at the top of the list out of time order, so
  // one present makes the recency-ordered floor untrustworthy and the removal pass is skipped. The
  // signal is best-effort and UNVERIFIED on the live client: a data flag, else Material's "keep" pin
  // icon or a control/label naming a pin. A missed pin is still fenced by the floor; a detected one is
  // the clean cue to fall back to add-only (bentoMsgRemovalFloor returns null when any row is pinned).
  function itemPinned(item) {
    if (!item || !item.querySelectorAll) return false;
    if (q(item, "[data-e2e-is-pinned='true']")) return true;
    var els = item.querySelectorAll("mat-icon,[aria-label],[title]");
    for (var i = 0; i < els.length; i++) {
      var label = (text(els[i]) || attr(els[i], "aria-label") || attr(els[i], "title") || "").trim();
      if (/\bpin(ned)?\b/i.test(label) || /^keep$/i.test(label)) return true;
    }
    return false;
  }

  // True when the conversation list is scrolled to its TOP (or does not scroll at all), so the drawn
  // rows begin at the newest conversation and the recency-ordered floor can be trusted. A list scrolled
  // down keeps NEWER conversations virtualised ABOVE the drawn block -- which the floor cannot see -- so
  // a removal pass would wrongly sweep them; return false then. Best-effort DOM: no scrollable ancestor
  // means the whole list fits undrawn-off, which is itself safe (everything is drawn).
  var LIST_SCROLL_TOP_SLOP = 4;
  function listTopDrawn() {
    var first = document.querySelector("mws-conversation-list-item");
    if (!first) return false;
    var el = first.parentElement;
    while (el && el !== document.body) {
      if ((el.scrollHeight || 0) - (el.clientHeight || 0) > LIST_SCROLL_TOP_SLOP) {
        return (el.scrollTop || 0) <= LIST_SCROLL_TOP_SLOP;
      }
      el = el.parentElement;
    }
    return true;
  }

  // One row per conversation from the rendered list. Also records each drawn row's time and pinned flag
  // into ``listMeta`` so the removal floor can be computed from the same read. Returns the count of rows
  // that threw.
  function scrapeList(messages, inboxIds, listMeta) {
    var items = document.querySelectorAll("mws-conversation-list-item");
    return bentoMsgCollect(
      items.length,
      function (i) {
        if (messages.length >= Bento.MAX_ROWS) return null;
        var item = items[i];
        var a = q(item, "a[href]");
        var wt = whenText(item);
        listMeta.push({ whenText: wt, pinned: itemPinned(item) });
        return bentoMsgListRow({
          cid: a ? bentoMsgConvIdFromHref(attr(a, "href")) : "",
          name: itemName(item),
          snippet: text(q(item, "mws-conversation-snippet")),
          group: !!q(item, "mws-group-avatar"),
          unread: a ? attr(a, "data-e2e-is-unread") === "true" : false,
          whenText: wt
        });
      },
      function (row) {
        messages.push(row);
        inboxIds.push(row.source_message_id);
      }
    );
  }

  // The open conversation's messages, enriching the one conversation Scott has open with full text.
  // Returns the count of rows that threw.
  function scrapeOpen(messages) {
    var cid = openConvId();
    if (!cid) return 0;
    var item = activeItem();
    var convName = item ? itemName(item) : "";
    var group = item ? !!q(item, "mws-group-avatar") : false;
    var wraps = document.querySelectorAll("mws-message-wrapper");
    return bentoMsgCollect(
      wraps.length,
      function (i) {
        if (messages.length >= Bento.MAX_ROWS) return null;
        var w = wraps[i];
        if (w.closest && w.closest("mws-tombstone-message-wrapper")) return null; // system line
        var idEl = q(w, "[data-id]") || q(w, "[data-message-id]") || q(w, "[data-e2e-message-id]");
        var rawId =
          (idEl && (attr(idEl, "data-id") || attr(idEl, "data-message-id") || attr(idEl, "data-e2e-message-id"))) || "";
        var row = bentoMsgMessageRow({
          cid: cid,
          body: text(q(w, ".text-msg-content") || q(w, "mws-text-message-part")),
          outgoing: (w.className || "").indexOf("outgoing") >= 0 || !!q(w, ".outgoing"),
          group: group,
          convName: convName,
          rawId: rawId,
          index: i,
          whenText: whenText(w)
        });
        // Stash the wrapper's rendered images (the app already decrypted and drew them) against this
        // row, for enrichPhotos to read the bytes from. A message with only an image and no text is
        // null above (the no-body rule), so an image-only text carries no photos -- a known gap.
        if (row) {
          var imgs = w.querySelectorAll ? w.querySelectorAll("img") : [];
          if (imgs && imgs.length) photoRefs[row.source_message_id] = imgs;
        }
        return row;
      },
      function (row) {
        messages.push(row);
      }
    );
  }

  // Read one rendered image's bytes as base64 (no data: prefix) with its mime. Resolves null on
  // anything not safely capturable read-only: only same-origin blob:/data: sources (the images the
  // Messages app decrypted in-page) are fetched -- an http(s) CDN image is skipped rather than risk a
  // cross-origin fetch or a tainted canvas, and no credential is ever used. Caps the size. The bytes
  // and the URL are NEVER logged. Best-effort: any failure resolves null, never rejects.
  function capturePhoto(img) {
    return new Promise(function (resolve) {
      var src = (img && img.currentSrc) || (img && img.src) || "";
      if (src.indexOf("blob:") !== 0 && src.indexOf("data:") !== 0) {
        resolve(null);
        return;
      }
      fetch(src)
        .then(function (r) { return r.ok ? r.blob() : null; })
        .then(function (blob) {
          if (!blob || !blob.type || blob.type.indexOf("image/") !== 0 || blob.size > MESSAGES_MAX_PHOTO_BYTES) {
            resolve(null);
            return;
          }
          var reader = new FileReader();
          reader.onload = function () {
            var out = String(reader.result || "");
            var comma = out.indexOf(",");
            resolve(comma >= 0 ? { mime: blob.type, data: out.slice(comma + 1) } : null);
          };
          reader.onerror = function () { resolve(null); };
          reader.readAsDataURL(blob);
        })
        .catch(function (err) { void err; resolve(null); });
    });
  }

  // A counts-only diagnostic for photo capture: how many images were tried and how many yielded bytes,
  // so a broken capture path is observable without logging a URL or a byte. Best-effort, like the
  // scrape diag.
  function sendPhotoDiag(attempted, captured) {
    if (!attempted) return;
    chrome.runtime.sendMessage(
      {
        type: "BENTO_DIAG",
        diag: {
          type: "messages-photos",
          attempted: attempted,
          captured: captured,
          failed: attempted - captured,
          host: location.host
        }
      },
      function () { void chrome.runtime.lastError; }
    );
  }

  // enrich hook (common.js): given the fresh rows about to be sent, attach the captured photo bytes to
  // any open-conversation row that had rendered images. Mutates rows in place and always resolves, so a
  // capture failure never drops the batch. Flattens to an ordered task list capped per message AND per
  // batch, then captures SERIALLY (concurrency 1) so a batch of image-heavy conversations can't burst a
  // pile of simultaneous fetches/blobs. Counts-only: never logs a byte or a URL.
  function enrichPhotos(rows) {
    var tasks = [];
    for (var i = 0; i < rows.length && tasks.length < MESSAGES_MAX_PHOTOS_PER_BATCH; i++) {
      var imgs = photoRefs[rows[i].source_message_id];
      if (!imgs || !imgs.length) continue;
      rows[i].photos = rows[i].photos || [];
      var n = Math.min(imgs.length, MESSAGES_MAX_PHOTOS_PER_MSG);
      for (var j = 0; j < n && tasks.length < MESSAGES_MAX_PHOTOS_PER_BATCH; j++) {
        tasks.push({ row: rows[i], img: imgs[j], index: j });
      }
    }
    if (!tasks.length) return Promise.resolve();
    var attempted = 0;
    var captured = 0;
    return tasks
      .reduce(function (chain, t) {
        return chain.then(function () {
          attempted++;
          return capturePhoto(t.img).then(function (p) {
            if (p) {
              captured++;
              t.row.photos.push({ id: bentoMsgMediaId(t.row.source_message_id, t.index), mime: p.mime, data: p.data });
            }
          });
        });
      }, Promise.resolve())
      .then(function () {
        sendPhotoDiag(attempted, captured);
        // A row whose every capture failed carries no photos (drop the empty array left above).
        for (var k = 0; k < rows.length; k++) {
          if (rows[k].photos && !rows[k].photos.length) delete rows[k].photos;
        }
      });
  }

  // Counts-only diagnostic: never a name, a number, or any message text. ``failures`` surfaces rows
  // that threw during scraping, so a selector drift is observable without logging content. Best-effort,
  // like every chrome.runtime.sendMessage in common.js: the callback clears lastError, no re-wrap.
  function sendDiag(convCount, msgCount, unreadCount, failures, removal) {
    var diag = bentoMsgScrapeDiag({
      conversations: convCount,
      rows: msgCount,
      unread: unreadCount,
      failures: failures,
      removal: removal,
      open: openConvId() ? 1 : 0,
      host: location.host,
      now: new Date()
    });
    chrome.runtime.sendMessage(
      { type: "BENTO_DIAG", diag: diag },
      function () { void chrome.runtime.lastError; }
    );
  }

  function postInboxTruth(ids, complete, removals, floor) {
    var payload = {
      type: "BENTO_INBOX_TRUTH",
      account: MESSAGES_ACCOUNT,
      source: "messages",
      ids: ids,
      complete: complete,
      removals: removals
    };
    if (floor !== null && floor !== undefined) payload.floor = floor;
    chrome.runtime.sendMessage(payload, function () { void chrome.runtime.lastError; });
  }

  function scrapeMessages() {
    var messages = [];
    var inboxIds = [];
    var listMeta = [];
    photoRefs = Object.create(null); // only the current render's image elements are valid
    var fails = scrapeList(messages, inboxIds, listMeta);
    var listTruncated = messages.length >= Bento.MAX_ROWS; // list scraped first, so this is the list's own cap
    fails += scrapeOpen(messages);
    var unread = 0;
    for (var i = 0; i < messages.length; i++) if (messages[i].unread) unread++;
    // Decide the removal pass BEFORE the diag so the diag can report its floor or the reason it skipped.
    // The two DOM gates (truncated, top-drawn) and the pure floor math all live in bentoMsgRemovalPass.
    var removal = bentoMsgRemovalPass(listMeta, listTruncated, listTopDrawn(), new Date());
    sendDiag(inboxIds.length, messages.length, unread, fails, removal);
    if (inboxIds.length) {
      // (1) Add-only membership, always: post the conversation ids seen so each appears in Bento's
      // inbox. This pass NEVER removes, so it can only surface conversations -- it is the sole way the
      // oldest drawn rows (which sit at or below the removal floor) ever enter the inbox.
      postInboxTruth(inboxIds, false, false, null);
      // (2) Removal pass, only when the drawn list is a trustworthy recency-ordered, fully-drawn top:
      // sweep out conversations NEWER than the floor that are gone from the list (deleted or archived in
      // Messages). The floor is the oldest UNPINNED drawn row rounded up; a null floor means the list
      // could not be trusted (reason in the diag: truncated, top-not-drawn, all-pinned, empty, or no
      // parseable time) -- skip removal so a virtualised or partly drawn list never archives a
      // conversation that is still there. A pinned conversation is always drawn, so always in inboxIds,
      // so the server never removes it even when the pass fires.
      if (removal.floor !== null) postInboxTruth(inboxIds, true, true, removal.floor);
    }
    return {
      account: MESSAGES_ACCOUNT,
      account_name: MESSAGES_ACCOUNT_NAME,
      messages: messages
    };
  }

  // Archive/read mirror back into the web client (behind the server's capability flag). The worker
  // hands this tab a batch of queued Messages actions (archive / read / unread) via BENTO_APPLY_ACTIONS;
  // we drive the web client's OWN controls for the conversation, in this already-open tab -- never a new
  // tab, never a reload (#46). Not ready (no conversation list) -> every action retry:true, the server
  // HOLDS it. Ready but no usable control -> a real failure the server retries then rolls back (Bento's
  // own archive already applied, so the worst case is a re-surfaced conversation). NOTHING sends a text.

  // The conversation's list item for a conversation id, or null. Reuses the list DOM map.
  function itemForConv(convId) {
    var items = document.querySelectorAll("mws-conversation-list-item");
    for (var i = 0; i < items.length; i++) {
      var a = q(items[i], "a[href]");
      if (a && bentoMsgConvIdFromHref(attr(a, "href")) === convId) return items[i];
    }
    return null;
  }

  // The Archive control's label, matched as a WHOLE word and never "Unarchive" -- otherwise an archive
  // action could click the web client's Unarchive control and reverse the conversation while reporting
  // success. ``\barchive\b`` already excludes "unarchive" (no word boundary before its 'a'); the
  // explicit exclude is a belt-and-braces guard for a stray label like "Archive / Unarchive".
  var MESSAGES_ARCHIVE_RE = /\barchive\b/i;
  var MESSAGES_UNARCHIVE_RE = /unarchive/i;

  // Find a clickable control under a scope whose accessible label matches ``re`` (aria-label, title, or
  // text) and does NOT match ``excludeRe`` (optional). Returns the element or null. Used only to locate
  // the app's own archive/menu controls; we never synthesise a control the app doesn't offer.
  function controlMatching(scope, re, excludeRe) {
    if (!scope || !scope.querySelectorAll) return null;
    var els = scope.querySelectorAll("button,[role='menuitem'],[role='button'],a");
    for (var i = 0; i < els.length; i++) {
      var label = (attr(els[i], "aria-label") || attr(els[i], "title") || text(els[i]) || "");
      if (re.test(label) && !(excludeRe && excludeRe.test(label))) return els[i];
    }
    return null;
  }

  // Click an element, reporting whether it actually fired: "clicked" on success, "click-failed" if the
  // click threw (distinct from a selector miss, so a failure is diagnosable without logging content).
  function clickControl(el) {
    try { el.click(); return "clicked"; } catch (e) { void e; return "click-failed"; }
  }

  // Hover an element so the web client reveals its per-row hover controls (Archive lives there), then
  // run ``fn`` on the next frame once they've rendered. Dispatching pointerenter/mouseenter is a
  // user-style interaction inside the open tab, like gmail-sync pressing Gmail's own Refresh.
  function withHover(el, fn) {
    try {
      ["pointerenter", "mouseenter", "mouseover"].forEach(function (type) {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true }));
      });
    } catch (e) { void e; }
    setTimeout(fn, 60);
  }

  // Drive the conversation's own Archive control -- never its Unarchive control. Resolves a reason code:
  // "clicked" (actuated), "not-found" (no control -- a real miss the server retries then rolls back), or
  // "click-failed". The selectors are best-effort and UNVERIFIED on the live client (no probe from a
  // worker seat): the capability flag stays OFF until Scott/Prime confirm them on the paired tab, so a
  // wrong selector never fires in production.
  function driveArchive(item) {
    return new Promise(function (resolve) {
      withHover(item, function () {
        var btn = controlMatching(item, MESSAGES_ARCHIVE_RE, MESSAGES_UNARCHIVE_RE);
        if (btn) { resolve(clickControl(btn)); return; }
        // Fall back to an overflow menu -> "Archive" (again excluding "Unarchive").
        var more = controlMatching(item, /more options|more|menu/i);
        if (!more) { resolve("not-found"); return; }
        var opened = clickControl(more);
        if (opened !== "clicked") { resolve(opened); return; }
        setTimeout(function () {
          var mi = controlMatching(document, MESSAGES_ARCHIVE_RE, MESSAGES_UNARCHIVE_RE);
          resolve(mi ? clickControl(mi) : "not-found");
        }, 80);
      });
    });
  }

  // Drive mark-as-(un)read for the conversation via its overflow menu. Resolves the same reason codes.
  function driveRead(item, read) {
    var want = read ? /mark as read|mark read/i : /mark as unread|mark unread/i;
    return new Promise(function (resolve) {
      withHover(item, function () {
        var more = controlMatching(item, /more options|more|menu/i);
        if (!more) { resolve("not-found"); return; }
        var opened = clickControl(more);
        if (opened !== "clicked") { resolve(opened); return; }
        setTimeout(function () {
          var mi = controlMatching(document, want);
          resolve(mi ? clickControl(mi) : "not-found");
        }, 80);
      });
    });
  }

  // Apply one action, resolving a privacy-safe {id, ok, error} (never message content or a number). A
  // conversation that isn't in the rendered list is a miss (the virtualised list may not hold it)
  // reported ok:false so it retries then rolls back; a driver's reason code maps the rest.
  function applyOne(a) {
    var convId = a.messages_thread_id || "";
    var kind = bentoMsgActionKind(a.action);
    if (!convId || !kind) return Promise.resolve({ id: a.id, ok: false, error: "unsupported messages action" });
    var item = itemForConv(convId);
    if (!item) return Promise.resolve({ id: a.id, ok: false, error: "conversation not in the rendered list" });
    var driver = kind === "archive" ? driveArchive(item) : driveRead(item, a.action === "read");
    return driver.then(function (reason) {
      if (reason === "clicked") return { id: a.id, ok: true, error: "" };
      if (reason === "click-failed") return { id: a.id, ok: false, error: "Messages control click failed" };
      return { id: a.id, ok: false, error: "Messages control not found" };
    });
  }

  // The whole batch. If the app isn't ready (no conversation list), hold everything (retry:true).
  function applyActions(actions) {
    var list = Array.isArray(actions) ? actions : [];
    if (!document.querySelector("mws-conversation-list-item")) {
      return Promise.resolve(bentoMsgNotReadyResults(list));
    }
    var out = [];
    // Serialise: each action hovers + opens a menu; running them in parallel would fight over the
    // single open menu. Reduce over the batch, one at a time.
    return list.reduce(function (chain, a) {
      return chain.then(function () {
        return applyOne(a).then(function (r) { out.push(r); });
      });
    }, Promise.resolve()).then(function () { return out; });
  }

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_APPLY_ACTIONS") return undefined;
    applyActions(message.actions).then(function (results) {
      try { sendResponse({ results: results }); } catch (e) { void e; }
    });
    return true; // keep the message channel open for the async reply
  });

  Bento.start("messages", scrapeMessages, enrichPhotos);
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    hash: bentoMsgHash,
    convIdFromHref: bentoMsgConvIdFromHref,
    parseWhen: bentoMsgParseWhen,
    removalFloor: bentoMsgRemovalFloor,
    removalPass: bentoMsgRemovalPass,
    scrapeDiag: bentoMsgScrapeDiag,
    firstLineOf: bentoMsgFirstLineOf,
    toSnippet: bentoMsgToSnippet,
    listRow: bentoMsgListRow,
    messageRow: bentoMsgMessageRow,
    collect: bentoMsgCollect,
    mediaId: bentoMsgMediaId,
    notReadyResults: bentoMsgNotReadyResults,
    actionKind: bentoMsgActionKind,
    MESSAGES_ACCOUNT: MESSAGES_ACCOUNT
  };
}
