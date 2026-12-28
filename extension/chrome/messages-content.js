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
    to: "",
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

  // One row per conversation from the rendered list. Returns the count of rows that threw.
  function scrapeList(messages, inboxIds) {
    var items = document.querySelectorAll("mws-conversation-list-item");
    return bentoMsgCollect(
      items.length,
      function (i) {
        if (messages.length >= Bento.MAX_ROWS) return null;
        var item = items[i];
        var a = q(item, "a[href]");
        return bentoMsgListRow({
          cid: a ? bentoMsgConvIdFromHref(attr(a, "href")) : "",
          name: itemName(item),
          snippet: text(q(item, "mws-conversation-snippet")),
          group: !!q(item, "mws-group-avatar"),
          unread: a ? attr(a, "data-e2e-is-unread") === "true" : false,
          whenText: whenText(item)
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
        return bentoMsgMessageRow({
          cid: cid,
          body: text(q(w, ".text-msg-content") || q(w, "mws-text-message-part")),
          outgoing: (w.className || "").indexOf("outgoing") >= 0 || !!q(w, ".outgoing"),
          group: group,
          convName: convName,
          rawId: rawId,
          index: i,
          whenText: whenText(w)
        });
      },
      function (row) {
        messages.push(row);
      }
    );
  }

  // Counts-only diagnostic: never a name, a number, or any message text. ``failures`` surfaces rows
  // that threw during scraping, so a selector drift is observable without logging content. Best-effort,
  // like every chrome.runtime.sendMessage in common.js: the callback clears lastError, no re-wrap.
  function sendDiag(convCount, msgCount, unreadCount, failures) {
    chrome.runtime.sendMessage(
      {
        type: "BENTO_DIAG",
        diag: {
          type: "messages-scrape",
          conversations: convCount,
          rows: msgCount,
          unread: unreadCount,
          failures: failures,
          open: openConvId() ? 1 : 0,
          host: location.host
        }
      },
      function () { void chrome.runtime.lastError; }
    );
  }

  function scrapeMessages() {
    var messages = [];
    var inboxIds = [];
    var fails = scrapeList(messages, inboxIds);
    fails += scrapeOpen(messages);
    var unread = 0;
    for (var i = 0; i < messages.length; i++) if (messages[i].unread) unread++;
    sendDiag(inboxIds.length, messages.length, unread, fails);
    // Add-only inbox membership: post the conversation ids seen so each appears in Bento's inbox. NEVER
    // removals -- the rendered list can be virtualised (not every conversation drawn), so an add-only
    // pass can only surface conversations, never wrongly archive one; a conversation archived in Bento
    // stays out via the server's archived_at guard. Archiving BACK to Messages is step 3; nothing is
    // ever written to Messages here.
    if (inboxIds.length) {
      chrome.runtime.sendMessage(
        {
          type: "BENTO_INBOX_TRUTH",
          account: MESSAGES_ACCOUNT,
          source: "messages",
          ids: inboxIds,
          complete: false,
          removals: false
        },
        function () { void chrome.runtime.lastError; }
      );
    }
    return {
      account: MESSAGES_ACCOUNT,
      account_name: MESSAGES_ACCOUNT_NAME,
      messages: messages
    };
  }

  Bento.start("messages", scrapeMessages);
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    hash: bentoMsgHash,
    convIdFromHref: bentoMsgConvIdFromHref,
    parseWhen: bentoMsgParseWhen,
    firstLineOf: bentoMsgFirstLineOf,
    toSnippet: bentoMsgToSnippet,
    listRow: bentoMsgListRow,
    messageRow: bentoMsgMessageRow,
    collect: bentoMsgCollect,
    MESSAGES_ACCOUNT: MESSAGES_ACCOUNT
  };
}
