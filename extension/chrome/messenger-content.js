// messenger-content.js — Bento Facebook Messenger scraper (https://www.messenger.com/*).
//
// Loads after common.js in the same ISOLATED world and registers a "messenger" source. Reads the
// rendered conversation LIST (one row per conversation) and the OPEN conversation's messages from
// the DOM -- the Google Messages model (messages-content.js) -- and sends nothing but message
// fields. It is strictly READ-ONLY: unlike the Messages source it NEVER drives the web client, so
// it never archives, never marks read, and of course never sends. Bento's own archive/read stay
// Bento-local (the server keeps a messenger row's membership exactly like a Slack DM). No token,
// cookie or session secret is ever read or sent; message text and names never enter a log (diags
// carry counts only).
//
// DOM map (best-effort and UNVERIFIED on the live client -- messenger.com ships obfuscated,
// churning class names, so every selector anchors on a STABLE semantic: an href, an aria-label, or
// an ARIA role, never a generated class. A selector that drifts is COUNTED as a scrape failure
// (bentoMsgrCollect) and shows in the coarse diag, so drift is observable without logging content;
// the pure helpers below carry the real logic and are fully unit-tested):
//   conversation list : a[href^="/t/"] / a[href*="/e2ee/t/"]  (one link per conversation)
//                       row     = the link's nearest [role="row"]/[role="gridcell"] ancestor, else the link
//                       id      = the "/t/<id>" (or "/e2ee/t/<id>") path segment
//                       name    = the row's aria-label, else its first dir="auto" span
//                       snippet = the row's LAST dir="auto" span (the message preview)
//                       unread  = aria-label contains "unread", or [data-testid*="unread"]
//                       group   = 2+ avatar <img> in the row (a group thread stacks faces)
//                       time    = the row's <abbr>/time text, best-effort (see parseWhen)
//   open conversation : [role="main"] [role="row"]  (one row per message)
//                       text    = the row's dir="auto" text span(s)
//                       self    = the row aligns to the end / aria-label names the sender as you
//                                 ("You sent"/"You:"); best-effort, see scrapeOpen
//                       time    = an <abbr>/time text near the row (TEXT only; parsed best-effort)
//
// The pure helpers and row builders below sit at module scope (no DOM), so they are unit-testable
// under node exactly like messages-content.js; the IIFE does the DOM reading and calls them.

var MESSENGER_SNIPPET_LEN = 200;

// The one fixed Messenger account. The page does not reliably expose Scott's own name, and a
// Facebook session is never an identity, so every conversation files under this single account.
// Kept in step with src/bento/models.py MESSENGER_ACCOUNT, which routes it to the personal summary
// provider, fail-closed (a Messenger chat is private data, never a work/Vertex model).
var MESSENGER_ACCOUNT = "messenger";
var MESSENGER_ACCOUNT_NAME = "Messenger";

function bentoMsgrToSnippet(body) {
  var one = (body || "").replace(/\s+/g, " ").trim();
  return one.length > MESSENGER_SNIPPET_LEN ? one.slice(0, MESSENGER_SNIPPET_LEN) : one;
}

// Messenger prefixes a conversation's LIST preview with "You: " when the latest line is one Scott
// sent. Detect that, and strip the prefix from displayed text. True only for the list preview; the
// open conversation marks an outgoing bubble structurally (f.outgoing), so this never applies there.
var BENTO_MSGR_YOU_PREFIX = /^You:\s/;
function bentoMsgrIsOwnPreview(snippet) {
  return BENTO_MSGR_YOU_PREFIX.test(snippet || "");
}
function bentoMsgrStripYouPrefix(snippet) {
  return (snippet || "").replace(/^You:\s+/, "");
}

// Whether a conversation is a NOTE-TO-SELF -- Scott messaging himself. Messenger marks the self-thread
// in its name: it appends "(You)" to his own name ("Scott McCarty (You)"), and its built-in self-chat
// is titled "Note to self". A self line there is addressed to himself, so its recipient reads "me" --
// the signal is_self_addressed reads to keep the thread in the inbox and resurface it unread (the QE
// path), apart from an ordinary send to a contact (recipient = the contact's name). UNVERIFIED on the
// live client like every selector here: a missed label only loses the resurfacing, never corrupts a
// real contact (which matches neither marker).
function bentoMsgrIsSelfConversation(name) {
  var n = String(name || "").trim();
  return /\(you\)$/i.test(n) || /^note to self$/i.test(n);
}

function bentoMsgrFirstLineOf(body) {
  var lines = (body || "").split("\n");
  for (var i = 0; i < lines.length; i++) {
    var ln = lines[i].replace(/\s+/g, " ").trim();
    if (ln) return ln.length > MESSENGER_SNIPPET_LEN ? ln.slice(0, MESSENGER_SNIPPET_LEN) : ln;
  }
  return "";
}

// A short, stable, COLON-FREE hash. source_message_id must carry no colon: the server's
// set_inbox_truth splits an id at its first colon to match message_id, so a colon would misalign it.
function bentoMsgrHash(s) {
  var h = 5381;
  var str = String(s || "");
  for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// The conversation id out of a Messenger "/t/<id>" or "/e2ee/t/<id>" href (or path). "" when absent.
// Messenger threads are keyed on this id (a numeric thread id or a vanity username).
function bentoMsgrConvIdFromHref(href) {
  var m = (href || "").match(/\/t\/([^/?#]+)/);
  return m ? m[1] : "";
}

// Parse the rendered time text to epoch SECONDS, best-effort and STABLE for a given text (the client
// exposes no machine time). Absolute forms (a clock time today, a weekday this week, a month/day, a
// numeric date) parse to a fixed past instant, which is what the archive guard and ordering need.
// Returns null for empty or a drifting relative form ("2m", "now") -- the server then orders that
// row by received_at. ``nowDate`` is injectable so tests are deterministic. Mirrors the Messages
// parser exactly (both sources render the same handful of absolute label shapes).
function bentoMsgrParseWhen(s, nowDate) {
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

// The inbox-truth removal floor for a drawn Messenger list, as epoch SECONDS, or null when no removal
// is safe. The list is recency-ordered from the top, so once the top is drawn every conversation NOT
// drawn is older than the oldest drawn row: a floor there keeps virtualised rows safe while a deleted
// (newer, now absent) one drops out. Each time rounds UP to its label's coarseness (clock -> the whole
// minute, else the whole day) so no off-screen row sharing it is swept. A PINNED row is EXCLUDED (pins
// sit out of recency order, and being always drawn are never swept). Returns null when untrustworthy:
// empty, all-pinned, or no parseable time. Pure and DOM-free; mirrors the Messages floor (DST-safe).
function bentoMsgrRemovalFloor(rows, nowDate) {
  var list = Array.isArray(rows) ? rows : [];
  if (!list.length) return null;
  var floor = null;
  for (var i = 0; i < list.length; i++) {
    var r = list[i] || {};
    if (r.pinned) continue; // a pin sits out of recency order -> skip it; the unpinned rows set the floor
    var t = (r.whenText || "").replace(/\s+/g, " ").trim();
    var base = bentoMsgrParseWhen(t, nowDate);
    if (base === null) continue; // a relative ("2m") top row contributes no floor; skip it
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
// gates the server's removal on floor !== null and reports the reason in the live diagnostic, so a
// pass that silently never fires is visible. The order of checks is the order of trust: a truncated
// list (hit the row cap, so its tail is undrawn) or one not scrolled to its newest row
// ("top-not-drawn") can't be trusted at all; an empty list has nothing to floor; an all-pinned drawn
// block has no recency row to anchor a floor ("pinned"); and a list whose unpinned rows carry no
// parseable time yields no floor ("no-time"). reason is "" exactly when floor is non-null. Pure and
// DOM-free (the two booleans are read from the DOM by the caller), so every branch is unit-testable.
function bentoMsgrRemovalPass(rows, listTruncated, topDrawn, nowDate) {
  if (listTruncated) return { floor: null, reason: "truncated" };
  if (!topDrawn) return { floor: null, reason: "top-not-drawn" };
  var list = Array.isArray(rows) ? rows : [];
  if (!list.length) return { floor: null, reason: "empty" };
  var unpinned = 0;
  for (var i = 0; i < list.length; i++) if (!(list[i] && list[i].pinned)) unpinned++;
  if (!unpinned) return { floor: null, reason: "pinned" };
  var floor = bentoMsgrRemovalFloor(list, nowDate);
  if (floor === null) return { floor: null, reason: "no-time" };
  return { floor: floor, reason: "" };
}

// The skip-reason diag key for a removal reason, camelCased: "top-not-drawn" -> "removalSkipTopNotDrawn".
// The reason rides in the KEY because the server's /api/diag logger reduces a string VALUE to its
// length (so the word would be invisible) but prints key names verbatim. Pure.
function bentoMsgrRemovalSkipKey(reason) {
  var parts = String(reason || "").split("-");
  var suffix = "";
  for (var i = 0; i < parts.length; i++) suffix += parts[i].charAt(0).toUpperCase() + parts[i].slice(1);
  return "removalSkip" + suffix;
}

/**
 * Build the counts-only "messenger-scrape" diagnostic payload. Content-free by construction: only
 * counts, the open flag, the host, and the removal pass's PRIVACY-SAFE outcome ever go in -- never a
 * name or any message text. Takes an options object (like the row builders) so the fields are named
 * at the call site. Pure: ``open``/``host``/``now`` are passed in, so both branches are unit-testable.
 *
 * @param {Object} d
 * @param {number} d.conversations  conversations seen in the drawn list (-> diag.conversations)
 * @param {number} d.rows           total message rows scraped, list + open conversation (-> diag.rows)
 * @param {number} d.unread         unread rows among them (-> diag.unread)
 * @param {number} d.failures       rows that threw while scraping, a selector-drift signal (-> diag.failures)
 * @param {{floor: (number|null), reason: string}} d.removal  the removal pass result (bentoMsgrRemovalPass)
 * @param {number} d.open           1 when a conversation is open, else 0
 * @param {string} d.host           location.host of the scraped tab
 * @param {Date} [d.now]            injectable "now" for the coarse floor age; defaults to new Date()
 * @returns {Object} the payload: {type:"messenger-scrape", conversations, rows, unread, failures,
 *   open, host} PLUS the removal outcome -- when the pass fired, removalFired:true and
 *   removalFloorAgeDays (the floor's age in WHOLE DAYS, floored at 0, never the floor's exact epoch);
 *   when it stood down, a single camelCase boolean key naming why (removalSkipPinned /
 *   removalSkipTruncated / removalSkipTopNotDrawn / removalSkipEmpty / removalSkipNoTime). Scalars
 *   and key names are what /api/diag logs verbatim.
 */
function bentoMsgrScrapeDiag(d) {
  var o = d || {};
  var diag = {
    type: "messenger-scrape",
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
    diag[bentoMsgrRemovalSkipKey(removal.reason)] = true;
  }
  return diag;
}

// The one builder that knows the Messenger row contract. Its caller supplies a conversation id, an id
// prefix + colon-free seed, the sender fields, the displayed text, and (list rows only) an unread
// flag; this assembles the stored shape, groups on the conversation id, labels the DM-style chip, and
// parses an absolute time to a ts. Returns null without a conversation id (nothing to group on).
function bentoMsgrRow(f, nowDate) {
  var cid = f.cid || "";
  if (!cid) return null;
  var row = {
    source: "messenger",
    source_message_id: f.prefix + cid + "_" + bentoMsgrHash(f.idSeed),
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
  var ts = bentoMsgrParseWhen(f.whenText || "", nowDate);
  if (ts !== null) row.ts = ts;
  return row;
}

// A conversation's LIST row -- its latest rendered state. The id is keyed on the sender, the snippet,
// and the PARSED (absolute) time -- never the raw displayed time. A drifting relative label parses to
// null and so contributes nothing, so "2m" -> "3m" keeps the same id and never resurrects a
// conversation the user archived in Bento with no new message. A genuinely new message changes the
// snippet or (for a repeated identical text) the absolute time, minting a new id that resurfaces it.
function bentoMsgrListRow(f, nowDate) {
  var name = f.name || "";
  var snippet = bentoMsgrToSnippet(f.snippet || "");
  var parsed = bentoMsgrParseWhen(f.whenText || "", nowDate);
  // A "You: …" preview is a line Scott sent: mark it his own (self), like an outgoing bubble, and
  // strip the prefix from the stored text. Seed the id on the RAW name and UNSTRIPPED snippet so a
  // row already stored under the old shape upserts in place rather than duplicating.
  var own = bentoMsgrIsOwnPreview(snippet);
  var selfConv = bentoMsgrIsSelfConversation(name);
  var idSeed = name + "\x1f" + snippet + "\x1f" + (parsed === null ? "" : String(parsed));
  var shown = own ? bentoMsgrStripYouPrefix(snippet) : snippet;
  return bentoMsgrRow({
    cid: f.cid || "",
    prefix: "L",
    idSeed: idSeed,
    from_name: own ? "me" : name,
    from_address: own ? "self" : "", // an incoming preview has no reliable sender; the open scrape marks self
    // Always record who the conversation is with so the list and header can name the contact, never a
    // bare "me". A self ("You:") preview is from "me", so the OTHER party -- the conversation name --
    // is the recipient; an incoming preview is from the contact (from_name above), so it was sent TO
    // "me". The web list derives the contact from either the sender or this to_line. EXCEPT a note-to-self
    // thread (a "(You)" / "Note to self" title): Scott's own line there is addressed to himself, so the
    // recipient is "me" -- the signal the server reads to keep a self-thread in the inbox.
    to: own ? (selfConv ? "me" : name) : "me",
    subject: bentoMsgrFirstLineOf(shown) || name,
    group: f.group,
    whenText: f.whenText,
    snippet: shown,
    body_text: shown,
    unread: !!f.unread
  }, nowDate);
}

// One message in the OPEN conversation. Null for an empty body (image-only messages are out of
// scope); the sender is "self" for an outgoing bubble, else the conversation's contact or group.
function bentoMsgrMessageRow(f, nowDate) {
  var body = f.body || "";
  if (!body) return null;
  return bentoMsgrRow({
    cid: f.cid || "",
    prefix: "M",
    idSeed: f.rawId ? f.rawId : (String(f.index || 0) + "\x1f" + body),
    from_name: f.outgoing ? "me" : (f.convName || ""),
    from_address: f.outgoing ? "self" : "",
    // An outgoing bubble is from "me", so the conversation name is the recipient; an incoming bubble is
    // from the contact (from_name above) and needs no to-line. Keeps the header naming the contact even
    // on a thread whose only stored rows are Scott's own sends. EXCEPT a note-to-self thread (a "(You)" /
    // "Note to self" title): an outgoing bubble there is addressed to Scott himself, so its recipient is
    // "me" -- the signal the server reads to keep a self-thread in the inbox and resurface it unread.
    to: f.outgoing ? (bentoMsgrIsSelfConversation(f.convName) ? "me" : (f.convName || "")) : "",
    subject: bentoMsgrFirstLineOf(body) || f.convName || bentoMsgrToSnippet(body),
    group: f.group,
    whenText: f.whenText,
    snippet: bentoMsgrToSnippet(body),
    body_text: body
  }, nowDate);
}

// Run extract(i) for each index and hand each truthy result to onRow; a row whose extract THROWS is
// counted, not fatal (one malformed DOM row must never sink the whole scrape). Returns the failure
// count, which the counts-only diagnostic reports so a selector drift is observable. Pure and
// DOM-free, so the recovery/counting contract is unit-testable without a browser.
function bentoMsgrCollect(count, extract, onRow) {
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
  if (!window.Bento || window.__bentoMessengerStarted) return;
  window.__bentoMessengerStarted = true;

  var Bento = window.Bento;
  var q = Bento.q;
  var attr = Bento.attr;
  var text = Bento.text;

  function openConvId() {
    return bentoMsgrConvIdFromHref(location.pathname || "");
  }

  // The rendered time text nearest a scope: an <abbr> (Messenger's timestamp element) or a <time>,
  // else "". TEXT only -- Messenger exposes no machine-readable timestamp in the rendered list, so
  // time is parsed best-effort from the label (see bentoMsgrParseWhen).
  function whenText(scope) {
    return text(q(scope, "abbr")) || text(q(scope, "time")) || "";
  }

  // Every conversation-list LINK, as an array. The list is a grid of links to "/t/<id>"; anchoring on
  // the href is the one stable signal (class names churn). De-duped by conversation id so a link that
  // appears twice in the DOM (e.g. an aria duplicate) yields one row.
  function listLinks() {
    var anchors = document.querySelectorAll('a[href^="/t/"], a[href*="/e2ee/t/"]');
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < anchors.length; i++) {
      var cid = bentoMsgrConvIdFromHref(attr(anchors[i], "href"));
      if (!cid || seen[cid]) continue;
      seen[cid] = true;
      out.push(anchors[i]);
    }
    return out;
  }

  // The conversation-list ROW element for a link: its nearest role=row/gridcell/listitem ancestor,
  // else the link itself. The row scopes the name, snippet, time, unread and group reads.
  function rowOf(link) {
    var el = link;
    while (el && el !== document.body) {
      var role = attr(el, "role");
      if (role === "row" || role === "gridcell" || role === "listitem") return el;
      el = el.parentElement;
    }
    return link;
  }

  // The conversation name for a row: its aria-label's first segment, else its first dir="auto" span.
  // The aria-label often reads "<Name>, <preview>, <time>" -- take the part before the first comma.
  function rowName(row, link) {
    var label = attr(link, "aria-label") || attr(row, "aria-label");
    if (label) return label.split(/,|·/)[0].trim();
    var span = q(row, '[dir="auto"]');
    return text(span);
  }

  // The message preview for a row: its LAST dir="auto" span (Messenger renders the name first, the
  // preview last). "" when none.
  function rowSnippet(row) {
    var spans = row.querySelectorAll ? row.querySelectorAll('[dir="auto"]') : [];
    return spans && spans.length ? text(spans[spans.length - 1]) : "";
  }

  // Whether a conversation-list row is UNREAD. Best-effort and UNVERIFIED on the live client: an
  // aria-label naming it unread, or a data attribute, else false. A missed unread only costs a bold
  // badge, never correctness.
  function rowUnread(row, link) {
    var label = (attr(link, "aria-label") || attr(row, "aria-label") || "").toLowerCase();
    if (label.indexOf("unread") >= 0) return true;
    if (q(row, '[data-testid*="unread" i]')) return true;
    return false;
  }

  // Whether a conversation is a GROUP (vs a 1:1 DM): a group thread stacks 2+ avatar faces in its
  // row. Best-effort; a missed group only mislabels the chip "DM".
  function rowGroup(row) {
    var imgs = row.querySelectorAll ? row.querySelectorAll("img") : [];
    return imgs && imgs.length >= 2;
  }

  // Whether a conversation-list row is PINNED. Pins sit at the top of the list out of time order, so
  // one present makes the recency-ordered floor untrustworthy and the removal pass skips it. The
  // signal is best-effort and UNVERIFIED: a data flag, else an aria-label/title naming a pin. A missed
  // pin is still fenced by the floor; a detected one is the clean cue to fall back to add-only.
  function rowPinned(row, link) {
    if (!row || !row.querySelectorAll) return false;
    if (q(row, '[data-testid*="pin" i]')) return true;
    var label = (attr(link, "aria-label") || attr(row, "aria-label") || attr(row, "title") || "");
    if (/\bpin(ned)?\b/i.test(label)) return true;
    var els = row.querySelectorAll('[aria-label],[title]');
    for (var i = 0; i < els.length; i++) {
      var l = (attr(els[i], "aria-label") || attr(els[i], "title") || "").trim();
      if (/\bpin(ned)?\b/i.test(l)) return true;
    }
    return false;
  }

  // True when the conversation list is scrolled to its TOP (or does not scroll at all), so the drawn
  // rows begin at the newest conversation and the recency-ordered floor can be trusted. A list
  // scrolled down keeps NEWER conversations virtualised ABOVE the drawn block -- which the floor
  // cannot see -- so a removal pass would wrongly sweep them; return false then. Best-effort DOM.
  var LIST_SCROLL_TOP_SLOP = 4;
  function listTopDrawn(links) {
    var first = links && links.length ? rowOf(links[0]) : null;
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

  // One row per conversation from the rendered list. Also records each drawn row's time and pinned
  // flag into ``listMeta`` so the removal floor can be computed from the same read. Returns the count
  // of rows that threw.
  function scrapeList(messages, inboxIds, listMeta, links) {
    return bentoMsgrCollect(
      links.length,
      function (i) {
        if (messages.length >= Bento.MAX_ROWS) return null;
        var link = links[i];
        var row = rowOf(link);
        var wt = whenText(row);
        listMeta.push({ whenText: wt, pinned: rowPinned(row, link) });
        return bentoMsgrListRow({
          cid: bentoMsgrConvIdFromHref(attr(link, "href")),
          name: rowName(row, link),
          snippet: rowSnippet(row),
          group: rowGroup(row),
          unread: rowUnread(row, link),
          whenText: wt
        });
      },
      function (row) {
        messages.push(row);
        inboxIds.push(row.source_message_id);
      }
    );
  }

  // The active conversation's list link (its name/group flag label the open messages), or null.
  function activeListLink(links) {
    var openId = openConvId();
    if (!openId) return null;
    for (var i = 0; i < links.length; i++) {
      if (bentoMsgrConvIdFromHref(attr(links[i], "href")) === openId) return links[i];
    }
    return null;
  }

  // Whether a message row in the OPEN conversation is OUTGOING (Scott's own). Best-effort and
  // UNVERIFIED: an aria-label naming the sender as "You", else false (treated as incoming). A missed
  // outgoing only mislabels the sender; it never sends anything.
  function messageOutgoing(row) {
    var label = (attr(row, "aria-label") || "").toLowerCase();
    if (/\byou (sent|replied|said)\b/.test(label) || label.indexOf("you:") === 0) return true;
    return false;
  }

  // The open conversation's messages, enriching the one conversation Scott has open with full text.
  // Returns the count of rows that threw.
  function scrapeOpen(messages, links) {
    var cid = openConvId();
    if (!cid) return 0;
    var link = activeListLink(links);
    var activeRow = link ? rowOf(link) : null;
    var convName = activeRow ? rowName(activeRow, link) : "";
    var group = activeRow ? rowGroup(activeRow) : false;
    var main = q(document, '[role="main"]') || document;
    var rows = main.querySelectorAll ? main.querySelectorAll('[role="row"]') : [];
    return bentoMsgrCollect(
      rows.length,
      function (i) {
        if (messages.length >= Bento.MAX_ROWS) return null;
        var w = rows[i];
        var span = q(w, '[dir="auto"]');
        var body = text(span);
        if (!body) return null; // a divider/system row, or image-only -- out of scope
        return bentoMsgrMessageRow({
          cid: cid,
          body: body,
          outgoing: messageOutgoing(w),
          group: group,
          convName: convName,
          rawId: attr(w, "data-id") || attr(w, "id") || "",
          index: i,
          whenText: whenText(w)
        });
      },
      function (row) {
        messages.push(row);
      }
    );
  }

  // Counts-only diagnostic: never a name or any message text. ``failures`` surfaces rows that threw
  // during scraping, so a selector drift is observable without logging content. Best-effort, like
  // every chrome.runtime.sendMessage in common.js: the callback clears lastError, no re-wrap.
  function sendDiag(convCount, msgCount, unreadCount, failures, removal) {
    var diag = bentoMsgrScrapeDiag({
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
      account: MESSENGER_ACCOUNT,
      source: "messenger",
      ids: ids,
      complete: complete,
      removals: removals
    };
    if (floor !== null && floor !== undefined) payload.floor = floor;
    chrome.runtime.sendMessage(payload, function () { void chrome.runtime.lastError; });
  }

  function scrapeMessenger() {
    var messages = [];
    var inboxIds = [];
    var listMeta = [];
    var links = listLinks();
    var fails = scrapeList(messages, inboxIds, listMeta, links);
    var listTruncated = messages.length >= Bento.MAX_ROWS; // list scraped first, so this is the list's own cap
    fails += scrapeOpen(messages, links);
    var unread = 0;
    for (var i = 0; i < messages.length; i++) if (messages[i].unread) unread++;
    // Decide the removal pass BEFORE the diag so the diag can report its floor or the reason it
    // skipped. The two DOM gates (truncated, top-drawn) and the pure floor math live in the pass.
    var removal = bentoMsgrRemovalPass(listMeta, listTruncated, listTopDrawn(links), new Date());
    sendDiag(inboxIds.length, messages.length, unread, fails, removal);
    if (inboxIds.length) {
      // (1) Add-only membership, always: post the conversation ids seen so each appears in Bento's
      // inbox. This pass NEVER removes, so it can only surface conversations -- it is the sole way the
      // oldest drawn rows (which sit at or below the removal floor) ever enter the inbox.
      postInboxTruth(inboxIds, false, false, null);
      // (2) Removal pass, only when the drawn list is a trustworthy recency-ordered, fully-drawn top:
      // sweep out conversations NEWER than the floor that are gone from the list (deleted or archived
      // in Messenger). The floor is the oldest UNPINNED drawn row rounded up; a null floor means the
      // list could not be trusted (reason in the diag) -- skip removal so a virtualised or partly
      // drawn list never archives a conversation that is still there. A pinned conversation is always
      // drawn, so always in inboxIds, so the server never removes it even when the pass fires.
      if (removal.floor !== null) postInboxTruth(inboxIds, true, true, removal.floor);
    }
    return {
      account: MESSENGER_ACCOUNT,
      account_name: MESSENGER_ACCOUNT_NAME,
      messages: messages
    };
  }

  // Read-only: no BENTO_APPLY_ACTIONS listener. Bento never drives the Messenger web client -- it
  // never archives, marks read, or sends. Archive/read a Scott does in Bento stay Bento-local (the
  // server keeps a messenger row's membership exactly like a Slack DM).

  Bento.start("messenger", scrapeMessenger);
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    hash: bentoMsgrHash,
    convIdFromHref: bentoMsgrConvIdFromHref,
    parseWhen: bentoMsgrParseWhen,
    isSelfConversation: bentoMsgrIsSelfConversation,
    removalFloor: bentoMsgrRemovalFloor,
    removalPass: bentoMsgrRemovalPass,
    scrapeDiag: bentoMsgrScrapeDiag,
    firstLineOf: bentoMsgrFirstLineOf,
    toSnippet: bentoMsgrToSnippet,
    listRow: bentoMsgrListRow,
    messageRow: bentoMsgrMessageRow,
    collect: bentoMsgrCollect,
    MESSENGER_ACCOUNT: MESSENGER_ACCOUNT
  };
}
