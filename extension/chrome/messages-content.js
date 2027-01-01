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

// A platform phrase search caps its read of Google Messages' own search results well below a full history so a
// common phrase can't pull a huge slice; when the results fill to the cap "truncated" rides back so the worker
// can tell Scott the hits are capped, not all of them. Mirrors content.js's GMAIL_SEARCH_MAX (a2865).
var MESSAGES_SEARCH_MAX = 50;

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
// there. The match is "You:" and a space (the snippet is already collapsed and trimmed).
// While the list is loading it has "You:" alone, which used to be kept as a text from the contact (a3022).
var BENTO_MSG_YOU_PREFIX = /^You:(\s+|$)/;
function bentoMsgIsOwnPreview(snippet) {
  return BENTO_MSG_YOU_PREFIX.test(snippet || "");
}
function bentoMsgStripYouPrefix(snippet) {
  return (snippet || "").replace(BENTO_MSG_YOU_PREFIX, "");
}

// Whether a conversation is a NOTE-TO-SELF -- Scott texting his own number. Google Messages labels
// that thread "You" (its own name for the self-conversation), distinct from any real contact's name.
// When the conversation is a self-thread, Scott's own (self) line is addressed to himself, so its
// recipient is "me" -- the one signal that tells the server (is_self_addressed) this is a note-to-self
// and must keep the thread in the inbox and resurface it unread (the QE/QA path), apart from an
// ordinary outgoing text to a contact (whose recipient is the contact's name). A real contact's name
// never reads "You", so an ordinary chat is unchanged. Case-insensitive, trimmed, matching the
// client's rendered label -- the same English-label assumption as the "You:" preview rule above.
function bentoMsgIsSelfConversation(convName) {
  return /^you$/i.test(String(convName || "").trim());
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

// The conversation id out of a "/web/conversations/<id>" href (or path). "" when absent, and for "new", the
// Start chat page: no conversation is open there.
function bentoMsgConvIdFromHref(href) {
  var m = (href || "").match(/conversations\/([^/?#]+)/);
  return m && m[1] !== "new" ? m[1] : "";
}

// Google Messages' timestamp element stacks TWO spans -- a screen-reader LONG form and the visible SHORT
// form -- so its innerText reads "Thursday\nThu", and a label whose forms coincide doubles as
// "2:34 PM\n2:34 PM" or "Dec 20\nDec 20". Take the FIRST non-empty line (the long, parseable form) and
// collapse its inner whitespace; a single-line label passes through unchanged. Without this the anchored
// weekday/clock/date regexes see "Thursday Thu" and fail, the row gets no ts, and Bento shows the ingest
// time (a2801). Pure, so the doubling is unit-testable.
function bentoMsgLabelLine(s) {
  var lines = String(s == null ? "" : s).split(/[\r\n]+/);
  for (var i = 0; i < lines.length; i++) {
    var t = lines[i].replace(/\s+/g, " ").trim();
    if (t) return t;
  }
  return "";
}

// A bubble's text with its line breaks. The page draws a break as a <br> or a block of its own, which textContent
// runs together (a2905). A walk, not innerText: a tab nobody is looking at must read the same as one on screen.
function bentoMsgWords(el) {
  var out = "";
  var due = false; // a block began or ended, so the next words start a line
  function put(s) {
    if (due && out && out.slice(-1) !== "\n") out += "\n";
    due = false;
    out += s;
  }
  (function walk(n) {
    if (n.nodeType === 3) {
      if (!due || /\S/.test(n.nodeValue)) put(n.nodeValue);
      return;
    }
    if (n.tagName === "BR") { put("\n"); return; }
    var block = /^(DIV|P|LI)$/.test(n.tagName || "");
    if (block) due = true;
    Array.prototype.forEach.call(n.childNodes || [], walk);
    if (block) due = true;
  })(el || {});
  return out.trim();
}

// Parse the rendered time text to epoch SECONDS, best-effort and STABLE for a given text (the client
// exposes no machine time). Absolute forms (a clock time today, a weekday this week, a month/day, a
// numeric date) parse to a fixed past instant, which is what the archive guard and ordering need.
// Returns null for empty or a drifting relative form ("2 min", "now") -- the server then orders that
// row by received_at. ``nowDate`` is injectable so tests are deterministic.
function bentoMsgParseWhen(s, nowDate) {
  var t = bentoMsgLabelLine(s);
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
  // A weekday this week, at most 6 days back, optionally with a clock time ("Thu", "Thursday", "Thu 2:34 PM").
  // Anchored to the EXACT weekday names (whole string) so a real word like "Sunny"/"Monster" is never taken
  // for a day. The displayed day is stable across the week it is shown, which is what the id/ordering need.
  var days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  var wdm = t.match(
    /^(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|wed|thu|fri|sat)(?:\s+(\d{1,2}):(\d{2})\s*(AM|PM)?)?$/i
  );
  if (wdm) {
    var wd = days.indexOf(wdm[1].slice(0, 3).toLowerCase());
    var back = (now.getDay() - wd + 7) % 7;
    if (back === 0) back = 7;
    var d2 = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    if (wdm[2]) {
      var wh = parseInt(wdm[2], 10);
      var wap = (wdm[4] || "").toUpperCase();
      if (wap === "PM" && wh < 12) wh += 12;
      if (wap === "AM" && wh === 12) wh = 0;
      d2.setHours(wh, parseInt(wdm[3], 10), 0, 0);
    }
    return Math.floor(d2.getTime() / 1000);
  }
  if (/^yesterday$/i.test(t)) {
    var y2 = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    return Math.floor(y2.getTime() / 1000);
  }
  return null; // relative/unrecognised -> server falls back to received_at
}

// Parse a FULLY-QUALIFIED absolute datetime label to epoch SECONDS, or null. Google Messages exposes a
// bubble's EXACT send/receive time only inside mws-text-message-part[aria-label], written as
// "Mon D, YYYY at H:MM AM/PM" -- a full month name, day, four-digit year and clock time. Unlike the
// relative list labels this is unambiguous, so it needs no reference "now" (the year is present). Local
// date components build the instant in the page's own zone (Scott's), which is what the label means.
var BENTO_MSG_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
var BENTO_MSG_ABS_RE = /^([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})\s+at\s+(\d{1,2}):(\d{2})\s*(AM|PM)?$/i;
function bentoMsgParseAbsWhen(s) {
  var t = bentoMsgLabelLine(s);
  var m = t.match(BENTO_MSG_ABS_RE);
  if (!m) return null;
  var mi = BENTO_MSG_MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
  if (mi < 0) return null;
  var h = parseInt(m[4], 10);
  var ap = (m[6] || "").toUpperCase();
  if (ap === "PM" && h < 12) h += 12;
  if (ap === "AM" && h === 12) h = 0;
  var dt = new Date(parseInt(m[3], 10), mi, parseInt(m[2], 10), h, parseInt(m[5], 10));
  return isNaN(dt.getTime()) ? null : Math.floor(dt.getTime() / 1000);
}

// A Google Messages RELATIVE age label resolved to epoch SECONDS as of ``nowDate``, or null. The list
// renders a recent conversation's time as "Now"/"just now" or a spelled age ("5 min", "2 hr") -- the most
// precise label there is, fixed once anchored to the read moment. "Now" is the read minute; "N min"/"N hr"
// (and the minute/hour/minutes/hours spellings) step back from it, ROUNDED to the unit (minute/hour) the
// way the heal rounds, so the instant is stable across the window the label is shown. NEVER feeds a list
// id (the age drifts on screen); only row.ts, so an age ticking over keeps the id stable (no false
// resurrection) while its ordering position updates. ``nowDate`` is injectable for tests.
var BENTO_MSG_AGE_RE = /^(\d+)\s*(min|mins|minute|minutes|hr|hrs|hour|hours)$/i;
function bentoMsgParseAge(s, nowDate) {
  var t = bentoMsgLabelLine(s);
  if (!t) return null;
  var d = new Date((nowDate || new Date()).getTime());
  if (/^(now|just now)$/i.test(t)) {
    d.setSeconds(0, 0);
    return Math.floor(d.getTime() / 1000);
  }
  var m = t.match(BENTO_MSG_AGE_RE);
  if (!m) return null;
  var n = parseInt(m[1], 10);
  if (/^h/i.test(m[2])) {
    d.setHours(d.getHours() - n, 0, 0, 0); // back n hours, floored to the top of the hour
  } else {
    d.setMinutes(d.getMinutes() - n, 0, 0); // back n minutes, floored to the whole minute
  }
  return Math.floor(d.getTime() / 1000);
}

// A row's ts: the EXACT absolute time (a bubble's aria-label "Mon D, YYYY at H:MM AM/PM") when present,
// else the parsed absolute list label (weekday/clock/date), else the relative age ("Now"/"5 min"/"2 hr")
// resolved against ``nowDate``. null when none parse. The one place every time shape becomes a ts, so
// thread bubbles order by their exact time and list rows by their label. NEVER returns the scrape clock
// unanchored -- an age is always relative to a real read moment. Used for row.ts only, never a list id.
function bentoMsgTs(whenText, nowDate) {
  var abs = bentoMsgParseAbsWhen(whenText || "");
  if (abs !== null) return abs;
  var when = bentoMsgParseWhen(whenText || "", nowDate);
  return when !== null ? when : bentoMsgParseAge(whenText || "", nowDate);
}

// The EXACT time label out of a bubble's aria-label. Google Messages writes it as
// "<Name> said: <text>. Received on Mon D, YYYY at H:MM AM/PM. End-to-end encrypted." (incoming) or
// "You said: <text>. Sent on Mon D, YYYY at H:MM AM/PM. Read. …" (outgoing). Anchored on the date
// SHAPE after "Received on"/"Sent on", not merely the phrase, so a message whose own text contains those
// words can't be mistaken for the timestamp. Returns the label ("Mon D, YYYY at H:MM AM/PM") or "";
// the caller parses it with bentoMsgParseAbsWhen and never falls back to the scrape clock. Pure.
var BENTO_MSG_ARIA_WHEN_RE = /\b(?:received|sent) on ([A-Za-z]+ \d{1,2}, \d{4} at \d{1,2}:\d{2}\s*(?:AM|PM)?)/i;
function bentoMsgAriaWhen(label) {
  var m = (label || "").replace(/\s+/g, " ").match(BENTO_MSG_ARIA_WHEN_RE);
  return m ? m[1].trim() : "";
}

// The sender name out of a bubble's aria-label, which opens "<Name> said: …" (incoming) or "You said: …"
// (outgoing). Returns the name before " said:", or "" when the label doesn't match that shape. Pure.
var BENTO_MSG_ARIA_SENDER_RE = /^(.+?) said:/i;
function bentoMsgAriaSender(label) {
  var m = (label || "").replace(/\s+/g, " ").trim().match(BENTO_MSG_ARIA_SENDER_RE);
  return m ? m[1].trim() : "";
}

// The words out of a bubble's aria-label: what stands between "said: " and the last "Received on"/"Sent on" with its
// date. For a text of emoji alone, which the page draws as an animation with no text in it.
var BENTO_MSG_ARIA_WORDS_RE = /^[^\n]+? said: ([\s\S]+)\. (?:received|sent) on [a-z]+ \d{1,2}, \d{4} at /i;

// Whether a bubble's aria-label names Scott as the sender ("You said: …"). A best-effort cross-check of
// the wrapper's is-outgoing attribute (the attribute wins; this only catches a missing/odd one). Pure.
function bentoMsgAriaOutgoing(label) {
  return /^you said:/i.test((label || "").replace(/\s+/g, " ").trim());
}

// reactors (a2878): the display names out of a reaction badge's accessible label, WHERE the client names
// who reacted ("Reacted with 👍 by Kim Lee and Sam Ray", "👍 2 · Kim, Sam", …). The emoji itself is a
// boundary, so it is passed in and split out. The count and the client's reaction vocabulary ("reacted",
// "with", "by", "people", "you", …) are stripped, what is left splits on commas / "and" / "&" / "·" /
// newlines, and each name is trimmed and de-duplicated with order preserved. Returns [] when the label
// exposes no names (a bare "👍 2") -- the caller then omits ``reactors`` entirely. Read-only; pure.
function bentoMsgReactors(label, emoji) {
  var s = String(label || "");
  if (emoji) s = s.split(emoji).join("\n"); // the emoji glyph delimits the names from the count
  s = s.replace(/️/g, ""); // the heart's variation selector, as elsewhere
  var seen = Object.create(null);
  var names = [];
  s.split(/\s*(?:[,;:·&\n]|\band\b)\s*/i).forEach(function (tok) {
    var name = tok
      .replace(/^\s*\d+\s*/, "") // a leading count ("2 people …")
      .replace(/\b(?:reacted|reactions?|react|with|from|by|people|person|others?|you)\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();
    if (name && !seen[name]) { seen[name] = true; names.push(name); }
  });
  return names;
}

// Whether a string is ONLY a time/date label and so is NEVER real message content: a relative label
// (weekday/clock/"Mon D"/numeric date/yesterday), "now"/"just now", or a full absolute datetime. Reading
// a per-message timestamp AS the body made the phantom bubbles whose whole text is a date (a2801). Mirrors
// the server's _messages_heal.is_time_label so the scraper and the heal agree. A label may be doubled on two lines
// ("Thursday\nThu"), but a text that only BEGINS with a time is a text. Pure; nowDate injectable.
function bentoMsgIsTimeLabel(s, nowDate) {
  var lines = String(s == null ? "" : s).split(/[\r\n]+/).map(bentoMsgLabelLine).filter(Boolean);
  return !!lines.length && lines.every(function (t) {
    return bentoMsgParseWhen(t, nowDate) !== null || bentoMsgParseAbsWhen(t) !== null || bentoMsgParseAge(t, nowDate) !== null;
  });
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
    var t = bentoMsgLabelLine(r.whenText);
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
 * @param {Object} [d.bubbles]      open-thread bubble counts {seen,text,withId,timed,skippedNoText,skippedTimeOnly}
 * @param {string} [d.unproven]     why the open conversation could not be proven (bentoMsgProvenConv)
 * @param {Object} [d.seen]         counts describing the pane, added only when it could not be proven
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
  // The open-thread bubble read, counts only: bubbles seen, those that yielded real text, of those how
  // many carried the wrapper's stable msg-id and how many got an exact parsed time, and the two skip
  // reasons (no text / a time-label-only body). These are the numbers that confirm the a2801 fix on the
  // live page -- content-free: never a name, a number from a message, or any text.
  var b = o.bubbles;
  if (b) {
    diag.bubblesSeen = b.seen || 0;
    diag.bubblesText = b.text || 0;
    diag.bubblesWithId = b.withId || 0;
    diag.bubblesTimed = b.timed || 0;
    diag.bubblesSkippedNoText = b.skippedNoText || 0;
    diag.bubblesSkippedTimeOnly = b.skippedTimeOnly || 0;
  }
  // Why the open conversation was not read this time, as a key: an unproven pane harvests nothing.
  if (o.unproven) Object.assign(diag, o.seen);
  if (o.unproven) diag["openSkip" + o.unproven.split("-").map(function (w) { return w.charAt(0).toUpperCase() + w.slice(1); }).join("")] = true;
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
// Marks the id of a picture message nobody has downloaded yet. Google Messages may give the real one another id, so
// this one is only a stand-in: Bento takes it out once the page no longer draws it as waiting (a2819).
var BENTO_MSG_UNDOWNLOADED = "~get_";

function bentoMsgRow(f, nowDate) {
  var cid = f.cid || "";
  if (!cid) return null;
  var row = {
    source: "messages",
    source_message_id: f.prefix + cid + "_" + (f.undownloaded ? BENTO_MSG_UNDOWNLOADED : f.weakId ? "~" : "") + bentoMsgHash(f.idSeed),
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
  var ts = bentoMsgTs(f.whenText || "", nowDate); // the exact absolute time, else the relative label
  if (ts !== null) row.ts = ts;
  return row;
}

// A conversation's LIST row -- its latest rendered state, ONE row per conversation. The id is keyed on
// the conversation id ALONE (the <id> from its /web/conversations/<id> link), so each new scrape upserts
// the same row in place: a changed snippet or time updates it, it never mints a second row. The time
// lives only in ts_utc (from the parsed absolute instant), never in the id, so "2 min" -> "3 min" is a
// no-op for identity -- it was that time-in-the-id that spawned the duplicate list rows (a2801).
function bentoMsgListRow(f, nowDate) {
  var name = f.name || "";
  var snippet = bentoMsgToSnippet(f.snippet || "");
  // A "You: …" preview is a line Scott sent: mark it his own (self), like an outgoing bubble, and
  // strip the prefix from the stored text. The id is the conversation id, so the row upserts in place
  // whatever the preview now reads.
  var own = bentoMsgIsOwnPreview(snippet);
  var selfConv = bentoMsgIsSelfConversation(name);
  var idSeed = f.cid || "";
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
    // sent TO "me". The web list derives the contact from either the sender or this to_line. EXCEPT a
    // note-to-self thread (the conversation named "You"): Scott's own line there is addressed to himself,
    // so the recipient is "me" -- the signal the server reads to keep a self-thread in the inbox.
    to: own ? (selfConv ? "me" : name) : "me",
    subject: bentoMsgFirstLineOf(shown) || name,
    group: f.group,
    whenText: f.whenText,
    snippet: shown,
    body_text: shown,
    unread: !!f.unread
  }, nowDate);
}

// One message in the OPEN conversation. Null for an empty body (a non-text bubble -- image etc. -- is
// step 3) and null for a body that is only a time/date label. The id is the wrapper's stable msg-id
// (f.rawId); direction is the is-outgoing attribute the caller read. The sender is "self" for an outgoing
// bubble, else the aria-label's own sender name (the actual person in a group thread) or the conversation.
function bentoMsgMessageRow(f, nowDate) {
  var body = f.body || "";
  if (!body) return null;
  // A bubble whose whole body is a time/date label is NOT a message: it is a per-message timestamp the
  // open-thread read mistook for text, which minted a phantom row (whose body is just a date) each scrape
  // -- the a2801 phantom bubbles. Reject it so only real text ever becomes a row.
  if (bentoMsgIsTimeLabel(body, nowDate)) return null;
  return bentoMsgRow({
    cid: f.cid || "",
    prefix: "M",
    undownloaded: !!(f.undownloaded && f.rawId),
    // The wrapper's msg-id is a stable identity (Google Messages exposes it and it does not drift), so a
    // re-scrape updates the row in place. Fall back to index+body only for a bubble that somehow has none.
    // That fallback is not unique across conversations, so it is marked weak ("~"): the server's
    // one-bubble-one-conversation check must not read a shared "ok" as a misfiled message.
    idSeed: f.rawId ? f.rawId : (String(f.index || 0) + "\x1f" + body),
    weakId: !f.rawId,
    from_name: f.outgoing ? "me" : (f.sender || f.convName || ""),
    from_address: f.outgoing ? "self" : "",
    // An outgoing bubble is from "me", so the conversation name is the recipient; an incoming bubble is
    // from the contact (from_name above) and needs no to-line. Keeps the header naming the contact even
    // on a thread whose only stored rows are Scott's own sends (a2782). EXCEPT a note-to-self thread (the
    // conversation named "You"): an outgoing bubble there is addressed to Scott himself, so its recipient
    // is "me" -- the signal the server reads to keep a self-thread in the inbox and resurface it unread.
    to: f.outgoing ? (bentoMsgIsSelfConversation(f.convName) ? "me" : (f.convName || "")) : "",
    subject: bentoMsgFirstLineOf(body) || f.convName || bentoMsgToSnippet(body),
    group: f.group,
    whenText: f.whenText,
    snippet: bentoMsgToSnippet(body),
    body_text: body
  }, nowDate);
}

// What a bubble with no words holds, from the tags drawn inside it ("MWS-IMAGE-MESSAGE-PART" -> "Photo"), or
// "" when it holds no such part. A kind not seen before is named plainly rather than dropped. Pure.
function bentoMsgMediaLabel(tags) {
  var names = { IMAGE: "Photo", VIDEO: "Video", AUDIO: "Voice message", FILE: "File", LOCATION: "Location" };
  for (var i = 0; i < tags.length; i++) {
    // A picture message (MMS) nobody has downloaded yet: Google Messages itself only offers a Download button.
    if (String(tags[i]).toUpperCase() === "MWS-AWAITING-DOWNLOAD-PART") return "Picture message, not downloaded (open Google Messages to get it)";
    var kind = String(tags[i]).toUpperCase().match(/^MWS-(.+)-MESSAGE-PART$/);
    if (kind && kind[1] !== "TEXT") return names[kind[1]] || "Attachment (open Google Messages to see it)";
  }
  return "";
}

// How many bytes a size as the page writes it ("53 B", "1.2 KB") stands for, or 0 when it isn't one. Pure (a2982).
function bentoMsgFileBytes(words) {
  var said = String(words || "").trim().match(/^(\d+(?:[.,]\d+)?)\s*(B|KB|MB|GB)$/i);
  if (!said) return 0;
  return Math.round(parseFloat(said[1].replace(",", ".")) * Math.pow(1024, ["B", "KB", "MB", "GB"].indexOf(said[2].toUpperCase())));
}

// Google Messages gives its times to the minute, so texts of one minute need their order kept some other way: each
// gets its place in the minute, 1 for the first, which is added to its time as milliseconds (a2819). Called once per
// drawn bubble, in order, with its minute; returns the place, or 0 when it can't be known, because the minute is the
// first one drawn and may have begun above. ``whole``: nothing is above, so the first minute counts too. Pure.
function bentoMsgPlaces(whole) {
  var places = Object.create(null);
  var cut = whole ? "" : null;
  return function (minute) {
    if (!minute) return 0;
    if (cut === null) cut = minute;
    if (minute === cut) return 0;
    places[minute] = (places[minute] || 0) + 1;
    return Math.min(places[minute], 999);
  };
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
// Archive control; "read"/"unread" drive mark-as-(un)read; "unarchive" works the Archived box; a Bento "trash" ARCHIVES (Prime's
// decision -- a trash of a Messages conversation is never a delete in the web client). Anything else
// is not mirrored here. Pure, for node tests.
function bentoMsgActionKind(action) {
  if (action === "archive") return "archive";
  if (action === "trash") return "archive";
  if (action === "read" || action === "unread") return "read";
  if (action === "unarchive") return "unarchive";
  return "";
}

// The pure safety decision for a located control, carrying the ALLOW-LIST. Returns {allowed, verb, role,
// click}. ``verb`` is matched against the WHOLE normalised label (anchored ^...$), NOT a substring, so a
// combined/destructive control ("Mark as read and delete", "Delete and archive") yields "" and is refused,
// and "unarchive" never matches archive. ``click`` is true ONLY when the label is exactly the ``expected``
// verb AND it is not a ``dryRun`` -- a refused control, a mismatched verb, or a dry-run probe is never
// clicked. resolveDrive does the DOM; this is the clickable-or-not decision, pulled out to unit-test
// without a browser. Pure (DOM-free), for node tests.
function bentoMsgDriveDecision(label, role, expected, dryRun) {
  var s = String(label || "").trim().replace(/\s+/g, " ").toLowerCase();
  var verb = /^mark (as )?unread$/.test(s)
    ? "unread"
    : /^mark (as )?read$/.test(s)
      ? "read"
      : /^archive( conversation| chat)?$/.test(s)
        ? "archive"
        : "";
  var allowed = verb === expected;
  return { allowed: allowed, verb: verb, role: role, click: allowed && !dryRun };
}

// Build the CONTENT-FREE "messages-mirror-probe" diag for a dry-run. The server's /api/diag logger logs
// scalars and KEY NAMES verbatim but reduces any string VALUE to its length, so all signal lives in keys
// and scalars -- never a string value. found/allowed are 0/1. A single verb key marks the verb when
// present (probeArchive/probeRead/probeUnread); a control found with an off-allow-list label (allowed
// false, verb "") sets probeRefused instead. A single role key (roleButton/roleMenuitem/roleLink/
// roleOther) marks the control's ARIA role. NEVER carries a name, number, message text or raw label. Pure.
function bentoMsgProbeDiag(d) {
  var o = d || {};
  var diag = {
    type: "messages-mirror-probe",
    found: o.found ? 1 : 0,
    allowed: o.allowed ? 1 : 0,
    host: o.host
  };
  if (o.verb === "archive") diag.probeArchive = true;
  else if (o.verb === "read") diag.probeRead = true;
  else if (o.verb === "unread") diag.probeUnread = true;
  else if (o.absent) diag.probeAbsent = true;
  else if (o.found && !o.allowed) diag.probeRefused = true;
  var r = String(o.role || "").toLowerCase();
  if (r) {
    diag[r === "button" ? "roleButton" : r === "menuitem" ? "roleMenuitem" : r === "link" || r === "a" ? "roleLink" : "roleOther"] = true;
  }
  return diag;
}

// How a read mark is settled on a conversation that is out of the list: nothing was pressed, and it says so (a2916).
var BENTO_MSG_NO_READ_MARK = "not applied at source: the chat is archived or gone there, with no read mark to clear";
var BENTO_MSG_UNLISTED = "Google Messages no longer lists that conversation";

// Map a per-action outcome from the drive reason. Pure (DOM-free), for node tests.
// "absent": searched to the list's end without it, so an archive is done: a no-op ({ok:true}) in both modes.
// "unlisted": the same for a mark-unread, which then changed nothing: a failure, never done (a2916).
// "unproven": the control was pressed and the list never showed the change: a failure too.
// "already": it is read or unread as asked, so there is nothing to press and no such control in its menu.
// "timeout": the per-action cap fired on a hung menu -- transient, so HELD (retry:true), never burned.
// "driver": the real result r -- dry-run returns a content-free probe that keeps the action queued; live, an
//   allowed click is ok and a refused/missing/failed control is a retryable miss the server rolls back.
function bentoMsgApplyResult(id, reason, r, dryRun) {
  if (reason === "absent" || reason === "already") return { id: id, ok: true, noop: true, error: "" };
  if (reason === "timeout") return { id: id, ok: false, retry: true, error: "apply timed out" };
  if (reason === "unproven") return { id: id, ok: false, error: "Google Messages didn't make the change" };
  if (reason === "unlisted" && !dryRun) return { id: id, ok: false, error: BENTO_MSG_UNLISTED };
  var d = r || {};
  if (dryRun) {
    return { id: id, ok: false, dry_run: true, probe: { found: !!d.found, allowed: !!d.allowed, verb: d.verb || "", role: d.role || "", label_hash: bentoMsgHash(d.label || "") } };
  }
  if (d.clicked === "clicked") return { id: id, ok: true, error: "" };
  if (d.found && !d.allowed) return { id: id, ok: false, error: "Messages control not on allow-list" };
  if (d.clicked === "click-failed") return { id: id, ok: false, error: "Messages control click failed" };
  return { id: id, ok: false, error: "Messages control not found" };
}

// Whether one of HIS texts is drawn under the page's own placeholder: a just-sent text comes first under a random
// UUID, then again under its real id about half a second later, and the first stays on screen until the page is
// reloaded. Only for a text he sent: every RCS text he receives has a UUID for its real id, and keeps it.
function bentoMsgIsPlaceholderId(id) {
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id || "");
}

// How long the open pane must sit unchanged before it is believed. A switch redraws in about 0.2s.
var MESSAGES_SETTLE_MS = 500;

// Remember what the open pane showed, as {cid, ids, stale, since}. ``cid`` is the address's conversation and
// ``ids`` the drawn msg-ids. When the address moves on, the ids still drawn belong to the PREVIOUS
// conversation and become ``stale``. ``since`` is when either last changed. Pure.
function bentoMsgPaneNote(pane, cid, ids, nowMs) {
  var p = pane || { cid: "", ids: [], stale: [], since: nowMs };
  var moved = p.cid !== cid;
  if (!moved && p.ids.join() === ids.join()) return p;
  return { cid: cid, ids: ids, stale: moved ? p.ids : p.stale, since: nowMs };
}

// "Type an RCS message to <name>" on the compose box; while quoting, ". This is a reply to ..." follows the name.
var BENTO_MSG_COMPOSER_RE = /\bmessage to (.+)$/i;
/**
 * Which conversation the open pane REALLY shows, or why that can't be proven (a2819). The address and the
 * pane don't change together, so filing by address alone can put one person's texts in another's thread
 * (Messenger misfiled ~450 rows that way).
 *
 * Always required: the address names a listed conversation; the pane has sat still for MESSAGES_SETTLE_MS;
 * none of its bubbles were on screen under the previous conversation, unless this one was already proven to
 * own them (a quick there-and-back); and in a one-to-one chat the compose box names nobody else. Then one
 * positive proof: this conversation is the one selected in the list, or the pane's own compose box names it
 * and no other listed conversation shares that name. (A background tab can leave the old row selected.)
 *
 * @param {Object} f  {row: {cid, name, group, shared}|null, selected: [cid], pane, proven, composer, now};
 *   ``shared`` is true when another listed conversation has the same name
 * @returns {{cid: string, name: string, group: boolean, reason: string}} cid is "" whenever reason is set
 */
function bentoMsgProvenConv(f) {
  function no(reason) { return { cid: "", name: "", group: false, reason: reason }; }
  // Names carry invisible direction marks around phone numbers; compare what a reader sees.
  function norm(s) { return String(s || "").replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/\s+/g, " ").trim(); }
  function overlaps(a, b) { var known = new Set(b); return a.some(function (id) { return known.has(id); }); }
  if (!f.pane || !f.pane.cid) return no("nothing-open");
  var row = f.row;
  if (!row) return no("not-listed");
  if (f.now - f.pane.since < MESSAGES_SETTLE_MS) return no("settling");
  var owned = f.proven && f.proven.cid === row.cid && overlaps(f.pane.ids, f.proven.ids);
  if (!owned && overlaps(f.pane.ids, f.pane.stale)) return no("previous-bubbles");
  var to = norm(f.composer).match(BENTO_MSG_COMPOSER_RE);
  var name = norm(row.name);
  var named = !!to && !!name && (to[1] === name || to[1].indexOf(name + ". This is a reply to ") === 0);
  if (to && !row.group && !named) return no("composer-mismatch");
  var selected = f.selected.length === 1 && f.selected[0] === row.cid;
  if (!owned && !selected && !(named && !row.shared)) return no("unconfirmed");
  return { cid: row.cid, name: row.name, group: !!row.group, reason: "" };
}

// A phone number in E.164 form ("+13305550123"), or "" when ``typed`` isn't a whole one. web/static/app.js has the
// same function for what Scott types; tests/js/phone-numbers.json holds both to the same answers (a2911).
function bentoMsgPhoneE164(typed) {
  var shown = String(typed || "").replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .replace(/[\u2010-\u2015\u2212]/g, "-").trim();
  if (!/^\+?[\d\s().-]+$/.test(shown)) return "";
  var digits = shown.replace(/\D/g, "");
  if (shown[0] !== "+") {
    if (digits.length === 10) digits = "1" + digits;
    if (digits[0] !== "1") return "";
  }
  return /^(1[2-9]\d{2}[2-9]\d{6}|[2-9]\d{7,14})$/.test(digits) ? "+" + digits : "";
}

/**
 * Why the open pane can't be proven to be the one-to-one conversation with ``number``, or "" when it is (a2911).
 * Google shows a number only where it has no name for it, so a conversation under a contact's name never passes HERE:
 * the number behind a name can't be read back, and this is the speculative check, run on whatever pane happens to be
 * open, where a name is no evidence of the number. A chat Bento itself opened through Google's own "Send to <number>"
 * is trusted separately, by its caller (a2990). A new conversation may not be in the list yet; one that isn't there and
 * has texts in it is an older one the list hasn't drawn ("not-listed").
 *
 * ``trusted`` is set only by openNumber, which reached this pane by clicking Google's own "Send to <number>" choice
 * for this exact number: the chat IS then that number's, so Google showing it under a contact's NAME -- the owner's own
 * number, or any saved number -- is accepted and the recipient is verified by that name; only a DIFFERENT bare number
 * still fails (a2990). Untrusted (the speculative check on an arbitrary open pane), a name is no evidence and the number
 * must read back exactly.
 *
 * @param {Object} f  {number, pane, row: {name, group}|null, composer, now}, as for bentoMsgProvenConv
 * @param {boolean} [trusted]  the chat was opened through Google's "Send to <number>", so a contact name is accepted
 */
function bentoMsgNumberDoubt(f, trusted) {
  if (!f.number || !f.pane || !f.pane.cid) return "nothing-open";
  if (f.now - f.pane.since < MESSAGES_SETTLE_MS) return "settling";
  if (f.pane.ids.some(function (id) { return f.pane.stale.indexOf(id) >= 0; })) return "previous-bubbles";
  if (f.row && f.row.group) return "group";
  function badName(shown) {
    // Untrusted: the number must read back exactly. Trusted (a chat openNumber opened through Google's own "Send to
    // <number>"): a contact's NAME, with a letter in it, is accepted -- Google shows it in place of the number, which
    // can't be read back -- and only a DIFFERENT bare number, shown where Google has no contact, still fails.
    if (!trusted) return bentoMsgPhoneE164(shown) !== f.number;
    var s = String(shown || "");
    return !s || /[a-z]/i.test(s) ? false : bentoMsgPhoneE164(s) !== f.number;
  }
  if (f.row && badName(f.row.name)) return "other-name";
  var to = String(f.composer || "").match(BENTO_MSG_COMPOSER_RE);
  if (!to) return "no-composer-name";
  if (badName(to[1])) return "other-name";
  return f.row || !f.pane.ids.length ? "" : "not-listed";
}

/**
 * The history walk (a2819). Scott's call: always collect history, opening conversations one at a time and
 * returning to where he was. An UNREAD conversation is never opened, not even to return to it: that would
 * mark a text read on his phone that he hasn't seen. A later pass collects it once he has read it, so unread
 * is checked again right before every open. Harvests only what the page PROVES is the conversation it asked
 * for. Stops when he uses the tab, and at the first conversation it can't prove or Bento doesn't store.
 *
 * It ends with no conversation open when it began that way, or when the one he was in has an unread text by then:
 * one left open would mark the next text in it read before he has seen it.
 *
 * Two jobs, marked apart. A conversation's NEWEST page is collected whether or not the window is showing, and those
 * come first. Its OLDER pages load only while Chrome draws the window, which it stops doing when another window
 * covers it: until then a conversation with only older pages left is not opened at all.
 *
 * One of Bento's own actions waiting for the tab ends the pass early, but the walk still goes back first.
 *
 * @param {Object} env  the page, all DOM and timing: busy() (Scott has the tab), wanted() (an action of Bento's waits for
 *   it) and isUnread(cid) return booleans; provenCid()
 *   the proven open conversation or ""; noneOpen() whether none is open and leave() can bring that back; drawing() resolves whether the window is being drawn; open(cid, ours), with ours true for one Scott didn't have open, harvest(cid)
 *   (resolves whether Bento stored it all), older(cid) (loads one more page above, resolves "page", "end" when there is
 *   none, "covered" when the window stopped being drawn, or "" when it can't tell), settle() and
 *   saveMarks(marks, finished) return promises
 * @param {Array<{cid: string, latest: string, unread: boolean}>} convs  the listed conversations, in order
 * @param {Object<string, string>} marks  the ``latest`` whose newest page was collected, per conversation; updated in place
 * @param {Object<string, string>} finished  the same for the ones with every older page collected too
 * @returns {Promise<{opened: number, olderPages: number, leftUnread: number, unproven: number, unsaved: number,
 *   waiting: number}>} counts only (``waiting``: left for when the window is drawn); rejects with the first error from
 *   open, harvest or saveMarks, after going back
 */
var MESSAGES_WALK_MAX = 5;
var MESSAGES_WALK_PAGES = 10; // pages of older history per conversation, up to 50 bubbles each
function bentoMsgWalkHistory(env, convs, marks, finished) {
  var out = { opened: 0, olderPages: 0, leftUnread: 0, unproven: 0, unsaved: 0, waiting: 0 };
  if (env.busy()) return Promise.resolve(out);
  var start = env.provenCid();
  if (!start && !env.noneOpen()) return Promise.resolve(out); // can't prove where he is -> couldn't put him back
  var drawn = false;
  var moved = false; // whether the page was asked to leave where he was, even if it hasn't yet
  function isNew(c) { return marks[c.cid] !== c.latest; }
  function goBack() {
    if (!moved || env.busy()) return Promise.resolve();
    return start && !env.isUnread(start) ? env.open(start) : env.leave();
  }
  function harvest(c) {
    return env.harvest(c.cid).then(function (stored) {
      if (!stored) out.unsaved++;
      return stored;
    });
  }
  // Page after page above what is drawn, until there is no more, the limit, or something stops it.
  function older(c, pages) {
    if (!pages) return finish(c);
    if (env.busy() || env.wanted()) return undefined;
    return env.older(c.cid).then(function (found) {
      if (found === "end") return finish(c);
      if (found === "covered") { drawn = false; out.waiting++; }
      if (found !== "page") return undefined;
      if (env.provenCid() !== c.cid) { out.unproven++; return undefined; }
      out.olderPages++;
      return harvest(c).then(function (stored) { return stored ? older(c, pages - 1) : undefined; });
    });
  }
  function finish(c) {
    finished[c.cid] = c.latest;
    return env.saveMarks(marks, finished);
  }
  function visit(c) {
    if (env.busy() || env.wanted() || out.unproven || out.unsaved) return undefined;
    if (!isNew(c) && !drawn) { out.waiting++; return undefined; } // covered part-way through this pass
    if (env.isUnread(c.cid)) { out.leftUnread++; return undefined; }
    var stay = !moved && c.cid === start; // where he already is needs no opening
    moved = !stay;
    return (stay ? Promise.resolve() : env.open(c.cid, c.cid !== start)).then(function () {
      // Go no further: another click now could land while this conversation is still on its way in.
      if (env.provenCid() !== c.cid) { out.unproven++; return undefined; }
      return harvest(c).then(function (stored) {
        out.opened++;
        if (!stored) return undefined;
        marks[c.cid] = c.latest;
        return env.saveMarks(marks, finished).then(function () {
          if (drawn) return older(c, MESSAGES_WALK_PAGES);
          out.waiting++;
          return undefined;
        });
      }).then(env.settle);
    });
  }
  return env.drawing().then(function (drawing) {
    drawn = drawing;
    var left = convs.filter(function (c) {
      if (!c || !c.cid || (!isNew(c) && finished[c.cid] === c.latest)) return false;
      if (c.unread) out.leftUnread++;
      return !c.unread;
    });
    var fresh = left.filter(isNew);
    var unfinished = left.filter(function (c) { return !isNew(c); });
    if (!drawn) out.waiting += unfinished.length;
    return fresh.concat(drawn ? unfinished : []).slice(0, MESSAGES_WALK_MAX).reduce(function (chain, c) {
      return chain.then(function () { return visit(c); });
    }, Promise.resolve());
  }).then(
    function () { return goBack().then(function () { return out; }); },
    function (err) {
      function rethrow() { throw err; } // the walk's own error, even when going back fails too
      return goBack().then(rethrow, rethrow);
    }
  );
}

(function () {
  "use strict";

  // Pure-helper require under node (tests) skips all browser wiring.
  if (typeof window === "undefined") return;
  // Needs common.js. The flag names the Bento copy this script started under: a second injection into a
  // live page does nothing, and one after an extension reload (a new Bento) starts fresh.
  if (!window.Bento || window.__bentoMessagesStarted === window.Bento) return;
  window.__bentoMessagesStarted = window.Bento;

  var Bento = window.Bento;
  var q = Bento.q;
  var attr = Bento.attr;
  var text = Bento.text;

  // Image elements found in the open conversation, keyed by the row's source_message_id, filled by
  // scrapeOpen and read by enrichPhotos. Reset at the start of each scrape so it only ever holds the
  // current render's elements (a blob: URL is invalid once the app rerenders). Never logged.
  var photoRefs = Object.create(null);
  // Images drawn in a message that aren't its photos (a contact's face, an emoji, a link preview): they load
  // from the web, not from the page's own decrypted data, so they are counted and never attempted.
  var photosSkipped = 0;
  var readingOlder = false; // the walk is loading a conversation's older history
  var topOf = Object.create(null); // conversation -> the id of its very first bubble, once the walk has reached it

  var WAIT_STEP_MS = 5 * 1000; // the longest single delay asked of the worker

  // A delay timed by the worker: once a tab has been hidden five minutes, Chrome wakes its own chained timers
  // only once a minute. Without the worker it falls back to the page's timer: slower, never stuck.
  function wait(ms) {
    if (ms > WAIT_STEP_MS) return wait(WAIT_STEP_MS).then(function () { return wait(ms - WAIT_STEP_MS); });
    return new Promise(function (resolve) {
      if (!Bento.alive()) { setTimeout(resolve, ms); return; }
      chrome.runtime.sendMessage({ type: "BENTO_BG_TICK", ms: ms }, function () {
        if (chrome.runtime.lastError) setTimeout(resolve, ms);
        else resolve();
      });
    });
  }

  function openConvId() {
    return bentoMsgConvIdFromHref(location.pathname || "");
  }

  // The LONG time form read from its OWN span. A timestamp element stacks a long (screen-reader) span and
  // a short (visible) span with NO separator, so its combined text glues them -- "MondayMon", "2:34 PM2:34
  // PM", "Dec 20Dec 20" -- which no parser can read. Never parse the element's text. Take the screen-reader
  // (cdk-visually-hidden) span, else the LONGEST leaf span (the long form; a wrapper holding both is not a
  // leaf and its glued text is skipped), else the element's own text. labelLine trims each candidate.
  function elementTimeText(el) {
    if (!el) return "";
    // The long form is its own span: the relative timestamp stacks span.weekday-aria-label ("Thursday")
    // + span.weekday-label ("Thu") with no separator (a cdk-visually-hidden span is the same idea on other
    // builds). Read the long span; else the longest leaf span; else the element's text (a bare relative age
    // like "41 min" is a plain div with no inner span and passes straight through).
    var longSpan = q(el, ".weekday-aria-label") || q(el, ".cdk-visually-hidden,[class*='visually-hidden']");
    if (longSpan) {
      var s = bentoMsgLabelLine(text(longSpan));
      if (s) return s;
    }
    var spans = el.querySelectorAll ? el.querySelectorAll("span") : [];
    var best = "";
    for (var i = 0; i < spans.length; i++) {
      if (spans[i].children && spans[i].children.length) continue; // a wrapper, not a leaf -> skip its glued text
      var t = bentoMsgLabelLine(text(spans[i]));
      if (t.length > best.length) best = t; // the long form is the longer of the two leaf spans
    }
    return best || bentoMsgLabelLine(text(el));
  }

  // The rendered time nearest a scope (absolute preferred -- the more precise form), read long-form-first.
  function whenText(scope) {
    return elementTimeText(q(scope, "mws-absolute-timestamp")) || elementTimeText(q(scope, "mws-relative-timestamp"));
  }

  // What the open pane has shown, and the last conversation it was proven to be (see bentoMsgProvenConv).
  var pane = null;
  var proven = null;
  var looks = { pane: null, left: 0 }; // how many more times an unproven pane is looked at again

  // Runs on every page change, so it stays cheap: a live collection the browser keeps up to date, and the
  // ids re-read only when the address or the pane's ends moved.
  var wraps = document.getElementsByTagName("mws-message-wrapper");
  var paneKey = "";
  function notePane() {
    var last = wraps.length - 1;
    var key = [openConvId(), last, attr(wraps[0], "msg-id"), attr(wraps[last], "msg-id")].join(" ");
    if (pane && key === paneKey) return;
    paneKey = key;
    var ids = Array.prototype.map.call(wraps, function (w) { return attr(w, "msg-id"); });
    pane = bentoMsgPaneNote(pane, openConvId(), ids, Date.now());
  }

  function composerEl() {
    return q(document, "[data-e2e-message-input-box]");
  }

  // The conversation the page proves is open right now, or the reason it can't.
  function proveOpen() {
    notePane();
    var link = rowFor(pane.cid);
    var item = link && (link.closest("mws-conversation-list-item") || link);
    var name = itemName(item);
    var sameName = Array.prototype.filter.call(document.querySelectorAll("mws-conversation-list-item"), function (other) {
      return itemName(other) === name;
    });
    var proof = bentoMsgProvenConv({
      row: link && { cid: pane.cid, name: name, group: !!q(item, "mws-group-avatar"), shared: sameName.length > 1 },
      selected: Array.prototype.map.call(
        document.querySelectorAll("a[data-e2e-conversation].selected, a[data-e2e-conversation][aria-selected='true']"),
        rowId
      ),
      pane: pane, proven: proven, composer: attr(composerEl(), "aria-label"), now: Date.now()
    });
    if (proof.cid) proven = { cid: proof.cid, ids: pane.ids };
    return proof;
  }

  function itemName(item) {
    return text(q(item, "[data-e2e-conversation-name]"));
  }

  // Whether a conversation list item is PINNED. Pins sit at the top of the list out of time order, so
  // they never set the removal floor. The row's own data flag decides (captured live); a build without it
  // falls back to Material's "keep" pin icon or a label naming a pin.
  function itemPinned(item) {
    if (!item || !item.querySelectorAll) return false;
    var flagged = q(item, "[data-e2e-is-pinned]");
    if (flagged) return attr(flagged, "data-e2e-is-pinned") === "true";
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

  // The conversation list's scrollable ancestor (the element that actually scrolls the virtualised rows),
  // or null when the list fits without scrolling. Walks up from the first drawn row to the nearest element
  // whose content overflows and that scrolls: one that merely lets its content spill out never moves. Used to read
  // the scroll position (listTopDrawn) and to drive it when hunting a conversation (huntRow).
  function listScrollEl() {
    var first = document.querySelector("mws-conversation-list-item");
    var el = first && first.parentElement;
    while (el && el !== document.body) {
      var spills = typeof getComputedStyle === "function" && /^(visible|clip)$/.test(getComputedStyle(el).overflowY);
      if ((el.scrollHeight || 0) - (el.clientHeight || 0) > LIST_SCROLL_TOP_SLOP && !spills) return el;
      el = el.parentElement;
    }
    return null;
  }

  function listTopDrawn() {
    if (!document.querySelector("mws-conversation-list-item")) return false;
    var el = listScrollEl();
    // No scrollable ancestor means the whole list fits undrawn-off, which is itself safe (all drawn).
    return !el || (el.scrollTop || 0) <= LIST_SCROLL_TOP_SLOP;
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

  // The open conversation's messages, enriching the one conversation Scott has open with full text. Each
  // bubble's identity, direction, sender and EXACT time are read from the page, not guessed: the wrapper's
  // stable msg-id attribute is the id, its is-outgoing attribute the direction, and its text part's
  // aria-label ("<Name> said: … Received on Mon D, YYYY at H:MM AM/PM. …") the sender and the exact
  // instant. A wrapper with no mws-text-message-part is a non-text message (image etc.): no body is read
  // and none is invented. Fills ``counts`` (content-free) for the coarse diag. Returns the throw count.
  function tagsIn(el) {
    return Array.prototype.map.call(el.querySelectorAll("*"), function (child) { return child.tagName; });
  }

  // The reactions drawn on a bubble: [{emoji, count}], [] when none. The heart loses its variation selector, so
  // it is the same emoji Bento's own picker sends. One Google Messages has marked as leaving was taken back: it only
  // waits for its fade, which Chrome doesn't run while the window is covered.
  function scrapeReactions(wrap) {
    return Array.prototype.filter.call(wrap.querySelectorAll("[data-e2e-reaction]"), function (badge) {
      return !badge.closest(".leaving");
    }).map(function (badge) {
      var emoji = text(q(badge, "[data-e2e-reaction-emoji]"));
      var reaction = { emoji: emoji.replace(/\ufe0f/g, ""), count: parseInt(text(badge).replace(emoji, ""), 10) || 1 };
      // reactors (a2878): names out of the badge's own accessible label, WHERE the client exposes them.
      // Read-only -- never opens the picker or the reactors sheet; omitted when no names are drawn.
      var who = bentoMsgReactors(attr(badge, "aria-label") || attr(badge, "title") || "", emoji);
      if (who.length) reaction.reactors = who;
      return reaction;
    }).filter(function (reaction) { return reaction.emoji; });
  }

  // The first line of the text a sent reply answers, "" when the bubble isn't a reply. The page marks the quote inside
  // a sent reply the same as the one over the message box, so it is looked for in the bubble alone. It names who wrote
  // the text first ("You", then the text) with nothing in between, so the name is its first piece of text. A quote of
  // one piece is given as it is (a2945).
  function scrapeReplyTo(w) {
    var quote = q(w, "[data-e2e-reply-header]");
    if (!quote) return "";
    var words = bentoMsgWords(quote);
    var name = (function first(n) {
      if (n.nodeType === 3) return n.nodeValue.trim();
      return Array.prototype.reduce.call(n.childNodes || [], function (found, child) { return found || first(child); }, "");
    })(quote);
    return bentoMsgFirstLineOf(words.slice(name.length).trim() || words);
  }

  // A bubble's words. Emoji alone are drawn as an animation, with the words only in the bubble's label.
  function bubbleWords(w) {
    var part = q(w, "mws-text-message-part");
    if (!q(w, "[data-e2e-animated-emoji]")) return bentoMsgWords(q(w, ".text-msg-content") || part);
    var said = attr(part, "aria-label").match(BENTO_MSG_ARIA_WORDS_RE);
    return said ? said[1].trim() : "";
  }

  // The files a bubble names, as [{name, size}]. The worker takes their contents, by the url a row's file is given: the
  // message's own id and the file's place on it (a2993).
  function bubbleFiles(w) {
    return Array.prototype.map.call(w.querySelectorAll("mws-file-download[data-e2e-file]"), function (file) {
      return { name: text(q(file, ".filename")).replace(/\s+/g, " "), size: bentoMsgFileBytes(text(q(file, ".file-size"))) };
    }).filter(function (file) { return file.name; });
  }

  // What the last read of the open conversation found still waiting to be downloaded, and the time it speaks for.
  var undownloadedNow = null;

  function scrapeOpen(messages, counts, open) {
    var cid = open.cid;
    undownloadedNow = null;
    if (!cid) return 0;
    var convName = open.name;
    var group = open.group;
    var wraps = document.querySelectorAll("mws-message-wrapper");
    // More bubbles than one batch holds: the newest ones, or the oldest while older history is being loaded.
    var skip = readingOlder ? 0 : Math.max(0, wraps.length - (Bento.MAX_ROWS - messages.length));
    var lastWhen = ""; // the time of the bubble above, for one that shows none
    var whole = !skip && !!wraps.length && topOf[cid] === attr(wraps[0], "msg-id");
    var placeIn = bentoMsgPlaces(whole);
    var from = whole ? 0 : null; // the first moment this read covers in full; the minute it begins in may be cut off
    var waitingIds = []; // the bubbles that aren't a real text yet
    var fails = bentoMsgCollect(
      wraps.length - skip,
      function (n) {
        if (messages.length >= Bento.MAX_ROWS) return null;
        var i = skip + n;
        var w = wraps[i];
        if (counts) counts.seen++;
        if (w.closest && w.closest("mws-tombstone-message-wrapper")) { // system line
          if (counts) counts.skippedNoText++;
          return null;
        }
        // The stable per-message id: the wrapper's own msg-id attribute, with the descendant that
        // repeats it (div[data-e2e-message-id]) as the fallback -- both carry the SAME id (Prime's live
        // probe). Direction: the wrapper's is-outgoing when present, else the descendant marked outgoing
        // (div[data-e2e-message-outgoing]); the legacy .outgoing class is a last resort.
        var idEl = attr(w, "msg-id") ? w : q(w, "[data-e2e-message-id]") || q(w, "[msg-id]");
        var rawId = (idEl && (attr(idEl, "msg-id") || attr(idEl, "data-e2e-message-id"))) || "";
        var outAttr = (attr(w, "is-outgoing") || "").toLowerCase();
        var outDescEl = q(w, "[data-e2e-message-outgoing]");
        var outgoing;
        if (outAttr === "true" || outAttr === "false") {
          outgoing = outAttr === "true"; // the wrapper's own flag is authoritative when present
        } else if (outDescEl) {
          outgoing = (attr(outDescEl, "data-e2e-message-outgoing") || "").toLowerCase() !== "false"; // descendant flag
        } else {
          outgoing = (w.className || "").indexOf("outgoing") >= 0 || !!q(w, ".outgoing"); // legacy class, last resort
        }
        if (outgoing && bentoMsgIsPlaceholderId(rawId)) return null; // the same text comes again under its real id
        // The text part carries the body AND, in its aria-label, the sender and the EXACT time. No text
        // part -> a non-text (image) message: take no body and invent none (null below), and never read
        // a timestamp element's text as the time (that produced the no-ts_utc rows). Fall back to any
        // descendant aria-label shaped like a message label if the text part itself carries none.
        var part = q(w, "mws-text-message-part");
        var ariaLabel = (part && attr(part, "aria-label")) || "";
        if (!ariaLabel && w.querySelectorAll) {
          var labeled = w.querySelectorAll("[aria-label]");
          for (var li = 0; li < labeled.length; li++) {
            var al = attr(labeled[li], "aria-label") || "";
            if (/ said: | (?:received|sent) on /i.test(al)) { ariaLabel = al; break; }
          }
        }
        var ariaWhen = bentoMsgAriaWhen(ariaLabel); // "Mon D, YYYY at H:MM AM/PM" or ""
        if (ariaWhen) lastWhen = ariaWhen;
        if (from === null && lastWhen) from = bentoMsgParseAbsWhen(lastWhen) + 60;
        var undownloaded = !!q(w, "mws-awaiting-download-part");
        if (rawId && undownloaded) waitingIds.push(bentoMsgHash(rawId));
        var place = placeIn(lastWhen); // counted even if it is skipped below, or a photo drawing late would shift the rest
        var body = bubbleWords(w);
        // A file is named on a line of its own, as LinkedIn's is, which the reader shows as the file itself (a2982).
        var files = rawId ? bubbleFiles(w) : [];
        if (files.length) body = [body].concat(files.map(function (file) { return "[File: " + file.name + "]"; })).filter(Boolean).join("\n");
        // A photo, video or file with no words still belongs in the conversation, so it says what it is.
        if (!body && rawId) body = bentoMsgMediaLabel(tagsIn(w));
        if (!body) {
          if (counts) counts.skippedNoText++;
          if (rawId) waitingIds.push(bentoMsgHash(rawId)); // perhaps still being drawn: no sign that it was downloaded
          return null;
        }
        if (bentoMsgIsTimeLabel(body, new Date())) { // a timestamp mistaken for text -> a phantom; drop it
          if (counts) counts.skippedTimeOnly++;
          return null;
        }
        if (!part && !lastWhen) { // media with no time to place it by: a later look, with more above it
          if (counts) counts.skippedNoText++;
          return null;
        }
        if (!outgoing && bentoMsgAriaOutgoing(ariaLabel)) outgoing = true; // aria cross-check for direction
        var sender = outgoing ? "" : bentoMsgAriaSender(ariaLabel); // the real sender (names a group member)
        if (counts) {
          counts.text++;
          if (rawId) counts.withId++;
          if (bentoMsgParseAbsWhen(ariaWhen) !== null) counts.timed++;
        }
        var row = bentoMsgMessageRow({
          cid: cid,
          body: body,
          outgoing: outgoing,
          group: group,
          convName: convName,
          sender: sender,
          rawId: rawId,
          undownloaded: undownloaded,
          index: i,
          // the exact absolute time; "" when the label had none (never the scrape clock)
          whenText: ariaWhen || (part ? "" : lastWhen)
        });
        if (row) {
          if (row.ts && place) row.ts += place / 1000;
          row.reactions = scrapeReactions(w);
          var replyTo = scrapeReplyTo(w); // a2889: the quoted message this reply answers, "" when not a reply
          if (replyTo) row.reply_to = replyTo;
          row.sms = attr(q(w, "[data-e2e-message-rcs]"), "data-e2e-message-rcs") === "false"; // it can't be quoted
          if (files.length) row.files = files.map(function (file, n) { return Object.assign({ id: row.source_message_id + "_" + n, mime: "", url: rawId + "#" + n }, file); });
          row.reactions_read = true; // none drawn means none left, so Bento drops one that was taken back
        }
        // Stash the wrapper's rendered images (the app already decrypted and drew them) against this
        // row, for enrichPhotos to read the bytes from.
        if (row) {
          var imgs = w.querySelectorAll ? w.querySelectorAll("img") : [];
          var own = Array.prototype.filter.call(imgs, function (img) { return Bento.photoSrc(img); });
          photosSkipped += imgs.length - own.length;
          if (own.length) photoRefs[row.source_message_id] = own;
        }
        return row;
      },
      function (row) {
        messages.push(row);
      }
    );
    // Cut short by the batch's limit: it can't speak for the minute it stopped in, nor for anything later.
    var until = messages.length >= Bento.MAX_ROWS ? bentoMsgParseAbsWhen(lastWhen) : null;
    undownloadedNow = from === null || fails ? null : { conversation: cid, from: from, until: until, ids: waitingIds };
    return fails;
  }

  // enrich hook (the third arg to Bento.start): the shared, source-neutral capture (common.js) over this
  // pass's stashed open-conversation images, keyed by our media id into the shared media table (a2795).
  function enrichPhotos(rows) {
    return Bento.enrichPhotos(rows, {
      refs: photoRefs,
      mediaId: bentoMsgMediaId,
      maxPerMsg: MESSAGES_MAX_PHOTOS_PER_MSG,
      maxPerBatch: MESSAGES_MAX_PHOTOS_PER_BATCH,
      maxBytes: MESSAGES_MAX_PHOTO_BYTES,
      diagType: "messages-photos",
      skipped: photosSkipped
    });
  }

  // Counts-only diagnostic: never a name, a number, or any message text. ``failures`` surfaces rows
  // that threw during scraping, so a selector drift is observable without logging content. Best-effort,
  // like every chrome.runtime.sendMessage in common.js: the callback clears lastError, no re-wrap.
  function sendDiag(convCount, msgCount, unreadCount, failures, removal, bubbles, unproven) {
    var diag = bentoMsgScrapeDiag({
      conversations: convCount,
      rows: msgCount,
      unread: unreadCount,
      failures: failures,
      removal: removal,
      bubbles: bubbles,
      unproven: unproven,
      seen: {
        openInAttributes: document.querySelectorAll("a[data-e2e-conversation='" + openConvId().replace(/[^\w=%.-]/g, "") + "']").length,
        openInLinks: rowFor(openConvId()) ? 1 : 0,
        openIsNew: openConvId() === "new" ? 1 : 0,
        selectedRows: document.querySelectorAll("a[data-e2e-conversation].selected").length,
        composerNamesSomeone: BENTO_MSG_COMPOSER_RE.test(attr(composerEl(), "aria-label")) ? 1 : 0
      },
      open: openConvId() ? 1 : 0,
      host: location.host,
      now: new Date()
    });
    chrome.runtime.sendMessage(
      { type: "BENTO_DIAG", diag: diag },
      function () { void chrome.runtime.lastError; }
    );
  }

  function postInboxTruth(ids, complete, removals, floor, observedAt) {
    var payload = {
      type: "BENTO_INBOX_TRUTH",
      account: MESSAGES_ACCOUNT,
      source: "messages",
      ids: ids,
      complete: complete,
      removals: removals,
      // observed_at: when this list read STARTED (a2985); the worker forwards it and adds sent_at.
      observed_at: observedAt,
      // The Google Messages scrape only ever reads the one conversation list, which is the inbox -- there is
      // no archived/requests list view this script lands on -- so the read's view is always "inbox" (a2985).
      view: "inbox"
    };
    if (floor !== null && floor !== undefined) payload.floor = floor;
    chrome.runtime.sendMessage(payload, function () { void chrome.runtime.lastError; });
  }

  function scrapeMessages() {
    // A tab Google switched off draws the list as it was then, so a read of it now would pass for news (a2985).
    if (switchedOff()) return { account: MESSAGES_ACCOUNT, account_name: MESSAGES_ACCOUNT_NAME, messages: [] };
    // observed_at: this list read's start, before the first DOM query whose rows go in the posts (a2985).
    var observedAt = Bento.observedAt(Date.now());
    var messages = [];
    var inboxIds = [];
    var listMeta = [];
    photosSkipped = 0;
    photoRefs = Object.create(null); // only the current render's image elements are valid
    var fails = scrapeList(messages, inboxIds, listMeta);
    var listTruncated = messages.length >= Bento.MAX_ROWS; // list scraped first, so this is the list's own cap
    var bubbles = { seen: 0, text: 0, withId: 0, timed: 0, skippedNoText: 0, skippedTimeOnly: 0 };
    var open = proveOpen();
    clearLeftWords(open.cid);
    // Nothing may be added to the page once a switch settles (the selected row only changes class), so look
    // again shortly: a few times per pane, then leave it to the next change or poke.
    if (looks.pane !== pane) looks = { pane: pane, left: 5 };
    if (open.reason && open.reason !== "nothing-open" && looks.left-- > 0) wait(MESSAGES_SETTLE_MS).then(function () { Bento.syncNow(); });
    fails += scrapeOpen(messages, bubbles, open);
    var unread = 0;
    for (var i = 0; i < messages.length; i++) if (messages[i].unread) unread++;
    // Decide the removal pass BEFORE the diag so the diag can report its floor or the reason it skipped.
    // The two DOM gates (truncated, top-drawn) and the pure floor math all live in bentoMsgRemovalPass.
    var removal = bentoMsgRemovalPass(listMeta, listTruncated, listTopDrawn(), new Date());
    sendDiag(inboxIds.length, messages.length, unread, fails, removal, bubbles, open.reason);
    if (inboxIds.length) {
      // (1) Add-only membership, always: post the conversation ids seen so each appears in Bento's
      // inbox. This pass NEVER removes, so it can only surface conversations -- it is the sole way the
      // oldest drawn rows (which sit at or below the removal floor) ever enter the inbox.
      postInboxTruth(inboxIds, false, false, null, observedAt);
      // (2) Removal pass, only when the drawn list is a trustworthy recency-ordered, fully-drawn top:
      // sweep out conversations NEWER than the floor that are gone from the list (deleted or archived in
      // Messages). The floor is the oldest UNPINNED drawn row rounded up; a null floor means the list
      // could not be trusted (reason in the diag: truncated, top-not-drawn, all-pinned, empty, or no
      // parseable time) -- skip removal so a virtualised or partly drawn list never archives a
      // conversation that is still there. A pinned conversation is always drawn, so always in inboxIds,
      // so the server never removes it even when the pass fires.
      if (removal.floor !== null) postInboxTruth(inboxIds, true, true, removal.floor, observedAt);
    }
    return {
      account: MESSAGES_ACCOUNT,
      account_name: MESSAGES_ACCOUNT_NAME,
      messages: messages,
      undownloaded: undownloadedNow
    };
  }

  // Archive/read mirror back into the web client (behind the server's capability flag). The worker
  // hands this tab a batch of queued Messages actions (archive / read / unread) via BENTO_APPLY_ACTIONS;
  // we drive the web client's OWN controls for the conversation, in this already-open tab -- never a new
  // tab, never a reload (#46). Not ready (no conversation list) -> every action retry:true, the server
  // HOLDS it. Ready but no usable control -> a real failure the server retries then rolls back (Bento's
  // own archive already applied, so the worst case is a re-surfaced conversation). NOTHING sends a text.

  // The conversation a list item shows right now. The list reuses its rows, so the same element can show another one
  // a moment later.
  function convOf(item) {
    return bentoMsgConvIdFromHref(attr(q(item, "a[href]"), "href"));
  }

  // The conversation's list item for a conversation id, or null. Reuses the list DOM map.
  function itemForConv(convId) {
    var items = document.querySelectorAll("mws-conversation-list-item");
    for (var i = 0; i < items.length; i++) if (convOf(items[i]) === convId) return items[i];
    return null;
  }

  // The Archive control's label, matched as a WHOLE word and never "Unarchive" -- otherwise an archive
  // action could click the web client's Unarchive control and reverse the conversation while reporting
  // success. ``\barchive\b`` already excludes "unarchive" (no word boundary before its 'a'); the
  // explicit exclude is a belt-and-braces guard for a stray label like "Archive / Unarchive".
  var MESSAGES_ARCHIVE_RE = /\barchive\b/i;
  var MESSAGES_UNARCHIVE_RE = /unarchive/i;

  // The web client's OWN data-e2e hooks for the row overflow menu and its items (stable identifiers it
  // ships for test automation, confirmed against the live client). We prefer these to a label regex because the
  // row menu button is labelled "Options for <name>" -- which no "more/menu" text match would catch -- and
  // a data hook does not drift with wording or locale. Each is still handed to resolveDrive, so the
  // allow-list guard re-validates the located control's accessible label before any click: an attribute
  // match narrows WHERE we look, never WHAT we are allowed to actuate.
  var MESSAGES_MENU_BTN_SEL = "button[data-e2e-conversation-list-item-menu]";
  var MESSAGES_MENU_ARCHIVE_SEL = "[data-e2e-conversation-menu-archive]";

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

  // An element's accessible label (aria-label, else title, else text) -- the same read controlMatching
  // uses. Fed to bentoMsgAllowedVerb and hashed for the probe; never logged raw.
  function controlLabel(el) {
    return attr(el, "aria-label") || attr(el, "title") || text(el) || "";
  }

  // Close an opened overflow menu WITHOUT actuating anything -- an Escape keydown, exactly how a user
  // dismisses it. Used after a dry-run locates the action control, so the probe never leaves a menu open
  // or clicks the control. Best-effort: any failure is swallowed. Sent to the body: an open menu listens there, and
  // an event sent to the document itself never passes through it.
  function pressEscape() {
    try {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
    } catch (e) { void e; }
  }

  // Turn a located candidate control into the STRUCTURED driver result, enforcing the allow-list and the
  // dry-run contract in ONE place for both drivers. ``el`` is the action control (null if none found),
  // ``menuOpened`` whether an overflow menu was opened to reveal it (closed here without actuating),
  // ``expected`` the verb this driver intends. No control -> found:false. A verb off the allow-list or
  // not the expected one -> found:true, allowed:false, NEVER clicked (the guard against a drifted selector
  // clicking Delete/Block/Spam). Dry-run -> allowed:true, clicked:null, PROBE only. Live -> click it.
  // ``stopped`` says why this row may not be pressed any more (see applyOne). It is asked in the same step as the
  // click, with no wait between, because the list can give the row to another conversation during any wait.
  function resolveDrive(el, menuOpened, expected, dryRun, stopped) {
    var why = stopped();
    var label = el ? controlLabel(el) : "";
    // Its explicit ARIA role, else its tag name: bentoMsgProbeDiag turns it into the probe's content-free role key.
    var role = el ? attr(el, "role") || (el.tagName ? el.tagName.toLowerCase() : "") : "";
    var d = el && !why ? bentoMsgDriveDecision(label, role, expected, dryRun) : { allowed: false, verb: "", click: false };
    var result = { stopped: why, found: !!el, allowed: d.allowed, verb: d.verb, role: role, label: label, clicked: null };
    // Not clickable (nothing found, off the allow-list, wrong verb, no longer this row's, or a dry-run probe): close
    // any opened menu and report WITHOUT clicking. Clickable (allow-listed, expected verb, live): click it.
    if (d.click) result.clicked = clickControl(el);
    else if (menuOpened) pressEscape();
    return result;
  }

  // Every item of an open menu, wherever the page puts it. Never a button in the list or the open conversation.
  var MESSAGES_MENU_ITEM_SEL = "[role='menuitem'],[role='menu'] button,.cdk-overlay-container button," + MESSAGES_MENU_ARCHIVE_SEL;

  // Press "Archive" (never "Unarchive") or "Mark as unread" for the conversation in this row, and resolve a STRUCTURED
  // result (see resolveDrive): the row's own hover control, else the item in its overflow ("Options for <name>") menu.
  // In dry-run the control is located but NEVER clicked; opening the menu only REVEALS controls, so it may even then.
  function driveRow(item, verb, dryRun, stopped) {
    var archive = verb === "archive";
    function menuItems() {
      return Array.prototype.filter.call(document.querySelectorAll(MESSAGES_MENU_ITEM_SEL), function (el) {
        var label = controlLabel(el);
        return archive ? MESSAGES_ARCHIVE_RE.test(label) && !MESSAGES_UNARCHIVE_RE.test(label) : /mark as unread|mark unread/i.test(label);
      });
    }
    // The page draws a row's own controls only under the pointer: a user-style hover inside the open tab.
    ["pointerenter", "mouseenter", "mouseover"].forEach(function (type) {
      try { item.dispatchEvent(new MouseEvent(type, { bubbles: true })); } catch (e) { void e; }
    });
    return wait(60).then(function () {
      var control = archive ? controlMatching(item, MESSAGES_ARCHIVE_RE, MESSAGES_UNARCHIVE_RE) : null;
      // The menu button by its data hook, else by a label that also covers a client that drops the hook.
      var button = !control && !stopped() && (q(item, MESSAGES_MENU_BTN_SEL) || controlMatching(item, /options for|more options|more|menu/i));
      var old = menuItems();
      if (!button || clickControl(button) !== "clicked") return resolveDrive(control, false, verb, dryRun, stopped);
      return wait(80).then(function () {
        // A menu closed earlier can still be on the page (while the window is covered Chrome runs no closing
        // animation), and it acts on the row that opened it. So an item counts only in the menu this button names as
        // its own, and one that was there before the press only when that name leaves no doubt.
        var menu = attr(button, "aria-controls").replace(/["\\]/g, "\\$&");
        var found = menuItems().filter(function (el) { return !menu || el.closest('[id="' + menu + '"]'); });
        var fresh = found.filter(function (el) { return old.indexOf(el) < 0; });
        return resolveDrive(fresh[0] || (menu && found.length === 1 ? found[0] : null), true, verb, dryRun, stopped);
      });
    });
  }

  // A hard cap on driving one row: opening the menu, then a probe or a click, must report within this, so a never-opening menu or a list that never
  // settles can never strand the action in 'sent' with no outcome. It starts once the row is found; the search has
  // its own (HUNT_MAX_MS), and the worker waits for both.
  var APPLY_ONE_TIMEOUT_MS = 6 * 1000;
  // A row that shows another conversation by the time it would be pressed is never pressed: the conversation is looked
  // up again, this many times in all, then held.
  var MESSAGES_ROW_TRIES = 3;
  // The driver result for a conversation with no control to drive (absent, or the per-action timeout fired).
  var MESSAGES_NO_CONTROL = { found: false, allowed: false, verb: "", role: "", label: "", clicked: null };

  // Apply one action, resolving a privacy-safe result (never message content or a number). In DRY-RUN a
  // located, drivable conversation yields a probe: we send ONE content-free diag and reply {id, ok:false,
  // dry_run:true, probe} -- a probe is not an outcome, so the server keeps the action queued. The whole list is
  // searched for the conversation (huntRow). Only a search that reached its end says it isn't there: for an archive
  // that is done already, for a mark-unread it is a failure, and a search that couldn't finish is HELD. Live: a
  // refused/missing/failed control is a miss the server retries then rolls back, and a press counts only once the list
  // shows what it did (a2916). A timeout backs the DOM path and is HELD (retry), so a hung menu never strands or
  // burns the action. ALWAYS resolves, so the batch never hangs.
  function applyOne(a) {
    var convId = a.messages_thread_id || "";
    var kind = bentoMsgActionKind(a.action);
    var dryRun = a.messages_mirror_dry_run === true;
    if (!convId || !kind) return Promise.resolve({ id: a.id, ok: false, error: "unsupported messages action" });
    if (kind === "unarchive" || a.action === "read") {
      if (dryRun) return Promise.resolve(bentoMsgApplyResult(a.id, "driver", MESSAGES_NO_CONTROL, true));
      return (a.action === "read" ? readByOpening(convId) : unarchive(convId, a.conversation_name, a.conversation_snippet, false))
        .then(function (r) { r.id = a.id; return r; });
    }
    var verb = kind === "archive" ? "archive" : "unread";
    // bentoMsgApplyResult is the pure mapper; this adds only the dry run's content-free diag.
    function finish(reason, r) {
      if (dryRun && reason !== "timeout" && reason !== "already") {
        chrome.runtime.sendMessage(
          { type: "BENTO_DIAG", diag: reason === "driver"
            ? bentoMsgProbeDiag({ found: r.found, allowed: r.allowed, verb: r.verb, role: r.role, host: location.host })
            : bentoMsgProbeDiag({ absent: true, host: location.host }) },
          function () { void chrome.runtime.lastError; }
        );
      }
      return bentoMsgApplyResult(a.id, reason, r, dryRun);
    }
    function hold(result) {
      result.id = a.id;
      return result;
    }
    // His own touch, or words he left in the very conversation this would take away.
    function inUseOrDrafted() {
      return Date.now() - lastTouch < IDLE_MS || (openConvId() === convId && !!inHisHands(0));
    }
    function press(item) {
      var over = false; // the cap fired: nothing may be pressed any more
      return Promise.race([
        driveRow(item, verb, dryRun, function () {
          return over ? "over" : convOf(item) !== convId ? "moved" : inUseOrDrafted() ? "his" : "";
        }),
        wait(APPLY_ONE_TIMEOUT_MS).then(function () { over = true; return null; })
      ]);
    }
    function attempt(left) {
      if (inUseOrDrafted()) return Promise.resolve(hold(waiting()));
      return huntRow(convId, inUseOrDrafted).then(function (how) {
        if (how === "stopped") return hold(waiting());
        if (how === "unsure") return hold(heldFor(LIST_NOT_SEARCHED));
        if (how === "end") return finish(verb === "archive" ? "absent" : "unlisted", MESSAGES_NO_CONTROL);
        var item = itemForConv(convId);
        if (verb === "unread" && shownUnread(convId)) return finish("already", MESSAGES_NO_CONTROL);
        var at = (listScrollEl() || {}).scrollTop || 0;
        return (item ? press(item) : Promise.resolve({ stopped: "moved" })).then(function (r) {
          if (!r) return finish("timeout", MESSAGES_NO_CONTROL);
          if (r.stopped === "his") return hold(waiting());
          if (r.stopped) {
            return left > 1 ? attempt(left - 1) : hold(heldFor("the conversation list keeps moving in Google Messages"));
          }
          if (r.clicked !== "clicked") return finish("driver", r);
          return proveChange(convId, verb, at).then(function (proof) {
            return proof === "unsure" ? hold(heldFor("Bento couldn't see whether Google Messages made the change"))
              : finish(proof ? "driver" : "unproven", r);
          });
        });
      });
    }
    return attempt(MESSAGES_ROW_TRIES).then(function (result) {
      putListBack();
      return result;
    });
  }

  function shownUnread(convId) {
    var row = rowFor(convId);
    return !!row && attr(row, "data-e2e-is-unread") === "true";
  }

  // Whether the list shows what pressing ``verb`` was for: the row gone, or marked unread. "unsure" when it doesn't and
  // the tab isn't being drawn, since a row can then stay on the page after Google Messages has let it go.
  // ``at`` is where the list stood when it was pressed: a row can also be out of sight because the list moved.
  function proveChange(convId, verb, at) {
    var gone = 0;
    function shown() {
      if (verb === "unread") return shownUnread(convId);
      var el = listScrollEl();
      var moved = !!el && Math.abs((el.scrollTop || 0) - Math.min(at, el.scrollHeight - el.clientHeight)) > LIST_SCROLL_TOP_SLOP;
      if (moved) el.scrollTop = at;
      gone = !moved && drawnConvs().length && !rowFor(convId) ? gone + 1 : 0;
      return gone >= 2; // not a list caught between two redraws
    }
    return waitFor(shown, APPLY_ONE_TIMEOUT_MS).then(function (done) {
      if (done) return true;
      return whileDrawn(function () { return waitFor(shown, SEND_TAKEN_MS); }).then(function (r) {
        return r.found || (r.drawn ? false : "unsure");
      });
    });
  }

  var SNIPPET_TELLS = 20; // a latest text this long, without its spaces, is found inside a longer one only by being it
  var ARCHIVE_LOAD_MS = 15 * 1000; // how long the Archived box gets to load; seen from 1 to over 6 seconds

  // Actions running in this tab right now; the history walk waits for them.
  var applying = 0;
  // When an action last had to wait for the history walk, 0 once one got its turn. The walk ends early for it, and
  // doesn't start again before it has come back.
  var turnedAway = 0;
  var TURN_MS = 10 * 60 * 1000; // an action that hasn't come back by now was called off

  function heldFor(what) {
    return { ok: false, retry: true, error: "waiting: " + what };
  }

  // Bento does one thing at a time in this tab, or one would move the page under the other. Why an action can't start
  // now, as the answer to give, or null when it can.
  function tabTaken() {
    if (walking()) {
      turnedAway = Date.now();
      return heldFor("Bento is reading older texts in Google Messages");
    }
    if (applying) return heldFor("Bento is making another change in Google Messages");
    turnedAway = 0;
    return null;
  }

  // What ``look`` finds, asked every half second until it finds something or ``ms`` is up.
  function waitFor(look, ms) {
    var found = look();
    if (found || ms <= 0) return Promise.resolve(found);
    return wait(MESSAGES_SETTLE_MS).then(function () { return waitFor(look, ms - MESSAGES_SETTLE_MS); });
  }

  // Mark a conversation read. Google Messages has no control for it: it does so when one is opened, and only on the
  // way in, so one already on screen is left for its Start chat page first. The row losing its mark is the proof.
  function readByOpening(convId) {
    function his() { return !!inHisHands(IDLE_MS); }
    if (his()) return Promise.resolve(waiting());
    return huntRow(convId, his).then(function (how) {
      if (how === "stopped" || his()) return waiting(); // he came back while the list was searched
      if (how === "unsure") return heldFor(LIST_NOT_SEARCHED);
      if (how === "end") return { ok: true, not_applied: true, error: BENTO_MSG_NO_READ_MARK };
      if (!shownUnread(convId)) return { ok: true, noop: true, error: "" };
      var start = openConvId() === convId && startChat();
      if (start) start.click();
      return waitFor(function () { return openConvId() !== convId; }, APPLY_ONE_TIMEOUT_MS).then(function (away) {
        var row = rowFor(convId);
        if (away && row) row.click();
        markOpened("");
        return waitFor(function () { return rowFor(convId) && !shownUnread(convId); }, APPLY_ONE_TIMEOUT_MS);
      }).then(function (read) {
        return read ? { ok: true, error: "" } : { ok: false, error: "Google Messages didn't mark it read" };
      });
    }).then(function (result) {
      putListBack();
      return result;
    });
  }

  // The open Archived box, known by what only it holds: its rows, or the spinner while they load. Google's other dialogs
  // close with a button of the same classes, and on the switched-off notice that button is "Use here", which would take
  // the one live session from another tab (a3001).
  function archivedBox() {
    var inside = q(document, "mat-dialog-container [data-e2e-archived-conversation],mat-dialog-container mat-progress-spinner");
    return inside && inside.closest("mat-dialog-container");
  }

  // Put a conversation back in the inbox. Google Messages keeps archived ones in a box whose rows carry no id,
  // so a row is picked by the name Bento knows and the latest text it saw there, both, and never on a guess: one row
  // with the name can still be another conversation with the same person.
  // The proof is the conversation's own link back in the list, wherever in it. Never logs the name or the text.
  // ``asked``: Scott pressed Send on a text for it just now, so a recent touch of his doesn't hold it up.
  function unarchive(convId, name, snippet, asked) {
    function no(error) { return { ok: false, error: error }; }
    function squash(s) { return String(s || "").replace(/\s+/g, "").toLowerCase(); }
    var latest = squash(snippet);
    if (itemForConv(convId)) return Promise.resolve({ ok: true, noop: true, error: "" });
    if (!asked && Date.now() - lastTouch < IDLE_MS) return Promise.resolve(waiting());
    if (!name) return Promise.resolve(no("Bento doesn't know this conversation's name in Google Messages"));
    if (!latest) return Promise.resolve(no("Bento doesn't know this conversation's latest text in Google Messages"));
    var menu = q(document, "[data-e2e-branded-header-menu-button]");
    if (!menu) return Promise.resolve(no("Google Messages' menu wasn't found"));
    // While the window is covered Chrome runs no closing animation, so the menu an earlier unarchive closed is still
    // there, and pressing its Archived does nothing (seen live, a2819). Only one that this press opened counts.
    function entries() { return Array.prototype.slice.call(document.querySelectorAll("[data-e2e-nav-item='ARCHIVED']")); }
    var old = entries();
    var box = null; // kept from when it is first seen: an empty one shows neither rows nor spinner once it has loaded
    menu.click();
    return waitFor(function () { return entries().filter(function (e) { return old.indexOf(e) < 0; })[0]; }, APPLY_ONE_TIMEOUT_MS).then(function (nav) {
      if (!nav) return null;
      nav.click();
      return waitFor(function () {
        box = archivedBox() || box;
        return q(document, "[data-e2e-archived-conversation]");
      }, ARCHIVE_LOAD_MS);
    }).then(function (loaded) {
      box = archivedBox() || box;
      var named = Array.prototype.filter.call(document.querySelectorAll("[data-e2e-archived-conversation]"), function (row) {
        var parts = Array.prototype.map.call(row.querySelectorAll("*"), function (part) { return squash(text(part)); });
        var at = parts.indexOf(squash(name));
        // The latest text is looked for beside the name, so a row whose text happens to BE the name doesn't pass. A
        // short one must be all its part of the row says: "ok" is also in "Looking forward to it" (a2916).
        return at >= 0 && (latest.length >= SNIPPET_TELLS ? squash(text(row)).replace(squash(name), "").indexOf(latest) >= 0
          : parts.some(function (part, i) { return i !== at && part.replace(/^you:/, "") === latest; }));
      });
      var button = named.length === 1 && q(named[0], "[data-e2e-unarchive-button]");
      if (button) button.click();
      var loading = !!q(document, "mat-dialog-container mat-progress-spinner");
      return wait(MESSAGES_SETTLE_MS).then(function () {
        var done = box && q(box, "button.primary-button.action-button");
        if (done) done.click();
        else pressEscape();
        // It fetches the archive from his phone: while that is still under way, an empty list says nothing.
        if (!loaded && loading) return { ok: false, retry: true, error: "waiting: Google Messages' archive didn't load" };
        if (!box) return { ok: false, retry: true, error: "waiting: Google Messages' Archived box didn't open" };
        if (named.length > 1) return no("more than one archived conversation has that name");
        // Not there: an earlier try, or he, may have put it back already. A reply has just searched the list itself.
        if (!button && asked) return no("it isn't in Google Messages' archive");
        return huntRow(convId).then(function (how) {
          if (!asked) putListBack();
          return how === "found" ? { ok: true, error: "" } : how === "unsure" ? heldFor(LIST_NOT_SEARCHED)
            : no(button ? "Google Messages didn't put it back in the list" : "it isn't in Google Messages' archive");
        });
      });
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

  // Google Messages for web keeps ONE session: a tab opened later takes it, and the older one is switched off behind
  // a "Use Google Messages for web here?" notice, yet it still answers and still draws its list, so driving it
  // presses dead controls (a2981). Recorded live (a2997): the notice is Google's ordinary dialog, and only
  // its one button, "Use here", tells it from the others. Looked for in a dialog alone: each conversation in the
  // list is a link holding its latest text, and a text saying "use here" must not make the live tab look dead.
  var MESSAGES_NOTICE_BTN_SEL = "mat-dialog-container mws-dialog button[data-e2e-action-button-confirm]";
  var MESSAGES_USE_HERE_RE = /^use here$/i;
  // A page this can't be read from counts as live: work as before.
  function switchedOff() {
    try {
      return Array.prototype.some.call(document.querySelectorAll(MESSAGES_NOTICE_BTN_SEL), function (button) {
        return MESSAGES_USE_HERE_RE.test(attr(button, "aria-label") || text(button));
      });
    } catch (e) { void e; return false; }
  }

  // Tell the worker whether this tab holds an unsent text of Scott's, so a decision to revive a sleeping tab can
  // spare his draft: reviving reloads the tab, which throws a half-typed message away, and once Chrome has
  // discarded the tab its page is gone and can no longer be asked (a2981). Reported at check-in (the ping carries
  // it, below) and -- because a discard comes with no warning -- pushed whenever the tab's visibility changes
  // (so it covers becoming hidden before a discard) and as the page goes away (pagehide).
  function messagesUnsentNow() {
    try { return inHisHands(0) === "Draft"; } catch (e) { void e; return false; }
  }
  function reportUnsentToWorker() {
    try { chrome.runtime.sendMessage({ type: "BENTO_MESSAGES_UNSENT", unsent: messagesUnsentNow() }); } catch (e) { void e; }
  }
  window.addEventListener("pagehide", reportUnsentToWorker);
  document.addEventListener("visibilitychange", reportUnsentToWorker);

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message) return undefined;
    // Liveness ping: the worker tells THIS fresh content script from a stale one left by an older build (which
    // never answers this type), a live tab from one Google switched off to another (``active``: false, a2981), and
    // whether the tab holds an unsent text (``unsent``), its check-in report of the flag above. A detection that
    // throws falls back to active:true/unsent:false -- work as before -- and the ping always answers.
    if (message.type === "BENTO_PING") {
      try { sendResponse({ ok: true, source: MESSAGES_ACCOUNT, active: !switchedOff(), unsent: messagesUnsentNow() }); } catch (e) { void e; }
      return true;
    }
    if (message.type !== "BENTO_APPLY_ACTIONS") return undefined;
    // Always answer: on the happy path with the per-action results, and even if the batch throws with a
    // retry:true result per action so the worker holds them (queued) rather than the worker timing out and
    // the actions stranding in 'sent'. A silent batch is the one failure the mirror must never have.
    var taken = tabTaken();
    if (taken) {
      sendResponse({ results: (Array.isArray(message.actions) ? message.actions : []).map(function (a) { return Object.assign({ id: a.id }, taken); }) });
      return undefined;
    }
    applying++;
    applyActions(message.actions).finally(function () { applying--; }).then(
      function (results) { try { sendResponse({ results: results }); } catch (e) { void e; } },
      function () { try { sendResponse({ results: bentoMsgNotReadyResults(Array.isArray(message.actions) ? message.actions : []) }); } catch (e) { void e; } }
    );
    return true; // keep the message channel open for the async reply
  });

  Bento.start("messages", scrapeMessages, enrichPhotos);

  // --- Platform phrase search (a2865): drive Google Messages' OWN search field in THIS already-open tab for
  // Scott's EXACT phrase, read the results into message ingest rows for the "search" view (OLDER than the scrape
  // holds; the server dedups), then clear the field and leave the tab as it began. READ-ONLY and to the letter
  // of #46: it only focuses/types the search box and reads results -- it never opens a conversation, sends,
  // reacts, archives, marks read/unread, reloads, or opens a second tab. A failure still answers (empty, with a
  // short reason, NEVER the phrase) so the worker never waits out its timeout.

  // The search-UI hooks. GUESSES at Google Messages' own search DOM, pending live QE (a2865), named like every
  // other selector in this file: the control that reveals the field, the field itself, the per-message result
  // rows, the result snippet, the no-results note, and the clear/close controls that return the list. Each is
  // only READ from or typed into -- never actuated as a send/react/menu control.
  var MESSAGES_SEARCH_OPEN_SEL = "[data-e2e-search-button],[data-e2e-open-search]"; // reveals the field when hidden
  var MESSAGES_SEARCH_INPUT_SEL = "[data-e2e-search-box] input,[data-e2e-search-input],input[aria-label*='search' i]";
  var MESSAGES_SEARCH_RESULT_SEL = "mws-search-message-result,[data-e2e-search-message-result]";
  var MESSAGES_SEARCH_SNIPPET_SEL = "mws-search-message-snippet,.text-msg-content";
  var MESSAGES_SEARCH_EMPTY_SEL = "[data-e2e-search-no-results],[data-e2e-no-results]";
  var MESSAGES_SEARCH_CLEAR_SEL = "[data-e2e-search-clear],[aria-label*='clear search' i]";
  var MESSAGES_SEARCH_CLOSE_SEL = "[data-e2e-close-search],[aria-label*='close search' i]";
  var SEARCH_RESULTS_MS = 8 * 1000;  // the search has drawn its results (or its no-results note) by now
  var SEARCH_SETTLE_MS = 400;        // a beat for the last live result to land before reading

  // Put ``value`` into the search field: a plain <input> takes it on .value; a contenteditable field takes it
  // through the page's own edit commands, only while this box really has the focus. Dispatches "input" so the
  // client runs the query. Never presses Enter or any control.
  function fillSearch(input, value) {
    try { input.focus(); } catch (e) { void e; }
    if ("value" in input) {
      input.value = value;
    } else if (takeFocus(input)) {
      document.execCommand("selectAll", false, null);
      document.execCommand("insertText", false, value);
    }
    try { input.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) { void e; }
  }

  // One message ingest row per drawn search result, built with bentoMsgMessageRow -- the SAME builder the
  // open-conversation scrape uses -- so a searched-up older message is shaped exactly like a scraped one
  // (source/source_message_id/source_thread_id/from/snippet/body_text/ts). Each result's conversation, direction,
  // sender and exact time are READ from the result's own DOM, never guessed; a row the builder rejects (no text)
  // is dropped. Capped at MESSAGES_SEARCH_MAX so a common phrase can't pull a huge slice of history; truncated
  // only when a FURTHER valid match exists beyond the cap (so exactly cap matches and no more reports
  // truncated:false), matching the Messenger rule rather than over-reporting at exactly-cap. A result that
  // throws is counted out by bentoMsgCollect, never fatal. The phrase is never read back off the page.
  function scrapeSearchResults(nowDate) {
    var items = document.querySelectorAll(MESSAGES_SEARCH_RESULT_SEL);
    var rows = [];
    var truncated = false;
    bentoMsgCollect(items.length, function (i) {
      if (truncated) return null; // a (cap+1)th valid match was already seen -> stop building further rows
      var item = items[i];
      var a = q(item, "a[href]");
      var cid = a ? bentoMsgConvIdFromHref(attr(a, "href")) : attr(item, "data-e2e-conversation");
      var idEl = attr(item, "msg-id") ? item : q(item, "[data-e2e-message-id]") || q(item, "[msg-id]");
      var rawId = (idEl && (attr(idEl, "msg-id") || attr(idEl, "data-e2e-message-id"))) || "";
      var part = q(item, "mws-text-message-part");
      var ariaLabel = (part && attr(part, "aria-label")) || attr(item, "aria-label") || "";
      var outAttr = (attr(item, "is-outgoing") ||
        attr(q(item, "[data-e2e-message-outgoing]"), "data-e2e-message-outgoing") || "").toLowerCase();
      var outgoing = outAttr === "true" || bentoMsgAriaOutgoing(ariaLabel);
      return bentoMsgMessageRow({
        cid: cid,
        body: bentoMsgWords(q(item, MESSAGES_SEARCH_SNIPPET_SEL) || part),
        outgoing: outgoing,
        group: !!q(item, "mws-group-avatar"),
        convName: itemName(item),
        sender: outgoing ? "" : bentoMsgAriaSender(ariaLabel),
        rawId: rawId,
        index: i,
        // the exact absolute time from the result's aria-label, else its rendered timestamp label
        whenText: bentoMsgAriaWhen(ariaLabel) || whenText(item)
      }, nowDate);
    }, function (row) {
      if (rows.length < MESSAGES_SEARCH_MAX) rows.push(row);
      else truncated = true; // the valid (cap+1)th match -> truncated; nothing beyond the cap is kept
    });
    return { rows: rows, truncated: truncated };
  }

  // Put the tab back as it was before the search: empty the search field so the live results clear and the
  // conversation list returns, press the client's own clear/close control, and send Escape the way a user leaves
  // search. READ-ONLY and best-effort -- it clears only the search box; it opens nothing, sends nothing, and never
  // reloads. Resolves once the field is empty (or gone), so a search never leaves the tab mid-query.
  function restoreSearch() {
    var input = q(document, MESSAGES_SEARCH_INPUT_SEL);
    // Press the client's OWN clear/close control first, while it is still shown (it hides once the box empties),
    // then empty the field ourselves so the list returns either way.
    var clear = q(document, MESSAGES_SEARCH_CLEAR_SEL) || q(document, MESSAGES_SEARCH_CLOSE_SEL);
    if (clear) { try { clear.click(); } catch (e) { void e; } }
    if (input) fillSearch(input, "");
    pressEscape(); // dismiss the search overlay the way a user does; harmless when none is open
    return waitFor(function () {
      var box = q(document, MESSAGES_SEARCH_INPUT_SEL);
      return !box || !("value" in box ? String(box.value || "") : text(box));
    }, APPLY_ONE_TIMEOUT_MS);
  }

  // Drive the whole read-only search and ALWAYS restore the tab afterwards, whether the read finished or threw.
  // ``query`` is the quoted exact-match string. Resolves { rows, truncated, error }.
  function searchMessages(query) {
    if (!q(document, MESSAGES_SEARCH_INPUT_SEL)) {
      var opener = q(document, MESSAGES_SEARCH_OPEN_SEL);
      if (opener) { try { opener.click(); } catch (e) { void e; } } // reveal the field; opens no conversation
    }
    var done = waitFor(function () { return q(document, MESSAGES_SEARCH_INPUT_SEL); }, APPLY_ONE_TIMEOUT_MS).then(function (input) {
      if (!input) return { rows: [], truncated: false, error: "no search box" };
      fillSearch(input, query);
      // Wait for the client to draw its results (or its no-results note) for this query, then a beat for the last
      // one to settle, then read what is drawn.
      return waitFor(function () {
        return q(document, MESSAGES_SEARCH_RESULT_SEL) || q(document, MESSAGES_SEARCH_EMPTY_SEL);
      }, SEARCH_RESULTS_MS).then(function () {
        return wait(SEARCH_SETTLE_MS).then(function () {
          var out = scrapeSearchResults(new Date());
          return { rows: out.rows, truncated: out.truncated, error: "" };
        });
      });
    });
    return done.then(
      function (out) { return restoreSearch().then(function () { return out; }, function () { return out; }); },
      function (err) { return restoreSearch().then(function () { throw err; }, function () { throw err; }); }
    );
  }

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_SEARCH") return undefined;
    // Scott's EXACT phrase, embedded quotes stripped and wrapped once (so `say "hi" now` searches the single
    // phrase "say hi now"), driven through Google Messages' own search box. An empty phrase gets a synchronous
    // empty answer that never touches the page. Mirrors content.js's Gmail search quoting.
    var phrase = String(message.query || "").replace(/"/g, "").trim();
    if (!phrase) { try { sendResponse({ rows: [], truncated: false }); } catch (e) { void e; } return undefined; }
    var query = '"' + phrase + '"';
    // Its results take the list's place, so it never runs beside a job that reads the list.
    waitFor(function () { return !tabTaken(); }, SEND_CONFIRM_MS).then(function (free) {
      if (!free) throw walkError("busy");
      applying++;
      return Promise.resolve(query).then(searchMessages).finally(function () { applying--; });
    }).then(function (r) {
      try { sendResponse({ rows: r.rows, truncated: r.truncated, error: r.error || "" }); } catch (e) { void e; }
    }, function (err) {
      // the diagnostic, NEVER the phrase; still answer empty so the worker never hangs
      console.warn("Bento: Google Messages search failed:", (err && err.code) || err);
      try { sendResponse({ rows: [], truncated: false, error: String((err && err.code) || "search failed") }); } catch (e) { void e; }
    });
    return true; // async response
  });

  // --- The history walk's page side (see bentoMsgWalkHistory) ---
  var WALK_OPEN_MS = 10 * 1000;        // give up on a conversation that hasn't opened by now
  var WALK_OLDER_MS = 10 * 1000;       // at the top of a window being drawn, no older page by now means there is none
  var FRAME_MS = 1000;                 // a window being drawn has shown a new frame by now
  var IDLE_MS = 60 * 1000;             // how long after Scott's last touch the tab counts as free
  var WALK_READING_MS = 5 * 60 * 1000; // the walk waits longer when the tab is in front: he may be reading it
  var WALK_STUCK_MS = 10 * 60 * 1000;  // longer than any honest pass: past this it is retired
  // Drawn only while a reply is being written. The quote itself is marked the same in every reply already sent.
  var CLOSE_REPLY_SEL = "[data-e2e-close-reply-mode-button]";
  // Renamed when the walk starts recording something new, so conversations it already collected are read again.
  var WALK_MARKS_KEY = "bentoMessagesWalked3";
  var WALK_FINISHED_KEY = "bentoMessagesFinished3"; // the same, for conversations whose older pages are all in
  var WALK_OPENED_KEY = "bentoWalkOpened";
  var walkSince = 0; // when the running pass began; 0 when none is
  var walkGen = 0;   // the current pass's number: an older one may click nothing
  var walkMisses = Object.create(null); // cid -> opens that couldn't be proven, so those are tried last
  // Focus can't say he is using the tab: a window left in front keeps it for good. A copy that starts in a
  // focused tab can't know when he last touched it, so it takes that as just now.
  var lastTouch = document.hasFocus() ? Date.now() : 0;
  var handsOn = 0; // how many times he has pressed a key or the mouse

  // Watch the pane between scrapes too: a switch must be seen while the old bubbles are still drawn.
  var paneWatch = new MutationObserver(function () {
    if (!Bento.alive()) { paneWatch.disconnect(); return; } // orphaned by an extension reload
    notePane();
    watchList();
  });
  paneWatch.observe(document.documentElement, { childList: true, subtree: true });
  notePane(); // the settling clock starts now, not at the first poke

  // A new text can change a list row in place, its words or its unread mark, which common.js's watch for added and
  // removed elements never sees. Only the list is watched, so nothing typed in the message box counts. The read
  // comes a moment after the FIRST change, on the worker's clock: a list that keeps changing can't put it off.
  var LIST_LOOK_MS = 1000;
  var lists = document.getElementsByTagName("mws-conversations-list");
  var watchedList; // the one watched now, if the page has drawn any
  var lookDue = false;
  var listWatch = new MutationObserver(function (records) {
    if (!Bento.alive()) { listWatch.disconnect(); return; }
    if (lookDue || !records.some(saysSomething)) return;
    lookDue = true;
    wait(LIST_LOOK_MS).then(function () {
      lookDue = false;
      Bento.syncNow();
    });
  });
  // Not a row's clock moving on ("2 min" -> "3 min").
  function saysSomething(record) {
    var el = record.target.closest ? record.target : record.target.parentElement;
    return !(el && el.closest("mws-relative-timestamp"));
  }
  // The page can draw its list anew; then it is that one that is watched.
  function watchList() {
    if (lists[0] === watchedList) return;
    listWatch.disconnect();
    watchedList = lists[0];
    if (watchedList) {
      listWatch.observe(watchedList, { childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: ["data-e2e-is-unread"] });
    }
  }
  watchList();
  ["pointerdown", "keydown", "wheel", "input", "compositionstart"].forEach(function (type) {
    // isTrusted: only Scott's own input counts, never a click this script makes.
    document.addEventListener(type, function (e) {
      if (!e.isTrusted) return;
      lastTouch = Date.now();
      if (type !== "wheel" && type !== "input") handsOn++; // Bento's own edit of the box counts as trusted input too
      markOpened(""); // whatever is open now is where he wants to be
    }, true);
  });

  // The conversation the walk opened, noted in the tab itself: an extension reload can cut a pass off at any time and
  // leave it open, where a new text would count as read. The note outlasts the reload, and this script goes on hearing
  // Scott's touches after one, so the next script knows whether the conversation is still nobody's (a2819).
  function markOpened(cid) {
    try {
      if (cid) sessionStorage.setItem(WALK_OPENED_KEY, cid);
      else sessionStorage.removeItem(WALK_OPENED_KEY);
    } catch (err) { void err; } // no storage: then nothing is ever closed
  }

  // Close a conversation a cut-off pass left open. Whether there was one. Never one that Scott opened or touched.
  function closeLeftOpen() {
    var cid = "";
    try { cid = sessionStorage.getItem(WALK_OPENED_KEY) || ""; } catch (err) { void err; }
    if (!cid || walkSince) return false;
    if (openConvId() !== cid) { markOpened(""); return false; }
    if (busyWith(0)) return false;
    leaveConv().catch(function (err) { // still open: say so, and the next poke tries again
      var counts = { ran: 0 };
      counts["failed" + (err.code || err.name)] = true;
      walkDiag(counts);
    });
    return true;
  }

  function walkError(code) {
    var err = new Error(code);
    err.code = code;
    return err;
  }

  // A list row's conversation, from its link: the same id its Bento thread carries. Its data attribute only
  // stands in for a missing link.
  function rowId(a) {
    return bentoMsgConvIdFromHref(attr(a, "href")) || attr(a, "data-e2e-conversation");
  }

  function rowFor(cid) {
    var rows = document.querySelectorAll("a[data-e2e-conversation]");
    for (var i = 0; i < rows.length; i++) if (rowId(rows[i]) === cid) return rows[i];
    return null;
  }

  // Scott is using the tab, has an unsent text typed in it, or an archive/read action is running here.
  // Says which as a diagnostic key, "" when the tab is free. ``idleMs``: how long without a touch is free.
  function busyWith(idleMs) {
    if (!Bento.alive()) return "Orphaned";
    return applying > 0 ? "Action" : inHisHands(idleMs);
  }

  // The part of that which is Scott's own: "Draft" for words he left typed or quoted, or a name he began typing on
  // the Start chat page, "Touched", or "".
  function inHisHands(idleMs) {
    var box = composerEl();
    var to = q(document, "[data-e2e-contact-input]");
    if ((box && (box.value || text(box))) || (to && to.value) || q(document, CLOSE_REPLY_SEL)) return "Draft";
    return Date.now() - lastTouch < idleMs ? "Touched" : "";
  }

  // Whether a history pass is running. One that outlasted any honest pass is retired here: it can click nothing more.
  function walking() {
    if (walkSince && Date.now() - walkSince > WALK_STUCK_MS) {
      walkGen++;
      walkSince = 0;
    }
    return !!walkSince;
  }

  // One line per tick on why the walk ran or didn't, so a skip or a stuck pass is never silent.
  function walkDiag(counts) {
    if (!Bento.alive()) return;
    counts.type = "messages-walk";
    counts.host = location.host;
    chrome.runtime.sendMessage({ type: "BENTO_DIAG", diag: counts }, function () { void chrome.runtime.lastError; });
  }

  // The drawn conversations. ``latest`` is a hash of the latest line, so the saved marks hold no text; the
  // row's time is left out because its label drifts ("5 min" -> "Mon") with nothing new said.
  function drawnConvs() {
    return Array.prototype.map.call(document.querySelectorAll("a[data-e2e-conversation]"), function (a) {
      var item = a.closest("mws-conversation-list-item") || a;
      return {
        cid: rowId(a),
        latest: bentoMsgHash(text(q(item, "mws-conversation-snippet"))),
        unread: attr(a, "data-e2e-is-unread") === "true"
      };
    });
  }

  function openConv(cid, ours) {
    var row = rowFor(cid);
    if (!row) return Promise.reject(walkError("RowNotDrawn"));
    var deadline = Date.now() + WALK_OPEN_MS;
    row.click(); // the app's own router switches in place: no page load, no new tab
    markOpened(ours ? cid : "");
    return (function poll() {
      return wait(MESSAGES_SETTLE_MS).then(function () {
        if (proveOpen().cid === cid) return clearLeftWords(cid);
        if (Date.now() <= deadline) return poll();
        walkMisses[cid] = (walkMisses[cid] || 0) + 1;
        return undefined;
      });
    })();
  }

  // --- Reaching a conversation the list hasn't drawn (a2911) ---
  var HUNT_MAX_MS = 25 * 1000;  // the whole hunt, well inside the time the worker gives a send
  var HUNT_STEP_MS = 1500;      // how long one scroll gets to draw a conversation not seen yet
  var HUNT_END_STALE = 3;       // this many scrolls in a row with nothing new is the end of the list
  var huntedFrom = null;        // {el, top}: where the list stood before a hunt moved it

  var LIST_LOADING_SEL = "mws-conversations-list mat-progress-spinner,mws-conversations-list mat-spinner,mws-conversations-list [role='progressbar']";
  var LIST_NOT_SEARCHED = "Bento couldn't look through all of Google Messages' list";

  // How far a hunt that ran out of time had got, so the next one for that conversation goes on from there. Starting
  // over, a list longer than one hunt can cover was never looked through, however often it was asked for. The list is
  // newest first, so since then a conversation can only have gone up, by a new text: the next hunt looks at the top,
  // down to rows that haven't changed, before it goes on from that place (a2923).
  var HUNT_KEEP_MS = 2 * 60 * 60 * 1000; // longer than the server goes on asking for one action
  var HUNT_KEEP_MAX = 20;
  var HUNT_STANDING = 3;    // this many rows unchanged since: what is below them hasn't moved either
  var HUNT_EDGE = 10;       // the last rows looked at, any one of which shows the next hunt it is back at its place
  var hunts = new Map();    // cid -> {at, top, edge, seen}: ``seen`` is conversation -> hash of its latest line then

  function keptHunt(cid) {
    var kept = hunts.get(cid);
    hunts.delete(cid); // back in only when this one doesn't finish either
    return kept && Date.now() - kept.at < HUNT_KEEP_MS ? kept : null;
  }

  // Scroll the list from its top to its end until ``cid`` is drawn. Resolves "found", "end" when the whole list was
  // looked through without it, "unsure" when that can't be said (out of time, no rows at all, or Chrome wasn't drawing
  // the tab), or "stopped" as soon as ``stop`` says so. Only "end" may be taken for "it isn't there" (a2916).
  // The list loads more as it goes and may reuse its rows, so only scrolls that bring no new conversation mean the end,
  // never the row count. Chrome draws nothing in a hidden or covered tab, and then the list doesn't grow, and can look
  // too short to scroll at all: the worker has it drawn meanwhile, and the scrolling element is looked up at each step.
  // It opens nothing. The list stays where the row was found, since the proof needs the row; putListBack undoes that.
  // One that is "unsure" or "stopped" leaves its place for the next (see hunts).
  function huntRow(cid, stop) {
    if (rowFor(cid)) { hunts.delete(cid); return Promise.resolve("found"); }
    var until = Date.now() + HUNT_MAX_MS;
    var kept = keptHunt(cid);
    var seen = kept ? kept.seen : new Map(); // every conversation looked at, by this hunt and those before it
    var place = kept ? kept.top : 0;         // how far down that reaches,
    var edge = kept ? kept.edge : [];        // and the lowest of them
    var here = new Set();                    // those this hunt has drawn on its way down
    var above = new Set();                   // those at the top, until all that went up have been looked at
    var stale = 0;
    function unseen(by) {
      return drawnConvs().filter(function (c) { return c.cid && !by.has(c.cid); });
    }
    function scrollTo(next) {
      var el = listScrollEl();
      if (!el) return;
      if (!huntedFrom) huntedFrom = { el: el, top: el.scrollTop || 0 };
      el.scrollTop = next(el);
      el.dispatchEvent(new Event("scroll"));
    }
    function screenful(el) { return Math.max((el.clientHeight || 0) - 40, 120); }
    function down(el) { return (el.scrollTop || 0) + screenful(el); }
    function standsAt() { return (listScrollEl() || {}).scrollTop || 0; }
    function cutShort() {
      return rowFor(cid) ? "found" : stop && stop() ? "stopped" : Date.now() > until ? "unsure" : "";
    }
    // Whether a row still says what it said when it was looked at. A pinned one stays at the top anyway.
    function unchanged(c) {
      return seen.has(c.cid) && seen.get(c.cid) === c.latest && !itemPinned(itemForConv(c.cid));
    }
    function fromTop() {
      var cut = cutShort();
      if (cut) return cut;
      var rows = drawnConvs();
      var at = standsAt();
      rows.forEach(function (c) { if (c.cid) above.add(c.cid); });
      if (rows.filter(function (c) { return unchanged(c); }).length < HUNT_STANDING && at < place) {
        scrollTo(down);
        if (standsAt() > at) {
          return waitFor(function () { return rowFor(cid) || unseen(above).length; }, HUNT_STEP_MS).then(fromTop);
        }
      }
      scrollTo(function () { return place; });
      return rejoin();
    }
    // Go on only from a row looked at before, or what lies between is never looked at. Rows above have come or gone, so
    // that place may now be past the last one: back up until one shows. The top's own rows can still be on the page
    // just after the jump, and say nothing about where it stands.
    function rejoin() {
      return waitFor(function () {
        return cutShort() || drawnConvs().some(function (c) {
          return (edge.indexOf(c.cid) >= 0 || !above.has(c.cid)) && unchanged(c);
        });
      }, HUNT_STEP_MS).then(function (back) {
        var cut = cutShort();
        if (cut) return cut;
        if (back || !standsAt()) return step();
        scrollTo(function (el) { return (el.scrollTop || 0) - screenful(el); });
        place = standsAt();
        return rejoin();
      });
    }
    function step() {
      if (rowFor(cid)) return "found";
      if (stop && stop()) return "stopped";
      var fresh = unseen(here);
      fresh.forEach(function (c) {
        here.add(c.cid);
        if (!seen.has(c.cid)) seen.set(c.cid, c.latest);
      });
      edge = edge.concat(fresh.map(function (c) { return c.cid; })).slice(-HUNT_EDGE);
      place = standsAt();
      // A list still fetching older ones from his phone hasn't ended, however long that takes.
      stale = fresh.length || q(document, LIST_LOADING_SEL) ? 0 : stale + 1;
      var el = listScrollEl();
      var bottom = !el || (el.scrollTop || 0) + (el.clientHeight || 0) >= (el.scrollHeight || 0) - LIST_SCROLL_TOP_SLOP;
      // Short of the bottom, nothing new only means that these rows were on the page already: go on down (a2923).
      // And a list gone from the page says nothing.
      if (stale >= HUNT_END_STALE && bottom) return drawnConvs().length ? "end" : "unsure";
      if (Date.now() > until) return "unsure";
      scrollTo(down);
      return waitFor(function () { return rowFor(cid) || unseen(here).length; }, HUNT_STEP_MS).then(step);
    }
    return whileDrawn(function () {
      scrollTo(function () { return 0; });
      return wait(MESSAGES_SETTLE_MS).then(kept ? fromTop : step);
    }).then(function (r) {
      var how = r.found === "end" && !r.drawn ? "unsure" : r.found;
      if ((how === "unsure" || how === "stopped") && place) {
        hunts.set(cid, { at: Date.now(), top: place, edge: edge, seen: seen });
        if (hunts.size > HUNT_KEEP_MAX) hunts.delete(hunts.keys().next().value);
      }
      return how;
    });
  }

  // Run ``look`` with Chrome drawing the tab, by the worker's help when it isn't. Resolves {found, drawn}: what it
  // resolved, and whether the tab was being drawn to the end.
  function whileDrawn(look) {
    var drawn;
    return drawing().then(function (now) {
      drawn = now;
      return drawn ? false : askWorker({ type: "BENTO_DRAW_MESSAGES", on: true });
    }).then(function (helped) {
      // Answered only once Chrome's debugger is off the tab again: pressing Send needs it next. A tab nobody drew at
      // the start wasn't drawn throughout, even if he has brought it forward since.
      function off() { return helped ? askWorker({ type: "BENTO_DRAW_MESSAGES", on: false }) : drawn ? drawing() : Promise.resolve(false); }
      return look().then(function (found) {
        return off().then(function (lasted) { return { found: found, drawn: lasted === true }; });
      }, function (err) {
        return off().then(function () { throw err; });
      });
    });
  }

  // The worker's answer, or undefined when it has gone away.
  function askWorker(message) {
    return Promise.resolve(chrome.runtime.sendMessage(message)).catch(function (err) { void err; });
  }

  // A list left scrolled down hides the newest conversations from the scrape.
  function putListBack() {
    if (!huntedFrom) return;
    huntedFrom.el.scrollTop = huntedFrom.top;
    huntedFrom = null;
  }

  // An error whose ``words`` Scott is shown.
  function refusal(words) {
    var err = walkError("Refused");
    err.words = words;
    return err;
  }

  // The conversations Bento opened by Google's own "Send to <number>" click, cid -> the E.164 it opened under. A name
  // Google shows over such a chat (the owner's own number, or any saved contact) is then trusted for that number only.
  var openedByNumber = Object.create(null);

  // Why the open conversation isn't proven to be the one with ``number``, or "". ``trusted`` (set inside openNumber, or
  // carried by a chat openNumber already proved for this number) accepts a contact name Google shows in the number's
  // place; untrusted, the number must read back exactly (a2990).
  function numberDoubt(number, trusted) {
    notePane();
    var link = rowFor(pane.cid);
    var item = link && (link.closest("mws-conversation-list-item") || link);
    return bentoMsgNumberDoubt({
      number: number, pane: pane, composer: attr(composerEl(), "aria-label"), now: Date.now(),
      row: link && { name: itemName(item), group: !!q(item, "mws-group-avatar") }
    }, trusted || openedByNumber[pane.cid] === number);
  }

  // Start chat's own "Send to <number>" choices for exactly this number. Its contact rows are never pressed. The label
  // is matched, not a hook of Google's: its markup here was not seen live (a2911). Of a button inside an option, both
  // with the one label, only the inner counts.
  function numberChoices(number) {
    var found = Array.prototype.filter.call(document.querySelectorAll("button,[role='button'],[role='option']"), function (el) {
      return [attr(el, "aria-label"), text(el)].some(function (label) {
        var to = String(label || "").match(/send to\s*([\s\S]+)$/i);
        return !!to && bentoMsgPhoneE164(to[1]) === number;
      });
    });
    return found.filter(function (el) {
      return !found.some(function (other) { return other !== el && el.contains(other); });
    });
  }

  var NUMBER_REFUSALS = {
    "group": "Google Messages opened a group for that number",
    "other-name": "Google Messages has that number under a name or shows a different one, so Bento can't check it; pick the person by name"
  };

  // Open the conversation with a phone number through Google Messages' own Start chat, in the tab as it is. Resolves
  // its id once the page shows that very number back; anything else is left again with nothing typed in it.
  function openNumber(number) {
    var hands = handsOn;
    function contactBox() { return q(document, "[data-e2e-contact-input]"); }
    function prove(until) {
      // Trusted: Bento just clicked Google's own "Send to <number>" choice for this number, so the chat it opened IS
      // that number's, whatever name Google shows over it; it records the link so the send that follows trusts it too.
      var doubt = numberDoubt(number, true);
      if (!doubt) { openedByNumber[openConvId()] = number; return openConvId(); }
      if (NUMBER_REFUSALS[doubt]) throw refusal(NUMBER_REFUSALS[doubt]);
      if (Date.now() > until) throw refusal("Google Messages didn't show that number's conversation");
      return (doubt === "not-listed" ? huntRow(openConvId()) : Promise.resolve("")).then(function () {
        return wait(MESSAGES_SETTLE_MS);
      }).then(function () { return prove(until); });
    }
    if (!startChat()) return Promise.reject(refusal("Google Messages' Start chat button wasn't found"));
    return leaveConv().then(function () { return waitFor(contactBox, SEND_TAKEN_MS); }).then(function (box) {
      if (!box) throw refusal("Google Messages' Start chat page didn't open");
      if (box.value) throw refusal("there's a name typed on Google Messages' Start chat page");
      fillSearch(box, number);
      return waitFor(function () { return numberChoices(number).length; }, APPLY_ONE_TIMEOUT_MS);
    }).then(function () {
      var choices = numberChoices(number);
      if (handsOn !== hands) throw refusal("you started using Google Messages");
      if (choices.length !== 1) throw refusal("Google Messages didn't offer to start a chat with that number");
      choices[0].click();
      return waitFor(openConvId, WALK_OPEN_MS);
    }).then(function () { return prove(Date.now() + WALK_OPEN_MS); }).then(function (cid) {
      markOpened("");
      return cid;
    }).catch(function (err) {
      var box = contactBox();
      if (box && box.value === number) fillSearch(box, ""); // a number left there would read as Scott's own draft
      if (!openConvId() || handsOn !== hands) throw err;
      return leaveConv().then(function () { throw err; }, function () { throw err; });
    });
  }

  function startChat() {
    return q(document, "a[data-e2e-start-button]");
  }

  // Close the open conversation: Google Messages' own Start chat page, which has none open.
  function leaveConv() {
    var start = startChat();
    if (start) start.click();
    return waitFor(function () { return !openConvId(); }, APPLY_ONE_TIMEOUT_MS).then(function (left) {
      if (!left) throw walkError("ChatLeftOpen");
      markOpened("");
    });
  }

  function olderScroller() {
    return q(document, "mws-bottom-anchored.container");
  }

  // Whether Chrome is drawing this window. Covered by another one it stops, while the page still reports itself
  // visible and in front; Google Messages then loads no older texts, however it is scrolled (seen live, a2819).
  function drawing() {
    return Promise.race([
      new Promise(function (resolve) { requestAnimationFrame(function () { resolve(true); }); }),
      wait(FRAME_MS).then(function () { return false; })
    ]);
  }

  // Scroll to the top of the open conversation, which loads the page above. Resolves "page" when one came, "end" when
  // there is none, "covered" when the window stopped being drawn, or "" when it can't tell. Another conversation on
  // screen by then says nothing about this one, so that is "" too.
  function loadOlder(cid) {
    var scroller = olderScroller();
    if (!scroller) return Promise.resolve("");
    var before = document.querySelectorAll("mws-message-wrapper").length;
    var deadline = Date.now() + WALK_OLDER_MS;
    function poll() {
      return Promise.all([drawing(), wait(MESSAGES_SETTLE_MS)]).then(function (now) {
        var late = Date.now() >= deadline;
        var came = document.querySelectorAll("mws-message-wrapper").length > before;
        if (came && (late || proveOpen().reason !== "settling")) return "page";
        if (!now[0]) return "covered";
        if (!late) return poll();
        return proveOpen().cid === cid && olderScroller() === scroller && scroller.scrollTop <= LIST_SCROLL_TOP_SLOP ? "end" : "";
      });
    }
    return drawing().then(function (drawn) {
      if (!drawn) return "covered";
      if (proveOpen().cid !== cid) return "";
      readingOlder = true;
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
      return poll();
    });
  }

  function runWalk() {
    if (!Bento.alive()) return;
    var began = walkSince;
    var gate = walking() ? "Running" : began ? "Stuck" // retired just now: this tick starts nothing, the next one may
      : turnedAway && Date.now() - turnedAway < TURN_MS ? "Action" : busyWith(document.hasFocus() ? WALK_READING_MS : IDLE_MS);
    if (!gate && closeLeftOpen()) gate = "LeftOpen";
    if (!gate) {
      var here = proveOpen();
      if (here.reason === "nothing-open") gate = startChat() ? "" : "NoWayBack";
      else if (!here.cid) gate = "Unproven";
    }
    var tick = { ran: gate ? 0 : 1, hidden: document.hidden ? 1 : 0 };
    if (gate) tick["gate" + gate] = true;
    walkDiag(tick);
    if (gate) return;
    var mine = ++walkGen;
    walkSince = Date.now();
    turnedAway = 0;
    // The switch that stops the walk is the Google Messages account's own, in Bento's Settings: off, nothing
    // is opened. The worker asks, because the server never answers this page about accounts.
    chrome.runtime.sendMessage({ type: "BENTO_ACCOUNT_STATE", account: MESSAGES_ACCOUNT }).then(function (state) {
      if (state !== "On") throw walkError(state || "BentoDown");
      return chrome.storage.local.get([WALK_MARKS_KEY, WALK_FINISHED_KEY]);
    }).then(function (saved) {
      // forceAll: an earlier pass may have sent these rows already without Bento storing them.
      // The first look at a conversation only; the pages above it are new to this tab.
      function harvest(cid) {
        return Promise.race([
          new Promise(function (resolve) {
            Bento.syncNow({ forceAll: !readingOlder, enrich: true, onStored: resolve });
          }),
          wait(WALK_OPEN_MS).then(function () { return false; })
        ]).then(function (stored) {
          if (!stored) walkMisses[cid] = (walkMisses[cid] || 0) + 1;
          return stored;
        });
      }
      return bentoMsgWalkHistory({
        // Not Bento's own actions: those wait for the walk, and must never keep it from going back.
        busy: function () { return mine !== walkGen || !Bento.alive() || !!inHisHands(IDLE_MS); },
        wanted: function () { return !!turnedAway; },
        provenCid: function () { return proveOpen().cid; },
        noneOpen: function () { return !openConvId() && !!startChat(); },
        leave: leaveConv,
        isUnread: function (cid) { var row = rowFor(cid); return !!row && attr(row, "data-e2e-is-unread") === "true"; },
        open: openConv,
        harvest: harvest,
        drawing: drawing,
        // One that was cut short goes last next time, so it never holds up the others.
        older: function (cid) {
          return loadOlder(cid).then(function (found) {
            if (found !== "page" && found !== "end") walkMisses[cid] = (walkMisses[cid] || 0) + 1;
            if (found !== "end") return found;
            // Nothing is above, so the texts of its first minute can be told apart now: once more, for those.
            topOf[cid] = attr(q(document, "mws-message-wrapper"), "msg-id");
            return harvest(cid).then(function (stored) { return stored && proveOpen().cid === cid ? "end" : ""; });
          });
        },
        settle: function () {
          var scroller = readingOlder && olderScroller();
          readingOlder = false;
          if (scroller) scroller.scrollTop = scroller.scrollHeight; // back to the newest, where he left it
          return wait(MESSAGES_SETTLE_MS);
        },
        saveMarks: function (marks, finished) {
          var o = {};
          o[WALK_MARKS_KEY] = marks;
          o[WALK_FINISHED_KEY] = finished;
          return chrome.storage.local.set(o);
        }
      }, drawnConvs().sort(function (a, b) { return (walkMisses[a.cid] || 0) - (walkMisses[b.cid] || 0); }), saved[WALK_MARKS_KEY] || {}, saved[WALK_FINISHED_KEY] || {});
    }).then(
      function (r) {
        var counts = { opened: r.opened, olderPages: r.olderPages, leftUnread: r.leftUnread, unproven: r.unproven,
          unsaved: r.unsaved, waiting: r.waiting, failed: 0 };
        if (r.waiting) counts.gateNotDrawn = true;
        return counts;
      },
      function (err) { // a code of ours or the error's class, never its text
        var gate = err.code === "Off" || err.code === "BentoDown";
        var counts = { failed: gate ? 0 : 1 };
        counts[(gate ? "gateAccount" : "failed") + (err.code || err.name)] = true;
        return counts;
      }
    ).then(function (counts) {
      if (mine === walkGen) {
        walkSince = 0;
        readingOlder = false;
      }
      counts.done = 1;
      walkDiag(counts);
    });
  }
  closeLeftOpen();
  // No timer of its own: it rides the worker's periodic scrape poke. The worker's once-a-minute look only reads what
  // is drawn: it never opens a conversation.
  chrome.runtime.onMessage.addListener(function (message) {
    if (message && message.type === "BENTO_SCRAPE_NOW") runWalk();
    if (message && message.type === "BENTO_LOOK_MESSAGES") Bento.syncNow();
  });

  // --- Put a text Scott wrote in Bento into the message box, then let the background press Send ---
  // Google Messages takes Send only from a trusted pointer (a2819). This content script places the words and
  // watches what becomes of them; the background does the one trusted click, over chrome.debugger (a2877).
  var SEND_TAKEN_MS = 3 * 1000;        // how long the page gets to take the words in
  var SEND_CONFIRM_MS = 15 * 1000;     // from the box emptying to the text showing up in the conversation
  var SEND_WAIT_MS = 6 * 60 * 1000;    // how long Bento waits for his press; the server gives up at ten minutes
  var CHECK_FIRST = "; check Google Messages before trying again"; // it may have gone
  var awaitingSend = false; // one text is in the box, waiting for his press

  // Compared without spaces: a line break in the box or a bubble can come back as no character at all.
  function letters(s) {
    return String(s || "").replace(/\s+/g, "");
  }

  function waiting() {
    return { ok: false, retry: true, error: inHisHands(IDLE_MS) === "Draft"
      ? "waiting: there's an unsent text typed in Google Messages" : "waiting until you're not using the Google Messages tab" };
  }

  // The drawn bubble a Bento message came from, by the same id the scrape gave it, or null.
  function bubbleFor(cid, messageId) {
    return Array.prototype.filter.call(document.querySelectorAll("mws-message-wrapper"), function (w) {
      return attr(w, "msg-id") && "M" + cid + "_" + bentoMsgHash(attr(w, "msg-id")) === messageId;
    })[0] || null;
  }

  // Press one of a bubble's own buttons and resolve with what it opens (``opened`` looks for it), or null. The page
  // draws those buttons only for a real pointer or for keyboard focus; a made-up hover is ignored, focus isn't.
  function pressOnBubble(bubble, selector, opened) {
    (q(bubble, "mws-message-part-content, mws-image-message-part") || bubble).dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    return waitFor(function () { return q(bubble, selector); }, SEND_TAKEN_MS).then(function (button) {
      if (!button) return null;
      button.click();
      return waitFor(opened, SEND_TAKEN_MS);
    });
  }

  // Quote the bubble a reply answers. Resolves whether the page shows its quote bar.
  function quoteBubble(cid, messageId) {
    var bubble = bubbleFor(cid, messageId);
    return bubble ? pressOnBubble(bubble, "[data-e2e-reply-to-message-button]", function () { return q(document, CLOSE_REPLY_SEL); })
      : Promise.resolve(null);
  }

  // Whether typing goes into this box now. The page can swap the box for another conversation's at any time, and then
  // focusing the old one does nothing and the edit would land wherever Scott is typing.
  function takeFocus(box) {
    box.focus();
    var at = document.activeElement;
    return !!at && (at === box || box.contains(at));
  }

  // Bento's words still in the box of a conversation he left, by conversation. Google Messages keeps what is typed in
  // each one, so they are taken out when he is next there, unless he changed them.
  var leftWords = Object.create(null);

  // Take Bento's words back out of the box, only while they are exactly what Bento put there. A quote Bento opened for
  // them goes too. Returns whether the words are known to be gone.
  function takeBack(cid, words, quoting) {
    var box = composerEl();
    var here = openConvId() === cid;
    var gone = false;
    if (words && box && text(box) === words && takeFocus(box)) {
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
      gone = !text(box);
    }
    if (words && !here) leftWords[cid] = words;
    var close = quoting && here && !text(box) && q(document, CLOSE_REPLY_SEL);
    if (close) close.click();
    return gone;
  }

  // He is back in a conversation where Bento's words were left.
  function clearLeftWords(cid) {
    var words = leftWords[cid];
    if (!words) return;
    delete leftWords[cid];
    takeBack(cid, words, false);
  }

  // Add or take back Scott's reaction to one text. The picker itself says which reaction is his, so it is read
  // before pressing (already as he wants it: nothing is pressed) and opened again after, as the proof.
  var lastPicker = { on: "", buttons: [] }; // the picker Bento opened last, and the text it was for
  function reactTo(react) {
    var cid = String(react.thread_id || "").replace(/^messages:/, "");
    var want = !react.remove;
    function no(error) { return { ok: false, retry: false, error: error }; }
    var taken = tabTaken() || (inHisHands(IDLE_MS) ? waiting() : null);
    if (taken) return Promise.resolve(taken);
    // Resolves the button for this emoji, freshly opened; an error in words when the page won't show it.
    function openPicker() {
      var bubble = proveOpen().cid === cid && bubbleFor(cid, react.source_message_id);
      if (!bubble) return Promise.reject(walkError("that text isn't on screen in Google Messages"));
      // A picker closed earlier can still be on the page while the window is covered, and it acts on the text it was
      // opened from. So one that was there before the press counts only when Bento had opened it from this same text.
      function pickers() { return Array.prototype.slice.call(document.querySelectorAll("button[data-e2e-message-reaction]")); }
      var old = pickers();
      return pressOnBubble(bubble, "[data-e2e-message-reactions-menu]", function () {
        var fresh = pickers().filter(function (b) { return old.indexOf(b) < 0; });
        return fresh.length ? fresh : null;
      }).then(function (fresh) {
        var shown = fresh || pickers().filter(function (b) {
          return lastPicker.on === react.source_message_id && lastPicker.buttons.indexOf(b) >= 0;
        });
        if (!shown.length) throw walkError("Google Messages didn't show its reactions for that text");
        if (openConvId() !== cid) throw walkError("another conversation came on screen in Google Messages");
        lastPicker = { on: react.source_message_id, buttons: shown };
        // The heart may carry a variation selector that the page or Bento leaves off.
        var bare = function (emoji) { return String(emoji || "").replace(/\ufe0f/g, ""); };
        var button = shown.filter(function (b) {
          return bare(attr(b, "data-e2e-message-reaction")) === bare(react.emoji);
        })[0];
        if (!button) throw walkError("Google Messages' reaction picker didn't offer that emoji");
        return button;
      });
    }
    function isHis(button) { return attr(button, "aria-pressed") === "true"; }
    applying++;
    return (proveOpen().cid === cid ? Promise.resolve("found") : huntRow(cid, function () { return !!inHisHands(IDLE_MS); })).then(function (how) {
      if (how === "stopped") throw Object.assign(walkError("Held"), { held: waiting() });
      if (how === "unsure") throw Object.assign(walkError("Held"), { held: heldFor(LIST_NOT_SEARCHED) });
      if (how === "end") throw walkError(BENTO_MSG_UNLISTED);
      return proveOpen().cid === cid ? undefined : openConv(cid);
    }).then(openPicker).then(function (button) {
      if (isHis(button) === want) return { ok: true, retry: false, error: "" };
      button.click();
      return wait(MESSAGES_SETTLE_MS).then(openPicker).then(function (after) {
        return isHis(after) === want ? { ok: true, retry: false, error: "" }
          : no("Google Messages didn't keep the reaction");
      });
    }).catch(function (err) {
      return err.held || no(err.code === "RowNotDrawn" ? "the conversation list keeps moving in Google Messages"
        : err.code || "Google Messages didn't respond as expected");
    }).finally(function () {
      pressEscape();
      putListBack();
      applying--;
    });
  }

  // Scott asked Bento to show him this conversation here. His own open, so an unread one is opened too. One the list
  // hasn't drawn is looked for, until he uses the tab himself. Answers true, or why not in words.
  function showConv(cid) {
    lastTouch = Date.now(); // he is here now: the walk and the queue keep off the tab
    function open() {
      var row = rowFor(cid);
      if (!row) return "the conversation list keeps moving in Google Messages";
      row.click();
      markOpened("");
      return true;
    }
    if (rowFor(cid)) return Promise.resolve(open());
    return waitFor(function () { return !tabTaken(); }, SEND_CONFIRM_MS).then(function (free) {
      if (!free) return "Google Messages was busy with something else";
      var hands = handsOn;
      applying++;
      return huntRow(cid, function () { return handsOn !== hands; }).then(function (how) {
        lastTouch = Date.now();
        if (how === "found") {
          huntedFrom = null; // the list stays where he can see it
          return open();
        }
        if (how !== "stopped") putListBack();
        huntedFrom = null;
        return how === "stopped" ? "you started using Google Messages" : how === "end" ? BENTO_MSG_UNLISTED : LIST_NOT_SEARCHED;
      }).finally(function () { applying--; });
    });
  }

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_SHOW_MESSAGES") return undefined;
    showConv(message.conversation).catch(function (err) {
      void err;
      return "Google Messages didn't respond as expected";
    }).then(sendResponse);
    return true;
  });

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_REACT_MESSAGES") return undefined;
    reactTo(message.react || {}).then(sendResponse);
    return true; // answers once the reaction is confirmed or refused
  });

  // The one enabled, visible Send button's viewport centre, in CSS pixels, for the background's trusted click
  // (a2877), or null if it isn't there. The same button checks() counts; ready() has just proven there is one.
  function sendButtonPoint() {
    var button = Array.prototype.filter.call(document.querySelectorAll("button[data-e2e-send-text-button]"), function (b) {
      return !b.disabled && b.offsetParent !== null;
    })[0];
    if (!button || typeof button.getBoundingClientRect !== "function") return null;
    var r = button.getBoundingClientRect();
    if (!r || !r.width || !r.height) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  // Resolves {ok, error}: ok once the words sit in the right conversation's box, with the Send button's point for
  // the background to click, and from then on awaitPress reports what became of them. Anything short of that takes
  // Bento's words out again, and he is told why.
  function prepareText(draft) {
    var cid = /^messages:/.test(draft.thread_id || "") ? draft.thread_id.slice("messages:".length) : "";
    // A new text addressed by phone number goes only where the page shows that very number (a2911). One to a number with
    // no conversation in Bento carries it in its thread id too, and its conversation is known once it is open.
    var number = draft.kind === "compose" ? bentoMsgPhoneE164(draft.to) : "";
    var starting = /^new:/.test(cid);
    // The number Google Messages last listed this conversation under, "" when it was a name.
    var listedNumber = number || bentoMsgPhoneE164(draft.conversation_name);
    var misaddressed = starting && (!number || cid !== "new:" + number.slice(1));
    if (starting) cid = "";
    var body = String(draft.body || "").trim();
    var quoted = String(draft.reply_to_message_id || "").replace(/^messages:/, "");
    var placed = ""; // what the box held once Bento's words were in it
    var quoting = false; // whether the quote on screen is one Bento opened
    function no(error) { return { ok: false, error: error + "; not sent" }; }

    function rightChat() {
      if (!cid || openConvId() !== cid || (number && numberDoubt(number))) return false;
      // A conversation just started may not be in the list, which is all that proveOpen would add.
      return (!!number && !rowFor(cid)) || proveOpen().cid === cid;
    }

    // Each part on its own, so a miss can be told apart. A disabled Send is the page's own sign that it hasn't
    // taken the words in.
    function checks() {
      return {
        rightPerson: rightChat(), wordsMatch: letters(text(composerEl())) === letters(body),
        buttons: Array.prototype.filter.call(document.querySelectorAll("button[data-e2e-send-text-button]"), function (b) {
          return !b.disabled && b.offsetParent !== null;
        }).length,
        quoteRight: !!q(document, CLOSE_REPLY_SEL) === !!quoted
      };
    }

    function ready() {
      var now = checks();
      return now.rightPerson && now.wordsMatch && now.quoteRight && now.buttons === 1;
    }

    // The very text is in the box from an earlier try.
    function already() {
      placed = text(composerEl());
      quoting = !!quoted;
      return { ok: true, error: "" };
    }

    // Put the words in the box: by the page's own paste, or typed if that left it empty. Never both, and never into a
    // box that isn't this conversation's own, still empty, at that very moment. The paste runs in the page's world, so
    // it is told what to look for and checks that itself.
    function fillBox(box) {
      var label = attr(box, "aria-label");
      function sameBox() {
        return rightChat() && composerEl() === box && attr(box, "aria-label") === label;
      }
      if (!sameBox() || text(box)) return Promise.resolve(false);
      var before = handsOn;
      return chrome.runtime.sendMessage({ type: "BENTO_TYPE_MESSAGES", words: body, conversation: cid, label: label }).catch(function (err) {
        void err; // the worker went away: look at the box instead
        return false;
      }).then(function (pasted) {
        return waitFor(function () { return text(box); }, SEND_TAKEN_MS).then(function (there) {
          var typed = !there && sameBox() && takeFocus(box) && document.execCommand("insertText", false, body) !== false;
          // Words that aren't exactly the ones asked for are Bento's only when it has just put them there and he hasn't
          // touched a key since: some may be his, and what is Bento's gets erased when this goes wrong.
          var now = text(composerEl());
          if (letters(now) === letters(body) || ((pasted || typed) && handsOn === before && sameBox())) placed = now;
          else if (pasted && openConvId() !== cid) leftWords[cid] = text(box) || body;
          return waitFor(ready, SEND_TAKEN_MS);
        });
      });
    }

    // He began typing in the open conversation while Bento looked: leaving it now would put his next words in another.
    function keepOff() {
      if (inHisHands(0) === "Draft") throw refusal("there's an unsent text typed in Google Messages");
    }

    // Open the conversation he answers, wherever it is now: in the list, in Google Messages' Archived box, which it
    // leaves as it would for any answer, or gone from both, when its number starts it again. That one is held to the
    // same read-back as a number he typed (a2916).
    function reach() {
      return huntRow(cid, function () { return inHisHands(0) === "Draft"; }).then(function (how) {
        keepOff();
        if (how === "found") return openConv(cid);
        return unarchive(cid, draft.conversation_name, draft.conversation_snippet, true).then(function (back) {
          keepOff();
          if (back.ok) return openConv(cid);
          if (!listedNumber) {
            throw refusal(how === "unsure" ? LIST_NOT_SEARCHED : back.retry ? "Google Messages' Archived list couldn't be searched"
              : BENTO_MSG_UNLISTED + ", and Bento doesn't know its phone number. Type the number in Compose instead");
          }
          if (quoted) throw refusal(BENTO_MSG_UNLISTED + ", so the text you quoted can't be quoted there");
          number = listedNumber;
          putListBack();
          return startWith();
        });
      });
    }

    function startWith() {
      return openNumber(number).then(function (opened) {
        cid = opened;
        return clearLeftWords(cid);
      });
    }

    function fill() {
      if (!rightChat()) {
        return no((number && NUMBER_REFUSALS[numberDoubt(number)]) || "couldn't confirm the right conversation was open");
      }
      if (!composerEl()) return no("Google Messages has no message box for this conversation");
      if (ready()) return already(); // kept there by the page
      if (inHisHands(0)) return no("there's an unsent text typed in Google Messages");
      quoting = !!quoted;
      return (quoted ? quoteBubble(cid, quoted) : Promise.resolve(true)).then(function (shown) {
        if (!shown) return no("couldn't quote that text in Google Messages");
        return fillBox(composerEl()).then(function (there) {
          var stood = checks(); // no words, no names
          chrome.runtime.sendMessage({ type: "BENTO_DIAG", diag: {
            type: "messages-prepare", ready: !!there, rightPerson: stood.rightPerson, wordsMatch: stood.wordsMatch,
            buttons: stood.buttons, quoteRight: stood.quoteRight, hidden: document.hidden, host: location.host
          } }, function () { void chrome.runtime.lastError; });
          if (there) return { ok: true, error: "" };
          return no(stood.rightPerson ? "Google Messages didn't take the text" : "couldn't confirm the right conversation was open");
        });
      });
    }

    if (misaddressed) return Promise.resolve(no("the phone number in To isn't a full one, or isn't the one Bento checked"));
    if ((!cid && !starting) || !body) return Promise.resolve(no("nothing to send, or no conversation to send it to"));
    if (awaitingSend) return Promise.resolve(no("another text is still waiting for you to press Send in Google Messages"));
    awaitingSend = true;
    // He asked for this just now, from Bento, so a recent touch here doesn't hold it up; his own words here do.
    // The history walk ends early for it; one that takes longer than this holds the text for another try.
    return waitFor(function () { return !tabTaken(); }, SEND_CONFIRM_MS).then(function (free) {
      if (!free) return tabTaken() || heldFor("Google Messages was busy with something else");
      clearLeftWords(proveOpen().cid);
      if (starting && !numberDoubt(number)) cid = openConvId(); // on screen already, perhaps from an earlier try
      if (ready()) return already();
      var busy = busyWith(0);
      if (busy) return no(busy === "Draft" ? "there's an unsent text typed in Google Messages" : "Google Messages was busy with something else");
      applying++; // holds the history walk off this tab
      var there = rightChat() ? Promise.resolve()
        : starting ? startWith() : reach();
      return there.then(fill).finally(function () { applying--; });
    }).then(function (reply) {
      if (reply.ok) {
        reply.send = sendButtonPoint(); // where the background clicks Send: the box is ready and the button enabled
        awaitPress(draft.id, draft.turn, cid, body, placed, quoting);
      }
      return reply;
    }).catch(function (err) {
      return no(err.words || (err.code === "RowNotDrawn" ? "the conversation list keeps moving in Google Messages"
        : "Google Messages didn't respond as expected"));
    }).then(function (reply) {
      if (reply.ok) return reply;
      putListBack();
      awaitingSend = false; // whatever went wrong, the next text gets its turn
      takeBack(cid, placed, quoting);
      return reply;
    });
  }

  // The words are in the box and the background is about to click Send (a2877; a stuck click falls back to his own
  // press). Watch, touching nothing, and tell Bento once: sent, when the text shows up in the conversation; otherwise
  // why not, with Bento's words taken back out of the box. ``maybe_sent`` goes along whenever it may have gone out:
  // only the words still sitting there untouched prove it didn't.
  // ``turn`` is the send's own, kept from the prepare, so the server can tell this late report from a newer try.
  function awaitPress(id, turn, cid, body, placed, quoting) {
    function drawn() { return Array.prototype.slice.call(document.querySelectorAll("mws-message-wrapper")); }
    var known = drawn().map(function (w) { return attr(w, "msg-id"); });
    var until = Date.now() + SEND_WAIT_MS;
    var emptied = 0; // when the words left the box

    // {sent} or {why} once it is settled, null while there is something to wait for.
    function verdict() {
      if (openConvId() !== cid) return { why: "you left that conversation before Bento saw it go out" };
      var typed = letters(text(composerEl()));
      if (!emptied && !typed) emptied = Date.now();
      // His texts with these words, newer than every bubble there before. Reading stops at the newest of those, so an
      // old "ok" drawn by scrolling up is never taken for this one.
      var fresh = drawn().reverse();
      fresh = fresh.slice(0, fresh.findIndex(function (w) { return known.indexOf(attr(w, "msg-id")) >= 0; }) >>> 0);
      var out = fresh.filter(function (w) {
        return typed !== letters(body) && attr(w, "is-outgoing") === "true" && letters(bubbleWords(w)) === letters(body);
      });
      // Proof is one under its real id. Under the page's placeholder it is still on its way, however slow the phone.
      if (out.some(function (w) { return !bentoMsgIsPlaceholderId(attr(w, "msg-id")); })) return { sent: true };
      var late = Date.now() > until;
      if (out.length) return late ? { why: "Google Messages was still sending it" } : null;
      if (!emptied && typed !== letters(body)) return { why: "you changed the text in Google Messages" };
      if (emptied && Date.now() - emptied > SEND_CONFIRM_MS) return { why: "it left the message box but didn't show up in the conversation" };
      return late ? { why: "it was still waiting for you to press Send in Google Messages" } : null;
    }

    function look() {
      if (!Bento.alive()) return; // the server says so itself, in time
      var end;
      try { end = verdict(); } catch (err) {
        void err;
        end = { why: "Bento lost sight of it in Google Messages" };
      }
      if (!end) {
        wait(MESSAGES_SETTLE_MS).then(look);
        return;
      }
      awaitingSend = false;
      putListBack();
      var outcome = { type: "BENTO_TEXT_OUTCOME", id: id, ok: !!end.sent, error: "" };
      if (!end.sent) {
        var untouched = takeBack(cid, placed, quoting) && !emptied && openConvId() === cid;
        outcome.error = end.why + (untouched ? "; not sent" : CHECK_FIRST);
        if (!untouched) outcome.maybe_sent = true;
      }
      if (Number.isInteger(turn)) outcome.turn = turn; // only when the server handed one out
      chrome.runtime.sendMessage(outcome, function () { void chrome.runtime.lastError; });
    }
    look();
  }

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_PREPARE_MESSAGES") return undefined;
    prepareText(message.draft || {}).then(sendResponse);
    return true; // answers once the words are in the box, or can't be
  });
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    hash: bentoMsgHash,
    convIdFromHref: bentoMsgConvIdFromHref,
    labelLine: bentoMsgLabelLine,
    parseWhen: bentoMsgParseWhen,
    parseAbsWhen: bentoMsgParseAbsWhen,
    parseAge: bentoMsgParseAge,
    tsOf: bentoMsgTs,
    ariaWhen: bentoMsgAriaWhen,
    ariaSender: bentoMsgAriaSender,
    ariaOutgoing: bentoMsgAriaOutgoing,
    reactors: bentoMsgReactors,
    isTimeLabel: bentoMsgIsTimeLabel,
    isSelfConversation: bentoMsgIsSelfConversation,
    removalFloor: bentoMsgRemovalFloor,
    removalPass: bentoMsgRemovalPass,
    scrapeDiag: bentoMsgScrapeDiag,
    firstLineOf: bentoMsgFirstLineOf,
    toSnippet: bentoMsgToSnippet,
    listRow: bentoMsgListRow,
    messageRow: bentoMsgMessageRow,
    collect: bentoMsgCollect,
    mediaId: bentoMsgMediaId,
    mediaLabel: bentoMsgMediaLabel,
    fileBytes: bentoMsgFileBytes,
    notReadyResults: bentoMsgNotReadyResults,
    actionKind: bentoMsgActionKind,
    driveDecision: bentoMsgDriveDecision,
    probeDiag: bentoMsgProbeDiag,
    applyResult: bentoMsgApplyResult,
    paneNote: bentoMsgPaneNote,
    provenConv: bentoMsgProvenConv,
    phoneE164: bentoMsgPhoneE164,
    numberDoubt: bentoMsgNumberDoubt,
    walkHistory: bentoMsgWalkHistory,
    places: bentoMsgPlaces,
    MESSAGES_ACCOUNT: MESSAGES_ACCOUNT,
    MESSAGES_SEARCH_MAX: MESSAGES_SEARCH_MAX
  };
}
