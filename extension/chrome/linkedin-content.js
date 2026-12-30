// linkedin-content.js — Bento LinkedIn messaging scraper (https://www.linkedin.com/messaging/*).
//
// Loads after common.js in the same ISOLATED world and registers a "linkedin" source. Reads the
// rendered conversation LIST (one row per conversation) and the OPEN conversation's messages from
// the DOM -- the Facebook Messenger model (messenger-content.js) -- and sends nothing but message
// fields. It is strictly READ-ONLY: like the Messenger source it NEVER drives the web client, so it
// never archives, never marks read, and of course never sends. Bento's own archive/read stay
// Bento-local (the server keeps a linkedin row's membership exactly like a Slack DM). No token,
// cookie or session secret is ever read or sent; message text and names never enter a log (diags
// carry counts only).
//
// DOM map (best-effort and UNVERIFIED on the live client -- linkedin.com churns its class names, so
// every selector anchors on a STABLE semantic FIRST: an href pattern, an ARIA role, or an aria-label;
// msg-* class names are only a SECONDARY fallback. A selector that drifts is COUNTED as a scrape
// failure (bentoLiCollect) and shows in the coarse diag, so drift is observable without logging
// content, and never throws fatally; the pure helpers below carry the real logic and are unit-tested):
//   conversation list : a[href*="/messaging/thread/"]  (one link per conversation)
//                       row     = nearest [role="row"]/[role="listitem"] ancestor, else an <li> whose
//                                 class contains "conversation-listitem", else the link
//                       id      = the "/messaging/thread/<id>/" path segment
//                       name    = the row's aria-label first segment, else a "participant-names"
//                                 element, else the first dir="auto"/aria-hidden text span
//                       snippet = a "message-snippet" element, else the row's LAST readable text span
//                       unread  = aria-label contains "unread", or a class/data-testid/badge saying so
//                       group   = 2+ avatar <img> in the row (a group thread stacks faces)
//                       time    = a <time datetime="..."> ISO value (machine-readable, unlike
//                                 Messenger), else its text, else a "time-stamp" element (see parseWhen)
//                       pinned  = aria-label/title/class saying "pin"/"pinned", best-effort
//   open conversation : [role="main"] / ".msg-s-message-list"  container
//                       row     = descendant [role="row"] / ".msg-s-event-listitem" / ".msg-s-message-list__event"
//                       text    = a ".msg-s-event-listitem__body" element, else the row's dir="auto" text
//                       sender  = a ".msg-s-message-group__name" element in the row's group
//                       self    = the row/group aria-label names the sender as you, OR the group's
//                                 sender name equals the signed-in user's name. Identity is PROVEN from
//                                 the rendered page (the global-nav "me" photo's alt text), never from a
//                                 session or cookie; best-effort, see bentoLiIsSelfName / scrapeOpen. A
//                                 missed self only mislabels the sender -- it never sends anything.
//
// The pure helpers and row builders below sit at module scope (no DOM), so they are unit-testable
// under node exactly like messenger-content.js; the IIFE does the DOM reading and calls them.

var LINKEDIN_SNIPPET_LEN = 200;

// The one fixed LinkedIn account. The page does not reliably expose Scott's own name, and a LinkedIn
// session is never an identity, so every conversation files under this single account. Kept in step
// with src/bento/models.py LINKEDIN_ACCOUNT, which routes it to the personal summary provider,
// fail-closed (a LinkedIn chat is private data, never a work/Vertex model).
var LINKEDIN_ACCOUNT = "linkedin";
var LINKEDIN_ACCOUNT_NAME = "LinkedIn";

function bentoLiToSnippet(body) {
  var one = (body || "").replace(/\s+/g, " ").trim();
  return one.length > LINKEDIN_SNIPPET_LEN ? one.slice(0, LINKEDIN_SNIPPET_LEN) : one;
}

// LinkedIn prefixes a conversation's LIST preview with "You: " when the latest line is one Scott
// sent. Detect that, and strip the prefix from displayed text. True only for the list preview; the
// open conversation marks an outgoing message structurally (f.outgoing), so this never applies there.
var BENTO_LI_YOU_PREFIX = /^You:\s/;
function bentoLiIsOwnPreview(snippet) {
  return BENTO_LI_YOU_PREFIX.test(snippet || "");
}
function bentoLiStripYouPrefix(snippet) {
  return (snippet || "").replace(/^You:\s+/, "");
}

function bentoLiFirstLineOf(body) {
  var lines = (body || "").split("\n");
  for (var i = 0; i < lines.length; i++) {
    var ln = lines[i].replace(/\s+/g, " ").trim();
    if (ln) return ln.length > LINKEDIN_SNIPPET_LEN ? ln.slice(0, LINKEDIN_SNIPPET_LEN) : ln;
  }
  return "";
}

// A short, stable, COLON-FREE hash. source_message_id must carry no colon: the server's
// set_inbox_truth splits an id at its first colon to match message_id, so a colon would misalign it.
function bentoLiHash(s) {
  var h = 5381;
  var str = String(s || "");
  for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// The conversation id out of a LinkedIn "/messaging/thread/<id>/" href (or path). "" when absent.
// LinkedIn threads are keyed on this id (an opaque thread urn fragment).
function bentoLiConvIdFromHref(href) {
  var m = (href || "").match(/\/messaging\/thread\/([^/?#]+)/);
  return m ? m[1] : "";
}

// Parse the rendered time to epoch SECONDS, best-effort and STABLE for a given value. LinkedIn often
// exposes a machine-readable <time datetime="YYYY-MM-DDThh:mm"> ISO value, so that is the FIRST branch:
// an ISO date-time (or date) parses directly. The text-label branches then follow as a fallback for a
// client that renders only a label: a clock time today, a weekday this week, a month/day, or a numeric
// date each parse to a fixed past instant, which is what the archive guard and ordering need. Returns
// null for empty or a drifting relative form ("2m", "now") -- the server then orders that row by
// received_at. ``nowDate`` is injectable so tests are deterministic.
function bentoLiParseWhen(s, nowDate) {
  var t = (s || "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  var now = nowDate || new Date();
  // A machine-readable ISO datetime attribute (LinkedIn's <time datetime="...">): parse it directly.
  var iso = t.match(/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/);
  if (iso) {
    var di = new Date(t);
    return isNaN(di.getTime()) ? null : Math.floor(di.getTime() / 1000);
  }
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

// The inbox-truth removal floor for a drawn LinkedIn list, as epoch SECONDS, or null when no removal
// is safe. The list is recency-ordered from the top, so once the top is drawn every conversation NOT
// drawn is older than the oldest drawn row: a floor there keeps virtualised rows safe while a deleted
// (newer, now absent) one drops out. Each time rounds UP to its label's coarseness (clock -> the whole
// minute, else the whole day) so no off-screen row sharing it is swept. A PINNED row is EXCLUDED (pins
// sit out of recency order, and being always drawn are never swept). Returns null when untrustworthy:
// empty, all-pinned, or no parseable time. Pure and DOM-free; mirrors the Messenger floor (DST-safe).
function bentoLiRemovalFloor(rows, nowDate) {
  var list = Array.isArray(rows) ? rows : [];
  if (!list.length) return null;
  var floor = null;
  for (var i = 0; i < list.length; i++) {
    var r = list[i] || {};
    if (r.pinned) continue; // a pin sits out of recency order -> skip it; the unpinned rows set the floor
    var t = (r.whenText || "").replace(/\s+/g, " ").trim();
    var base = bentoLiParseWhen(t, nowDate);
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
function bentoLiRemovalPass(rows, listTruncated, topDrawn, nowDate) {
  if (listTruncated) return { floor: null, reason: "truncated" };
  if (!topDrawn) return { floor: null, reason: "top-not-drawn" };
  var list = Array.isArray(rows) ? rows : [];
  if (!list.length) return { floor: null, reason: "empty" };
  var unpinned = 0;
  for (var i = 0; i < list.length; i++) if (!(list[i] && list[i].pinned)) unpinned++;
  if (!unpinned) return { floor: null, reason: "pinned" };
  var floor = bentoLiRemovalFloor(list, nowDate);
  if (floor === null) return { floor: null, reason: "no-time" };
  return { floor: floor, reason: "" };
}

// The skip-reason diag key for a removal reason, camelCased: "top-not-drawn" -> "removalSkipTopNotDrawn".
// The reason rides in the KEY because the server's /api/diag logger reduces a string VALUE to its
// length (so the word would be invisible) but prints key names verbatim. Pure.
function bentoLiRemovalSkipKey(reason) {
  var parts = String(reason || "").split("-");
  var suffix = "";
  for (var i = 0; i < parts.length; i++) suffix += parts[i].charAt(0).toUpperCase() + parts[i].slice(1);
  return "removalSkip" + suffix;
}

// Whether a message group's sender name is the signed-in user (Scott), so the message is outgoing.
// Pure and DOM-free: both names are read off the rendered page by the caller (the group's name element
// and the global-nav "me" photo's alt text) -- identity is proven from the page, never a session. True
// only when both are non-empty and equal, case- and whitespace-insensitive. A false negative merely
// mislabels the sender; nothing is ever sent on this signal.
function bentoLiIsSelfName(senderName, selfName) {
  var a = String(senderName || "").replace(/\s+/g, " ").trim().toLowerCase();
  var b = String(selfName || "").replace(/\s+/g, " ").trim().toLowerCase();
  return !!a && !!b && a === b;
}

/**
 * Build the counts-only "linkedin-scrape" diagnostic payload. Content-free by construction: only
 * counts, the open flag, the host, and the removal pass's PRIVACY-SAFE outcome ever go in -- never a
 * name or any message text. Takes an options object (like the row builders) so the fields are named
 * at the call site. Pure: ``open``/``host``/``now`` are passed in, so both branches are unit-testable.
 *
 * @param {Object} d
 * @param {number} d.conversations  conversations seen in the drawn list (-> diag.conversations)
 * @param {number} d.rows           total message rows scraped, list + open conversation (-> diag.rows)
 * @param {number} d.unread         unread rows among them (-> diag.unread)
 * @param {number} d.failures       rows that threw while scraping, a selector-drift signal (-> diag.failures)
 * @param {{floor: (number|null), reason: string}} d.removal  the removal pass result (bentoLiRemovalPass)
 * @param {number} d.open           1 when a conversation is open, else 0
 * @param {string} d.host           location.host of the scraped tab
 * @param {Date} [d.now]            injectable "now" for the coarse floor age; defaults to new Date()
 * @returns {Object} the payload: {type:"linkedin-scrape", conversations, rows, unread, failures,
 *   open, host} PLUS the removal outcome -- when the pass fired, removalFired:true and
 *   removalFloorAgeDays (the floor's age in WHOLE DAYS, floored at 0, never the floor's exact epoch);
 *   when it stood down, a single camelCase boolean key naming why (removalSkipPinned /
 *   removalSkipTruncated / removalSkipTopNotDrawn / removalSkipEmpty / removalSkipNoTime). Scalars
 *   and key names are what /api/diag logs verbatim.
 */
function bentoLiScrapeDiag(d) {
  var o = d || {};
  var diag = {
    type: "linkedin-scrape",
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
    diag[bentoLiRemovalSkipKey(removal.reason)] = true;
  }
  return diag;
}

// The one builder that knows the LinkedIn row contract. Its caller supplies a conversation id, an id
// prefix + colon-free seed, the sender fields, the displayed text, and (list rows only) an unread
// flag; this assembles the stored shape, groups on the conversation id, labels the DM-style chip, and
// parses an absolute time to a ts. Returns null without a conversation id (nothing to group on).
function bentoLiRow(f, nowDate) {
  var cid = f.cid || "";
  if (!cid) return null;
  var row = {
    source: "linkedin",
    source_message_id: f.prefix + cid + "_" + bentoLiHash(f.idSeed),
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
  var ts = bentoLiParseWhen(f.whenText || "", nowDate);
  if (ts !== null) row.ts = ts;
  return row;
}

// A conversation's LIST row -- its latest rendered state. The id is keyed on the sender, the snippet,
// and the PARSED (absolute) time -- never the raw displayed time. A drifting relative label parses to
// null and so contributes nothing, so "2m" -> "3m" keeps the same id and never resurrects a
// conversation the user archived in Bento with no new message. A genuinely new message changes the
// snippet or (for a repeated identical text) the absolute time, minting a new id that resurfaces it.
function bentoLiListRow(f, nowDate) {
  var name = f.name || "";
  var snippet = bentoLiToSnippet(f.snippet || "");
  var parsed = bentoLiParseWhen(f.whenText || "", nowDate);
  // A "You: …" preview is a line Scott sent: mark it his own (self), like an outgoing message, and
  // strip the prefix from the stored text. Seed the id on the RAW name and UNSTRIPPED snippet so a
  // row already stored under the old shape upserts in place rather than duplicating.
  var own = bentoLiIsOwnPreview(snippet);
  var idSeed = name + "\x1f" + snippet + "\x1f" + (parsed === null ? "" : String(parsed));
  var shown = own ? bentoLiStripYouPrefix(snippet) : snippet;
  return bentoLiRow({
    cid: f.cid || "",
    prefix: "L",
    idSeed: idSeed,
    from_name: own ? "me" : name,
    from_address: own ? "self" : "", // an incoming preview has no reliable sender; the open scrape marks self
    // Always record who the conversation is with so the list and header can name the contact, never a
    // bare "me". A self ("You:") preview is from "me", so the OTHER party -- the conversation name --
    // is the recipient; an incoming preview is from the contact (from_name above), so it was sent TO
    // "me". The web list derives the contact from either the sender or this to_line.
    to: own ? name : "me",
    subject: bentoLiFirstLineOf(shown) || name,
    group: f.group,
    whenText: f.whenText,
    snippet: shown,
    body_text: shown,
    unread: !!f.unread
  }, nowDate);
}

// One message in the OPEN conversation. Null for an empty body (image-only messages are out of
// scope); the sender is "self" for an outgoing message, else the conversation's contact or group.
function bentoLiMessageRow(f, nowDate) {
  var body = f.body || "";
  if (!body) return null;
  return bentoLiRow({
    cid: f.cid || "",
    prefix: "M",
    idSeed: f.rawId ? f.rawId : (String(f.index || 0) + "\x1f" + body),
    from_name: f.outgoing ? "me" : (f.convName || ""),
    from_address: f.outgoing ? "self" : "",
    // An outgoing message is from "me", so the conversation name is the recipient; an incoming message
    // is from the contact (from_name above) and needs no to-line. Keeps the header naming the contact
    // even on a thread whose only stored rows are Scott's own sends.
    to: f.outgoing ? (f.convName || "") : "",
    subject: bentoLiFirstLineOf(body) || f.convName || bentoLiToSnippet(body),
    group: f.group,
    whenText: f.whenText,
    snippet: bentoLiToSnippet(body),
    body_text: body
  }, nowDate);
}

// Run extract(i) for each index and hand each truthy result to onRow; a row whose extract THROWS is
// counted, not fatal (one malformed DOM row must never sink the whole scrape). Returns the failure
// count, which the counts-only diagnostic reports so a selector drift is observable. Pure and
// DOM-free, so the recovery/counting contract is unit-testable without a browser.
function bentoLiCollect(count, extract, onRow) {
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
  if (!window.Bento || window.__bentoLinkedinStarted) return;
  window.__bentoLinkedinStarted = true;

  var Bento = window.Bento;
  var q = Bento.q;
  var attr = Bento.attr;
  var text = Bento.text;

  function classOf(el) {
    return (el && attr(el, "class")) || "";
  }

  function openConvId() {
    return bentoLiConvIdFromHref(location.pathname || "");
  }

  // The rendered time for a scope: a <time datetime="..."> ISO value FIRST (machine-readable, unlike
  // Messenger -- bentoLiParseWhen parses it exactly), else the <time> text, else a "time-stamp"
  // element's text, else "".
  function whenText(scope) {
    var t = q(scope, "time");
    if (t) {
      var dt = attr(t, "datetime");
      if (dt) return dt;
      var tt = text(t);
      if (tt) return tt;
    }
    var ts = q(scope, '[class*="time-stamp"]');
    if (ts) { var stampText = text(ts); if (stampText) return stampText; }
    return "";
  }

  // Every conversation-list LINK, as an array. The list is a set of links to "/messaging/thread/<id>";
  // anchoring on the href is the one stable signal (class names churn). De-duped by conversation id so a
  // link that appears twice in the DOM (e.g. an aria duplicate) yields one row.
  function listLinks() {
    var anchors = document.querySelectorAll('a[href*="/messaging/thread/"]');
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < anchors.length; i++) {
      var cid = bentoLiConvIdFromHref(attr(anchors[i], "href"));
      if (!cid || seen[cid]) continue;
      seen[cid] = true;
      out.push(anchors[i]);
    }
    return out;
  }

  // The conversation-list ROW element for a link: its nearest role=row/listitem/gridcell ancestor, else
  // an <li> whose class contains "conversation-listitem", else the link itself. The row scopes the
  // name, snippet, time, unread and group reads.
  function rowOf(link) {
    var el = link;
    while (el && el !== document.body) {
      var role = attr(el, "role");
      if (role === "row" || role === "listitem" || role === "gridcell") return el;
      if (el.tagName === "LI" && classOf(el).indexOf("conversation-listitem") >= 0) return el;
      el = el.parentElement;
    }
    return link;
  }

  // The conversation name for a row: its aria-label's first segment, else a "participant-names"
  // element, else its first dir="auto"/aria-hidden text span. The aria-label often reads
  // "<Name>, <preview>, <time>" -- take the part before the first comma or middot.
  function rowName(row, link) {
    var label = attr(link, "aria-label") || attr(row, "aria-label");
    if (label) return label.split(/,|·/)[0].trim();
    var pn = q(row, '[class*="participant-names"]');
    if (pn) { var p = text(pn); if (p) return p; }
    var span = q(row, '[dir="auto"]') || q(row, '[aria-hidden="true"]');
    return text(span);
  }

  // The message preview for a row: a "message-snippet" element, else the row's LAST readable
  // dir="auto"/aria-hidden text span (LinkedIn renders the name first, the preview last). "" when none.
  function rowSnippet(row) {
    var snip = q(row, '[class*="message-snippet"]');
    if (snip) { var s = text(snip); if (s) return s; }
    var spans = row.querySelectorAll ? row.querySelectorAll('[dir="auto"], [aria-hidden="true"]') : [];
    for (var i = spans.length - 1; i >= 0; i--) {
      var tx = text(spans[i]);
      if (tx) return tx;
    }
    return "";
  }

  // Whether a conversation-list row is UNREAD. Best-effort and UNVERIFIED on the live client: an
  // aria-label naming it unread, or an unread class/data attribute/badge, else false. A missed unread
  // only costs a bold badge, never correctness.
  function rowUnread(row, link) {
    var label = (attr(link, "aria-label") || attr(row, "aria-label") || "").toLowerCase();
    if (label.indexOf("unread") >= 0) return true;
    if (q(row, '[class*="unread"]')) return true;
    if (q(row, '[data-testid*="unread" i]')) return true;
    if (q(row, '[class*="notification-badge"]')) return true;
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
  // signal is best-effort and UNVERIFIED: a "pinned" class or data flag, else an aria-label/title
  // naming a pin. A missed pin is still fenced by the floor; a detected one is the clean cue to fall
  // back to add-only.
  function rowPinned(row, link) {
    if (!row || !row.querySelectorAll) return false;
    if (q(row, '[class*="pinned" i]')) return true;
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
    return bentoLiCollect(
      links.length,
      function (i) {
        if (messages.length >= Bento.MAX_ROWS) return null;
        var link = links[i];
        var row = rowOf(link);
        var wt = whenText(row);
        listMeta.push({ whenText: wt, pinned: rowPinned(row, link) });
        return bentoLiListRow({
          cid: bentoLiConvIdFromHref(attr(link, "href")),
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
      if (bentoLiConvIdFromHref(attr(links[i], "href")) === openId) return links[i];
    }
    return null;
  }

  // The signed-in user's display name, read best-effort from the global nav's "me" photo alt text.
  // "" when absent. Identity proven from the rendered page -- never a session, cookie or token.
  function signedInName() {
    var img = q(document, 'img[class*="global-nav__me-photo"]');
    return img ? (attr(img, "alt") || "") : "";
  }

  // The sender name for an open-conversation message row: the enclosing message group's
  // "msg-s-message-group__name" element, best-effort. "" when none.
  function messageSenderName(row) {
    var el = row;
    while (el && el !== document.body) {
      if (classOf(el).indexOf("msg-s-message-group") >= 0) {
        var n = q(el, '[class*="msg-s-message-group__name"]');
        if (n) { var t = text(n); if (t) return t; }
      }
      el = el.parentElement;
    }
    var within = q(row, '[class*="msg-s-message-group__name"]');
    return within ? text(within) : "";
  }

  // Whether a message row in the OPEN conversation is OUTGOING (Scott's own). Best-effort and
  // UNVERIFIED: an aria-label naming the sender as "You", OR the message group's sender name equals the
  // signed-in user's name (bentoLiIsSelfName). A missed outgoing only mislabels the sender; it never
  // sends anything.
  function messageOutgoing(row, selfName) {
    var label = (attr(row, "aria-label") || "").toLowerCase();
    if (/\byou (sent|replied|said)\b/.test(label) || label.indexOf("you:") === 0) return true;
    return bentoLiIsSelfName(messageSenderName(row), selfName);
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
    var selfName = signedInName();
    var main = q(document, '[role="main"]') || q(document, '[class*="msg-s-message-list"]') || document;
    var matched = main.querySelectorAll
      ? main.querySelectorAll('[role="row"], [class*="msg-s-event-listitem"], [class*="msg-s-message-list__event"]')
      : [];
    // The three selectors overlap (a "msg-s-message-list__event" <li> wraps a "msg-s-event-listitem"),
    // so one message can match twice as an ancestor AND a descendant. Keep only the LEAF matches -- drop
    // any matched node that contains another matched node -- so a message is scraped exactly once.
    var rows = [];
    for (var ri = 0; ri < matched.length; ri++) {
      var isLeaf = true;
      for (var rj = 0; rj < matched.length; rj++) {
        if (ri !== rj && matched[ri].contains && matched[ri].contains(matched[rj])) { isLeaf = false; break; }
      }
      if (isLeaf) rows.push(matched[ri]);
    }
    return bentoLiCollect(
      rows.length,
      function (i) {
        if (messages.length >= Bento.MAX_ROWS) return null;
        var w = rows[i];
        var bodyEl = q(w, '[class*="msg-s-event-listitem__body"]');
        var body = bodyEl ? text(bodyEl) : text(q(w, '[dir="auto"]'));
        if (!body) return null; // a divider/system row, or image-only -- out of scope
        return bentoLiMessageRow({
          cid: cid,
          body: body,
          outgoing: messageOutgoing(w, selfName),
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
    var diag = bentoLiScrapeDiag({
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
      account: LINKEDIN_ACCOUNT,
      source: "linkedin",
      ids: ids,
      complete: complete,
      removals: removals
    };
    if (floor !== null && floor !== undefined) payload.floor = floor;
    chrome.runtime.sendMessage(payload, function () { void chrome.runtime.lastError; });
  }

  function scrapeLinkedin() {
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
    var removal = bentoLiRemovalPass(listMeta, listTruncated, listTopDrawn(links), new Date());
    sendDiag(inboxIds.length, messages.length, unread, fails, removal);
    if (inboxIds.length) {
      // (1) Add-only membership, always: post the conversation ids seen so each appears in Bento's
      // inbox. This pass NEVER removes, so it can only surface conversations -- it is the sole way the
      // oldest drawn rows (which sit at or below the removal floor) ever enter the inbox.
      postInboxTruth(inboxIds, false, false, null);
      // (2) Removal pass, only when the drawn list is a trustworthy recency-ordered, fully-drawn top:
      // sweep out conversations NEWER than the floor that are gone from the list (deleted or archived
      // in LinkedIn). The floor is the oldest UNPINNED drawn row rounded up; a null floor means the
      // list could not be trusted (reason in the diag) -- skip removal so a virtualised or partly
      // drawn list never archives a conversation that is still there. A pinned conversation is always
      // drawn, so always in inboxIds, so the server never removes it even when the pass fires.
      if (removal.floor !== null) postInboxTruth(inboxIds, true, true, removal.floor);
    }
    return {
      account: LINKEDIN_ACCOUNT,
      account_name: LINKEDIN_ACCOUNT_NAME,
      messages: messages
    };
  }

  // Read-only: no BENTO_APPLY_ACTIONS listener. Bento never drives the LinkedIn web client -- it
  // never archives, marks read, or sends. Archive/read a Scott does in Bento stay Bento-local (the
  // server keeps a linkedin row's membership exactly like a Slack DM).

  Bento.start("linkedin", scrapeLinkedin);
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    hash: bentoLiHash,
    convIdFromHref: bentoLiConvIdFromHref,
    parseWhen: bentoLiParseWhen,
    removalFloor: bentoLiRemovalFloor,
    removalPass: bentoLiRemovalPass,
    scrapeDiag: bentoLiScrapeDiag,
    firstLineOf: bentoLiFirstLineOf,
    toSnippet: bentoLiToSnippet,
    listRow: bentoLiListRow,
    messageRow: bentoLiMessageRow,
    collect: bentoLiCollect,
    isSelfName: bentoLiIsSelfName,
    LINKEDIN_ACCOUNT: LINKEDIN_ACCOUNT
  };
}
