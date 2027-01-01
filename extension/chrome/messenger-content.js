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
//                       name    = the row's aria-label WHOLE (the conversation title; never comma-split,
//                                 which truncated group names), else its first non-time dir="auto" span
//                       snippet = the dir="auto" span holding the preview -- the name span and the time
//                                 span are excluded (bentoMsgrPickText), not "the last span" which was
//                                 the name+time and gave "Full Name: 1w"
//                       unread  = aria-label contains "unread", or [data-testid*="unread"]
//                       group   = 2+ avatar <img> in the row (a group thread stacks faces)
//                       time    = the row's <abbr>/<time>, else a dir="auto" span that reads as a bare
//                                 age ("1w") -- Messenger renders the list age as a plain span, not <abbr>
//   open conversation : [role="main"] [role="row"]  (one row per message)
//                       text    = the dir="auto" span holding the message text -- the per-message
//                                 timestamp span and the sender-name span are excluded (bentoMsgrPickText);
//                                 reading the timestamp span AS the body made phantom "3m"/"9m" messages
//                       self    = the row aligns to the end / aria-label names the sender as you
//                                 ("You sent"/"You:"); best-effort, see scrapeOpen
//                       time    = an <abbr>/<time>, else a bare-age dir="auto" span (TEXT only; parsed
//                                 best-effort by parseWhen/parseAge)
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

// Messenger's own UI chrome that the row walk can mistake for a conversation name -- the "Chats"
// section heading sat above the list and was stored as a sender with no body (a2795 live). A row whose
// name is one of these is page furniture, not a conversation, and is dropped. Lower-cased for compare.
var MESSENGER_UI_CHROME = { chats: true };
function bentoMsgrIsUiChrome(name) {
  // Drop a "· 1 unread" (or "· 3 messages") badge the header carries, then compare the bare label.
  var n = (name || "").replace(/\s+/g, " ").trim().toLowerCase().replace(/\s*·.*$/, "").trim();
  return !!MESSENGER_UI_CHROME[n];
}

function bentoMsgrToSnippet(body) {
  var one = (body || "").replace(/\s+/g, " ").trim();
  return one.length > MESSENGER_SNIPPET_LEN ? one.slice(0, MESSENGER_SNIPPET_LEN) : one;
}

// Messenger's search-results page labels each conversation hit with a COUNT of the matches inside it -- "3 matched
// messages", "1 matched message" -- drawn where a Chats-list row shows the latest message's preview. That count is
// NOT a message: stored as one it surfaces a conversation whose latest line reads "N matched messages" (a2967, seen
// live: 33 such rows, 9 of them in the inbox, when another tab left Messenger on its search page while Bento scraped).
// Recognise it so neither the scrape nor the phrase-search path ever stores it as message text. Pure; matches the bare
// count line only (optionally comma-grouped thousands), case-insensitively.
function bentoMsgrIsSearchSummary(text) {
  return /^\s*\d[\d,]*\s+matched messages?\s*$/i.test(text || "");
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


// A short, stable, COLON-FREE hash. source_message_id must carry no colon: the server's
// set_inbox_truth splits an id at its first colon to match message_id, so a colon would misalign it.
function bentoMsgrHash(s) {
  var h = 5381;
  var str = String(s || "");
  for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// A stable, COLON-FREE media id for the Nth image of a message, keyed on the message id + position (not the
// blob: URL the app remints each render), so a re-scrape yields the same id and the server's INSERT-OR-IGNORE
// keeps one copy. Mirrors messages-content's bentoMsgMediaId; shared "P" prefix, same media table (a2795).
function bentoMsgrMediaId(sourceMessageId, index) {
  return "P" + bentoMsgrHash(String(sourceMessageId || "") + "#" + String(index));
}

// The conversation id out of a Messenger "/t/<id>" or "/e2ee/t/<id>" href (or path). "" when absent.
// Messenger threads are keyed on this id (a numeric thread id or a vanity username).
function bentoMsgrConvIdFromHref(href) {
  var m = (href || "").match(/\/t\/([^/?#]+)/);
  return m ? m[1] : "";
}

// Whether a Messenger href is an end-to-end-encrypted conversation: its path is "/e2ee/t/<id>" (or
// "/e2ee/requests/t/<id>") rather than "/t/<id>". Messenger takes a spam REPORT only on an e2ee chat,
// so this flag gates the report action and the web's grey-out. "" or a plain /t/ href reads as false.
function bentoMsgrHrefIsE2ee(href) {
  return (href || "").indexOf("/e2ee/") !== -1;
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
  // A BARE weekday word only ("Mon".."Wednesday") -- never "Monday 3:00 PM", whose clock the caller
  // (bentoMsgrParseAriaTime) peels off first; matching the prefix here would drop the time to midnight.
  var wd = /^[a-z]+$/i.test(t) && t.length <= 9 ? days.indexOf(t.slice(0, 3).toLowerCase()) : -1;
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

/**
 * A COMPACT relative-age label ("1w"/"5d"/"22h"/"1h"/"2m"/"1y") resolved to epoch SECONDS as of
 * ``nowDate``, or null. Messenger's list renders the time only as such an age and exposes no machine
 * timestamp, so without this every row ordered at the scrape moment. The instant is ROUNDED to the
 * label's coarseness the way bentoMsgrRemovalFloor rounds (minutes/hours to the top of the unit,
 * days/weeks/years to local midnight), so it is stable across the window the label is shown. Units:
 * m=minutes, h=hours, d=days, w=weeks, y=years; Messenger shows an absolute date beyond that, which
 * bentoMsgrParseWhen handles. null for empty, "now", a spelled-out "2 min ago", or anything else.
 * NEVER feeds a message id (the age drifts); only row.ts, so an age ticking over keeps the id stable
 * (no false resurrection) while its ordering position updates. ``nowDate`` is injectable for tests.
 */
function bentoMsgrParseAge(s, nowDate) {
  var t = (s || "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!t) return null;
  var m = t.match(/^(\d+)\s*([mhdwy])$/); // compact "<n><unit>", nothing else (so "2 min ago" is out)
  if (!m) return null;
  var n = parseInt(m[1], 10);
  var unit = m[2];
  var d = new Date((nowDate || new Date()).getTime());
  if (unit === "m") {
    d.setMinutes(d.getMinutes() - n, 0, 0); // back n minutes, floored to the whole minute
  } else if (unit === "h") {
    d.setHours(d.getHours() - n, 0, 0, 0); // back n hours, floored to the top of the hour
  } else if (unit === "d") {
    d.setDate(d.getDate() - n);
    d.setHours(0, 0, 0, 0); // back n local days, floored to local midnight (DST-safe like the floor)
  } else if (unit === "w") {
    d.setDate(d.getDate() - n * 7);
    d.setHours(0, 0, 0, 0); // back n weeks, floored to local midnight
  } else {
    d.setFullYear(d.getFullYear() - n);
    d.setHours(0, 0, 0, 0); // back n years, floored to local midnight
  }
  return Math.floor(d.getTime() / 1000);
}

// A row's ts: the parsed ABSOLUTE time (open-thread bubbles, "2:47 PM"/"Dec 25") when present, else the
// parsed compact relative AGE (list rows, "1w"/"5d"). null when neither parses. The one place both time
// shapes become a ts, so list rows order by their age and thread bubbles by their exact time (a2795).
function bentoMsgrTs(whenText, nowDate) {
  var abs = bentoMsgrParseWhen(whenText || "", nowDate);
  var ts = abs !== null ? abs : bentoMsgrParseAge(whenText || "", nowDate);
  // Never yield epoch 0 (or earlier): Messenger stamps its e2ee system notice with the epoch-zero date
  // ("Wed Dec 31 7:00 PM", "57 years ago"), which must never become a stored timestamp (a2795 QE).
  return ts !== null && ts > 0 ? ts : null;
}

// Parse a Messenger article's accessible label, "At <time>, <sender>: <text>", into {timeText, sender,
// text}, or null. The open thread exposes each bubble's time, sender and text in this one label (a2795
// live DOM map). An older message's time carries a full date whose OWN commas ("At June 8, YYYY, 1:31
// PM, Name: …") would fool a naive "At (.+?), (.+?): " split, so the primary parse ANCHORS on the
// meridiem: the time runs to the first " AM"/" PM", then ", " ends it and ": " ends the sender; the text
// (may span newlines) is the rest. A meridiem-less weekday label falls back to the first ": "/last ", "
// split. "You" marks Scott's own; newlines in the text are preserved (only spaces/tabs collapse). Pure.
function bentoMsgrParseAriaLabel(label) {
  var s = (label || "").replace(/\r/g, "").replace(/[ \t]+/g, " ").trim();
  if (s.indexOf("At ") !== 0) return null;
  var m = s.match(/^At (.+? [AP]M), (.+?): ([\s\S]*)$/);
  if (m) {
    var mSender = m[2].trim();
    if (!mSender) return null;
    return { timeText: m[1].trim(), sender: mSender, text: m[3].trim() };
  }
  // Fallback: a time with no meridiem (24h locale) or a bare weekday. First ": " ends the head, last
  // ", " splits time from sender.
  var body = s.slice(3);
  var ci = body.indexOf(": ");
  if (ci < 0) return null;
  var head = body.slice(0, ci);
  var li = head.lastIndexOf(", ");
  if (li < 0) return null;
  var sender = head.slice(li + 2).trim();
  if (!sender) return null;
  return { timeText: head.slice(0, li).trim(), sender: sender, text: body.slice(ci + 2).trim() };
}

// The open thread's header-control aria-label names the conversation AND says whether it is a group:
// "Conversation titled <group name>" for a group, "Conversation information about <contact>" for a 1:1
// DM (Prime's live DOM, a2795). Returns {group, name}, or null for any other label. This is the one
// reliable conversation-level group signal: the per-message h4 heading fires in DMs too, and counting
// distinct senders misses a group in which only one other person has spoken in the drawn window. Pure.
function bentoMsgrParseConvHeader(label) {
  var s = (label || "").replace(/\s+/g, " ").trim();
  var titled = "Conversation titled ";
  var about = "Conversation information about ";
  if (s.indexOf(titled) === 0) {
    var gn = bentoMsgrSanitizeNameList(s.slice(titled.length));
    return gn ? { group: true, name: gn } : null; // a named group
  }
  if (s.indexOf(about) === 0) {
    var raw = s.slice(about.length).trim();
    // An UNNAMED group uses the SAME "information about" prefix as a 1:1 DM, but names MULTIPLE members
    // (comma-separated: "Ira, Kim, Dana, …"); a 1:1 names one person. So a comma in the "about" name is
    // the group signal that the prefix alone misses -- the a2795 QE "group badged DM" bug. The stand-in
    // "a participant" (Messenger's label for a member it won't name) is stripped from the stored name.
    var isGroup = raw.indexOf(",") >= 0;
    var dn = bentoMsgrSanitizeNameList(raw);
    return dn ? { group: isGroup, name: dn } : null;
  }
  return null;
}

// Messenger's stand-in label for a member whose real name it won't surface (and the sender it stamps on
// system notices like the e2ee "messages are secured" line). It is NOT a real person, so it must never be
// stored as a sender or shown in a participant list (a2795 QE). Case-insensitive.
function bentoMsgrIsPlaceholderName(name) {
  return /^\s*a participant\s*$/i.test(name || "");
}

// A comma-separated conversation/member name with the "a participant" stand-in tokens dropped and blanks
// squeezed, so a group title or participant line never carries it. A single plain name passes through. Pure.
function bentoMsgrSanitizeNameList(name) {
  return (name || "")
    .split(",")
    .map(function (part) { return part.trim(); })
    .filter(function (part) { return part && !bentoMsgrIsPlaceholderName(part); })
    .join(", ")
    .trim();
}

// A link that carries aria-current + a thread id but is NOT a conversation's sidebar row: Messenger's left-rail
// nav (Chats/Marketplace/Requests/Archive) and community thread links all embed a /t/<id> and mark themselves
// current (a2795 Sev1, from Scott's live DOM). Exclude a focus_target query and the marketplace/requests/
// archived/community path segments; the "Chats" aria-label and the role=gridcell test are applied at the DOM read.
function bentoMsgrHrefIsNavTrap(href) {
  var h = String(href || "");
  return /[?&]focus_target=/.test(h) || /\/(marketplace|requests|archived)\//.test(h) || /\/c\/[^/]+\/t\//.test(h);
}

// Whether an anchor is a real chat-LIST row and not a left-rail decoy (a2795 C04): a /t/ or /e2ee/t/ link
// that is not a nav trap, not the "Chats" rail link, and sits inside a role=gridcell. The traps carry a
// conversation's id but live OUTSIDE the gridcell, and while that chat is open they come earlier in the DOM,
// so without this the open chat's row collapsed onto a trap (no [role=row]) and every row action on it held.
// ``inGridcell`` is the DOM read (a.closest('[role="gridcell"]')); the rest is pure.
function bentoMsgrIsChatListAnchor(href, ariaLabel, inGridcell) {
  var h = String(href || "");
  if (h.indexOf("/t/") === -1 || bentoMsgrHrefIsNavTrap(h)) return false;
  if (/^\s*chats\s*$/i.test(String(ariaLabel || ""))) return false;
  return !!inGridcell;
}

// The conversation name the message log says it is showing: "Messages in conversation with <Name>" (1:1) or
// "...titled <Name>" (group). The log is pane content, so this is the pane-rendered proof of identity; "" when
// the label is not a conversation-log label.
function bentoMsgrLogName(label) {
  var m = /messages in conversation (?:with|titled) (.+)$/i.exec(String(label || "").replace(/\s+/g, " ").trim());
  return m ? m[1].trim() : "";
}

// Prove which conversation the RENDERED pane shows, from the DOM -- NEVER the URL. On a chat switch the URL leads
// the pane, so a harvest in that window reads the PREVIOUS chat's bubbles; stamping them with the URL's thread is
// how self-chat messages landed under a group (a2795 Sev1). ``facts`` (from the live DOM): currentCid (the active
// sidebar row's conversation id -- the gridcell link marked current, nav traps excluded), rowName (that row's
// leading name) and logName (the message log's own conversation name). Proven only when the log and the active row
// name the SAME conversation. The match is EXACT normalized equality -- so "Ann" never proves "Anna" (finding
// r5090524136) -- except a sidebar row visibly truncated with an ellipsis may match the full log name by prefix.
// Otherwise the pane is mid-switch -- return "" so the caller harvests nothing.
function bentoMsgrProveOpenThread(facts) {
  var f = facts || {};
  var cid = f.currentCid || "";
  if (!cid || !f.rowName || !f.logName) return "";
  var log = String(f.logName).replace(/\s+/g, " ").trim().toLowerCase();
  var rawRow = String(f.rowName).replace(/\s+/g, " ").trim();
  var truncated = /(?:…|\.\.\.)$/.test(rawRow);
  var row = rawRow.replace(/(?:…|\.\.\.)$/, "").trim().toLowerCase();
  if (!log || !row) return "";
  if (log === row) return cid;
  // An unnamed group is its member list, which the row joins with commas ("Ann, Bob, Cy") and the log ends with
  // "and" ("Ann, Bob and Cy") (live DOM, a2795). The same names in the same order are still required.
  if (row.indexOf(", ") !== -1 && log.replace(/,? and (?!.* and )/, ", ") === row) return cid;
  return truncated && log.indexOf(row) === 0 ? cid : "";
}

// Does a conversation-list element mark the chat UNREAD? Messenger's "Unread message:" label is a leaf DIV inside
// a SPAN whose own text is "Unread message: <preview>", so the old exact-span match never fired (a2795). Accept a
// LEAF element (no child elements) whose trimmed text is exactly "Unread message:", or a SPAN whose text starts
// with it. ``tag`` lowercased, ``t`` the trimmed text, ``isLeaf`` whether the element has no child elements. Pure.
function bentoMsgrIsUnreadLabel(tag, t, isLeaf) {
  if (!t) return false;
  if (isLeaf && t === "Unread message:") return true;
  return tag === "span" && t.indexOf("Unread message:") === 0;
}

// Text as written, less what Messenger's editor changes on its own: it re-spaces words and sprinkles zero-width
// marks, and an emoji may gain or lose its variation mark. Equal here means the same words, nothing more. Pure.
function bentoMsgrWords(s) {
  return String(s || "").normalize("NFC").replace(/[\u200B-\u200D\uFEFF\uFE0F]/g, "").replace(/\s+/g, "");
}

// Whether a bubble says what ``body`` does. Messenger draws *bold* without its marks, and an emoticon such as :) as
// some emoji; everything else has to match. Pure.
function bentoMsgrSameMessage(bubble, body) {
  if (bentoMsgrWords(bubble) === bentoMsgrWords(body)) return true;
  function plain(s) { return bentoMsgrWords(s).replace(/[*_~`]/g, ""); }
  var wanted = String(body || "").split(/\s+/).map(function (word) {
    var literal = plain(word).replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
    return /^[:;=<]\S{1,3}$/.test(word) ? "(?:\\p{Extended_Pictographic}|" + literal + ")" : literal;
  }).join("");
  return !!wanted && new RegExp("^" + wanted + "$", "u").test(plain(bubble));
}

// A day label ("Mon"/"Monday", "Dec 20", "Dec 20, YYYY", "12/20/26") to epoch SECONDS, or null. Extends
// bentoMsgrParseWhen with the "Mon D, YYYY" form the thread uses for older messages. Pure.
var BENTO_MSGR_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
function bentoMsgrParseDay(s, nowDate) {
  var t = (s || "").replace(/,/g, " ").replace(/\s+/g, " ").trim(); // "Dec 20, YYYY" -> "Dec 20 YYYY"
  var mdy = t.match(/^([A-Za-z]{3,})\s+(\d{1,2})\s+(\d{4})$/); // "Mon D YYYY"
  if (mdy) {
    var mi = BENTO_MSGR_MONTHS.indexOf(mdy[1].slice(0, 3).toLowerCase());
    if (mi >= 0) {
      var d = new Date(parseInt(mdy[3], 10), mi, parseInt(mdy[2], 10));
      return isNaN(d.getTime()) ? null : Math.floor(d.getTime() / 1000);
    }
  }
  return bentoMsgrParseWhen(t, nowDate); // "Dec 20", weekday (first 3 letters), "12/20/26", clock
}

// The aria-label time to epoch SECONDS: a bare clock/date/weekday/age, else a "<day> <clock>" combined
// form ("Monday 3:00 PM", "Dec 20, YYYY 3:00 PM") -- the day sets the date, the clock the time of day.
// null when unrecognised. Pure; ``nowDate`` injectable.
function bentoMsgrParseAriaTime(s, nowDate) {
  var t = (s || "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  // Honor a trailing CLOCK first. A bare clock ("10:00 PM") is today at that time; a "<day> <clock>"
  // ("Monday 3:00 PM", "Dec D, YYYY, 2:15 PM") sets the day from the day-part and the time from the
  // clock. This MUST precede bentoMsgrTs: its weekday/date branches match "Monday 3:00 PM" by its prefix
  // and drop the clock, collapsing every dated message to local midnight (a2795).
  var clk = t.match(/^(.*?)(\d{1,2}:\d{2}\s*(?:AM|PM)?)$/i);
  if (clk) {
    var clockTs = bentoMsgrParseWhen(clk[2].trim(), nowDate);
    if (clockTs !== null) {
      var dayPart = clk[1].replace(/,\s*$/, "").trim(); // "Dec D, YYYY," -> "Dec D, YYYY"
      if (!dayPart) return clockTs > 0 ? clockTs : null; // bare clock -> today at that time
      var dayEpoch = bentoMsgrParseDay(dayPart, nowDate);
      if (dayEpoch === null) return clockTs > 0 ? clockTs : null; // unparseable day -> keep the clock (today)
      var dd = new Date(dayEpoch * 1000);
      var cc = new Date(clockTs * 1000);
      dd.setHours(cc.getHours(), cc.getMinutes(), 0, 0);
      var out = Math.floor(dd.getTime() / 1000);
      return out > 0 ? out : null; // never an epoch-0 (or earlier) time -- a2795 system-notice guard
    }
  }
  // No clock in the label: a bare day/weekday/date/age.
  return bentoMsgrTs(t, nowDate);
}

// Whether a string is ONLY a time or relative-age label -- an absolute time, a weekday/date, or a
// compact age -- and so is NEVER message content. Messenger renders a per-message timestamp and a list
// age as their own text spans; reading one AS the body produced the phantom "3m"/"9m" messages and the
// "Full Name: 1w" snippets (a2795). Used to skip those spans and to reject an age-only message row.
function bentoMsgrIsTimeLabel(s, nowDate) {
  var t = (s || "").replace(/\s+/g, " ").trim();
  if (!t) return false;
  if (/^(now|just now)$/i.test(t)) return true;
  return bentoMsgrParseAge(t, nowDate) !== null || bentoMsgrParseWhen(t, nowDate) !== null;
}

// The real message/preview TEXT from a row's dir="auto" span texts. Messenger renders the conversation
// name and a timestamp as their OWN dir="auto" spans alongside the text, so the last-span / first-span
// guesses picked up "1w" or "Full Name: 1w" instead of the message (a2795 bugs 2 and 5). This keeps the
// LAST span that, after stripping a leading conversation name and a trailing time/age token, still holds
// text that is not itself a bare time label. "" when no span qualifies (the caller then falls back to
// the name for a title and stores no bogus snippet/body). Pure; ``nowDate`` injectable for tests.
function bentoMsgrPickText(spanTexts, name, whenText, nowDate) {
  var nm = (name || "").replace(/\s+/g, " ").trim();
  var age = (whenText || "").replace(/\s+/g, " ").trim();
  var sep = /^[\s:·,–—\-]+|[\s:·,–—\-]+$/g; // leading/trailing separators left after a strip
  var best = "";
  var list = Array.isArray(spanTexts) ? spanTexts : [];
  for (var i = 0; i < list.length; i++) {
    var p = (list[i] || "").replace(/\s+/g, " ").trim();
    if (!p) continue;
    if (nm && p.indexOf(nm) === 0) p = p.slice(nm.length); // drop a leading conversation name
    if (age && p.length >= age.length && p.slice(p.length - age.length) === age) {
      p = p.slice(0, p.length - age.length); // drop a trailing time/age token
    }
    p = p.replace(sep, "").trim();
    if (!p || bentoMsgrIsTimeLabel(p, nowDate)) continue; // only a name/time remained -> not text
    best = p;
  }
  return best;
}

// A conversation name cleaned for storage: the accessible label with a trailing time/age token stripped,
// NEVER comma-split. The old read took the first comma segment, which truncated group names to their
// first member ("TRIPS", "Alex,") -- a2795 bug 3. The whole label is the conversation title (a group's
// full member list or its name); only a trailing "… 1w"/"… 2:47 PM" tag is removed. Pure.
function bentoMsgrCleanName(label, whenText) {
  var s = (label || "").replace(/\s+/g, " ").trim();
  var age = (whenText || "").replace(/\s+/g, " ").trim();
  if (age && s.length > age.length && s.slice(s.length - age.length) === age) {
    s = s.slice(0, s.length - age.length).replace(/[\s:·,–—\-]+$/, "").trim();
  }
  return s;
}

// A subject/title that is never a bare time label: the first non-blank line of the text (whitespace
// collapsed, length-capped), or the conversation name when that line is empty or is itself an age/time
// ("— 9m" leaked into the title before -- a2795). Pure.
function bentoMsgrSubjectOf(textLine, name, nowDate) {
  var subj = "";
  var lines = (textLine || "").split("\n");
  for (var i = 0; i < lines.length; i++) {
    var ln = lines[i].replace(/\s+/g, " ").trim();
    if (ln) {
      subj = ln.length > MESSENGER_SNIPPET_LEN ? ln.slice(0, MESSENGER_SNIPPET_LEN) : ln;
      break;
    }
  }
  if (!subj || bentoMsgrIsTimeLabel(subj, nowDate)) return name || "";
  return subj;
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
 * @param {Object} [d.bubbles]      open-thread bubble counts {seen,text,timed,skippedNoText,skippedTimeOnly}
 * @param {Object} [d.probe]        structural selector counts {label:count} -> probe<Label> keys (counts only)
 * @param {number} d.open           1 when a conversation is open, else 0
 * @param {string} d.host           location.host of the scraped tab
 * @param {Date} [d.now]            injectable "now" for the coarse floor age; defaults to new Date()
 * @returns {Object} the payload: {type:"messenger-scrape", conversations, rows, unread, failures,
 *   open, host} PLUS the removal outcome -- when the pass fired, removalFired:true and
 *   removalFloorAgeDays (the floor's age in WHOLE DAYS, floored at 0, never the floor's exact epoch);
 *   when it stood down, a single camelCase boolean key naming why (removalSkipPinned /
 *   removalSkipTruncated / removalSkipTopNotDrawn / removalSkipEmpty / removalSkipNoTime) -- PLUS, when a
 *   conversation is open, the counts-only open-thread read: bubblesSeen (articles), bubblesWithMid (how
 *   many carried a data-message-id), bubblesText (articles that yielded real message text), bubblesTimed
 *   (of those, how many got a parsed timestamp), bubblesDistinctSenders (distinct non-"You" senders, the
 *   group signal), and bubblesSkippedNoText / bubblesSkippedTimeOnly (skips by reason). These are the
 *   numbers that show whether the article read matches the live page (a2795) -- content-free: never a
 *   name or any message text.
 *   Scalars and key names are what /api/diag logs verbatim.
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
  var b = o.bubbles;
  if (b) {
    diag.bubblesSeen = b.seen || 0;
    diag.bubblesWithMid = b.withMid || 0;
    diag.bubblesText = b.text || 0;
    diag.bubblesTimed = b.timed || 0;
    diag.bubblesDistinctSenders = b.distinctSenders || 0;
    diag.bubblesGroup = b.group || 0;
    diag.bubblesHeader = b.header || 0;
    diag.bubblesSynthList = b.synthList || 0;
    diag.bubblesSkippedNoText = b.skippedNoText || 0;
    diag.bubblesSkippedTimeOnly = b.skippedTimeOnly || 0;
  }
  // Structural probe counts ride through as numeric keys (probeMain, probeRow, …): /api/diag prints key
  // names and numbers verbatim, so each candidate selector's match count is visible, still content-free.
  var p = o.probe;
  if (p) {
    for (var k in p) {
      if (Object.prototype.hasOwnProperty.call(p, k)) diag["probe" + k.charAt(0).toUpperCase() + k.slice(1)] = p[k];
    }
  }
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
  // A bubble with no data-message-id (a just-sent, still-settling render) gets a FALLBACK id, marked with a
  // "_~" sentinel after the cid (bentoMsgrHash is base36 and a cid is numeric/vanity, so neither contains "~").
  // The server uses that marker to collapse only a true pending/sent twin -- never two real-id bubbles, so two
  // genuine identical messages in the same minute both survive (batch 14).
  var idMark = f.idFallback ? "_~" : "_";
  var row = {
    source: "messenger",
    source_message_id: f.prefix + cid + idMark + bentoMsgrHash(f.idSeed),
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
  // A full bubble read carries its reactions authoritatively -- even "" (no badge) -- and flags the read, so
  // the server can clear a reaction Scott took off; a summary row only sends a non-empty value and never
  // reactions_read, so it can't blank a stored reaction (batch 11).
  if (f.reactions_read) { row.reactions = f.reactions || ""; row.reactions_read = true; }
  else if (f.reactions) { row.reactions = f.reactions; } // JSON "[{emoji,count}]" harvested from the bubble's badge
  if (f.media && f.media.length) row.media = f.media; // a video, voice clip, file or shared link
  if (f.supersedes) row.supersedes = f.supersedes; // the id this same bubble had while it was still sending
  if (f.reply_to) row.reply_to = f.reply_to; // the quoted message this bubble replies to (Messenger)
  if (f.request) row.request = f.request; // 'request'/'spam' for a message-request row; '' (omitted) otherwise
  if (f.e2ee) row.e2ee = true; // an /e2ee/t/ conversation; omitted (falsey) for a plain /t/ chat
  // A pre-parsed ts (the open thread parses the "At <time>, …" label, incl. "Monday 3:00 PM" forms
  // bentoMsgrTs alone misses) wins; otherwise parse the raw displayed time best-effort here.
  var ts = (f.ts !== null && f.ts !== undefined) ? f.ts : bentoMsgrTs(f.whenText || "", nowDate);
  if (ts !== null && ts !== undefined) row.ts = ts;
  return row;
}

// A conversation's LIST row -- its latest rendered state, ONE row per conversation. The id is the
// conversation id (from /t/<id> or /e2ee/t/<id>) and nothing else, so re-scraping the same conversation
// updates this row in place rather than minting a new one. The displayed time lives ONLY in ts_utc; it
// never seeds the id, so a label like "Yesterday" or a weekday that resolves to a different absolute day
// as days pass can no longer mint a new id and resurrect a conversation archived in Bento (a2795).
function bentoMsgrListRow(f, nowDate) {
  // Sanitise the name at the builder too (not only in the DOM read): never store a name truncated to one
  // group member, and strip a trailing age tag -- a2795 bug 3. cleanName is idempotent on an already-clean name.
  var name = bentoMsgrSanitizeNameList(bentoMsgrCleanName(f.name || "", f.whenText)); // drop "a participant"
  if (bentoMsgrIsUiChrome(name)) return null; // the "Chats" heading etc. is page chrome, not a conversation
  var snippet = bentoMsgrToSnippet(f.snippet || "");
  // A search-results row shows "N matched messages" here, not a message -- never store that count as the text (a2967).
  // The conversation still comes back (the phrase-search path wants the hit surfaced, minus the bogus line); the scrape
  // drops the row outright below, so this only ever blanks the text of a genuine search hit.
  if (bentoMsgrIsSearchSummary(snippet)) snippet = "";
  // A "You: …" preview is a line Scott sent: mark it his own (self), like an outgoing bubble, and strip
  // the prefix from the stored text.
  var own = bentoMsgrIsOwnPreview(snippet);
  var shown = own ? bentoMsgrStripYouPrefix(snippet) : snippet;
  return bentoMsgrRow({
    cid: f.cid || "",
    prefix: "L",
    idSeed: f.cid || "", // ONE row per conversation: the id is the conversation id, nothing else
    from_name: own ? "me" : name,
    from_address: own ? "self" : "", // an incoming preview has no reliable sender; the open scrape marks self
    // Carry the conversation/header name on the to-line so the server can title an unopened thread with
    // it (the thread view takes the title from this to_line, falling back to the preview line).
    to: name,
    subject: bentoMsgrSubjectOf(shown, name, nowDate),
    group: f.group,
    whenText: f.whenText,
    ts: f.ts, // honoured when provided (the synthesized open-conversation row passes the newest bubble's)
    snippet: shown,
    body_text: shown,
    // As Messenger labels it, on his own last line too: that is a chat he marked unread. The server ignores it on
    // a line that has only just been sent (rule 1, a2795).
    unread: !!f.unread,
    request: f.request || "", // '' ordinary, 'request'/'spam' for a message-request row
    e2ee: !!f.e2ee // true for an /e2ee/t/ conversation (gates the spam-report action)
  }, nowDate);
}

// Classify the Messenger Requests grid's active tab ([role=tab][aria-selected=true]) into the request
// class a row under it should carry: 'spam' for the Spam tab, 'request' for "You may know", '' for any
// other/unknown tab (so an unrecognised tab never misfiles a conversation). Pure, for node tests.
function bentoMsgrRequestClass(tabLabel) {
  var label = (tabLabel || "").toLowerCase();
  if (label.indexOf("spam") !== -1) return "spam";
  if (label.indexOf("you may know") !== -1 || label.indexOf("request") !== -1) return "request";
  return "";
}

// A row whose preview is a group SYSTEM line ("<name> left the group") is group activity, never a message
// request -- Messenger surfaces these in a group's own feed, not as someone asking to reach you. Skip it so a
// stray group row in the Requests grid is not misfiled as a request (a2795 M22, Prime live-QE). Pure.
function bentoMsgrIsLeftGroupRow(snippet) {
  return /\bleft the group\b/i.test(snippet || "");
}

// One message in the OPEN conversation. Null for an empty body (image-only messages are out of
// scope). The sender comes from the bubble's own accessible label ("At <time>, <sender>: <text>"), so a
// GROUP message is attributed to the member who sent it, not the group's name (a2795): ``f.sender`` is
// that name, "You" marks Scott's own send. The subject/title stays the CONVERSATION name (``f.convName``)
// so every bubble files under the one thread. ``f.ts`` is the pre-parsed epoch from the label's time
// (handles the "Monday 3:00 PM" forms bentoMsgrTs alone does not); omit it to fall back to ``whenText``.
function bentoMsgrMessageRow(f, nowDate) {
  var body = f.body || "";
  if (!body) return null;
  // A bubble whose whole body is a time/age label is NOT a message: it is the per-message timestamp the
  // old span-read mistook for text, which (because the label drifts) minted a fresh row every scrape --
  // the phantom "3m"/"9m" messages (a2795 bug 5). Reject it so only real text ever becomes a row.
  if (bentoMsgrIsTimeLabel(body, nowDate)) return null;
  var sender = (f.sender || "").trim();
  var outgoing = f.outgoing || sender === "You";
  return bentoMsgrRow({
    cid: f.cid || "",
    prefix: "M",
    // The bubble's own id when Messenger has rendered it; else a STABLE seed from body + ts, not the drawn
    // position -- a just-sent bubble has no id until the send settles, and keying on the drifting index minted
    // a second row (the pending/sent twin) as the thread grew (batch 13). idFallback marks the id so the
    // server collapses only a true pending/sent twin, never two real-id bubbles (batch 14).
    idFallback: !f.rawId,
    idSeed: f.rawId
      ? f.rawId
      : (body + "\x1f" + (f.ts !== null && f.ts !== undefined ? String(f.ts) : String(f.index || 0))),
    from_name: outgoing ? "me" : (sender || f.convName || ""),
    // Unlike the list preview (which has no reliable sender), an OPEN-thread bubble parses its sender from the
    // bubble's own accessible label, so an incoming bubble carries that sender as its identity rather than a
    // blank from_address -- a2795: incoming bubbles must name who sent them (the member in a group, the other
    // party in a 1:1), never arrive sender-less. "self" still marks Scott's own send.
    from_address: outgoing ? "self" : (sender || f.convName || ""),
    // Carry the conversation/header name on EVERY bubble's to-line (both directions), so the server can
    // title the thread with it and never has to guess a group's name from a member list (a2795).
    to: f.convName || "",
    subject: bentoMsgrSubjectOf(body, f.convName || bentoMsgrToSnippet(body), nowDate),
    group: f.group,
    whenText: f.whenText,
    ts: f.ts,
    snippet: bentoMsgrToSnippet(body),
    body_text: body,
    reactions: f.reactions || "",
    media: f.media,
    supersedes: outgoing ? bentoMsgrSupersededId(f.cid || "", f.rawId) : "",
    reactions_read: true, // an open-thread bubble read the reaction area, so "" authoritatively clears it
    reply_to: f.reply_to || ""
  }, nowDate);
}

// One single-match row of Messenger's search results: an old message with its text and age. It gets an id of its own
// kind ("S"), never the chat's list row ("L"), which stands for the chat's LATEST line and holds its inbox place: an
// old hit stored as that took archived chats back to the inbox (a2979). The row names no sender but Scott himself.
// Null without text or a time that can be read, as an undated old message would sort as the newest. Pure.
function bentoMsgrHitRow(f, nowDate) {
  var text = bentoMsgrToSnippet(f.snippet || "");
  var name = bentoMsgrSanitizeNameList(bentoMsgrCleanName(f.name || "", f.whenText));
  var ts = bentoMsgrTs(f.whenText || "", nowDate);
  // "Message hidden" is what Messenger draws in place of some matches; it is nobody's words.
  if (!f.cid || !text || bentoMsgrIsSearchSummary(text) || /^message hidden$/i.test(text) || ts === null || ts === undefined) return null;
  var own = bentoMsgrIsOwnPreview(text);
  var shown = own ? bentoMsgrStripYouPrefix(text) : text;
  return bentoMsgrRow({
    cid: f.cid, prefix: "S", idSeed: shown, // the drawn age drifts, so it is no part of the id
    from_name: own ? "me" : name, from_address: own ? "self" : "", to: name,
    subject: bentoMsgrSubjectOf(shown, name, nowDate),
    group: f.group, whenText: f.whenText, ts: ts, snippet: shown, body_text: shown, e2ee: !!f.e2ee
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

// Bounded upward walk of the open thread's VIRTUALIZED log (a2802): scrolling to the top loads older
// bubbles but recycles the newest out, so the article count never grows -- progress is read from
// scrollHeight and env.harvest() ingests the visible window on EVERY step (keyed by data-message-id
// server-side), not once at the end. Stops at the true top (scrollHeight flat for several steps), once
// older than ``opts.floorEpoch``, after ``opts.maxSteps``, or the moment Scott returns; always restores
// the scroll. All DOM/timing behind ``env`` for unit testing. Counts-only {steps, harvested, restored}.
function bentoMsgrWalkBack(env, opts) {
  opts = opts || {};
  var maxSteps = opts.maxSteps || 20;
  var floorEpoch = opts.floorEpoch === undefined ? null : opts.floorEpoch;
  return Promise.resolve().then(function () {
    if (!env.hasContainer() || env.focused()) {
      return { steps: 0, harvested: 0, restored: false };
    }
    var startTop = env.scrollTop();
    var steps = 0, harvested = 0, flat = 0;
    env.harvest(); // the window as it is now, before any scroll
    harvested++;
    function finish() {
      env.restore(startTop); // put the view back exactly where Scott left it
      return { steps: steps, harvested: harvested, restored: true };
    }
    function step() {
      // Stop at the floor: the oldest visible message is older than the window we care to walk.
      var oldest = floorEpoch === null ? null : env.oldestEpoch();
      var pastFloor = oldest !== null && oldest !== undefined && oldest < floorEpoch;
      // ``env.superseded`` is the backfill generation guard: a newer pass makes an older one's walk stop at
      // once, so two passes can never both be scrolling the log (a2795 M22).
      if (steps >= maxSteps || env.focused() || pastFloor || (env.superseded && env.superseded())) return finish();
      var before = env.scrollHeight();
      env.scrollUp(); // ask Messenger to prepend the next older page
      return env.settle().then(function () {
        steps++;
        env.harvest(); // harvest the now-visible (recycled) window every step, never once at the end
        harvested++;
        flat = env.scrollHeight() <= before ? flat + 1 : 0;
        if (flat >= 4) return finish(); // scrollHeight flat for several steps -> true top of history
        return step();
      });
    }
    return step();
  });
}

// Bounded walk of the VIRTUALIZED chat list, enumerating EVERY conversation (Scott has hundreds, but only
// ~21 rows render at once -- the rest load as the list scrolls and the top ones recycle out). Scrolls the
// last rendered row into view each step (env.scrollDown), harvesting the visible rows into an ordered,
// de-duped {cid, unread} set, until ``staleMax`` consecutive steps reveal NO new conversation (the bottom),
// or ``maxSteps``. It does NOT watch scrollHeight: a virtualized list recycles rows and its scrollHeight
// barely moves, so the old "stopped growing" guard quit after three steps and never passed the first screen
// (a2795 QE B05). Runs only while Scott is away and restores the list's scroll. env.visibleConvs() returns
// the rows in the DOM now (folder rows already excluded); harvest() ingests them. Returns {convs, steps, restored}.
function bentoMsgrListWalk(env, maxSteps, staleMax) {
  var max = maxSteps || 20;
  var stop = staleMax || 6; // consecutive no-new-conversation steps that mean the list's bottom is reached
  return Promise.resolve().then(function () {
    if (!env.hasContainer() || env.focused()) return { convs: [], steps: 0, restored: false, complete: false };
    var startTop = env.scrollTop();
    var seen = Object.create(null);
    var convs = [];
    var steps = 0, stale = 0;
    function absorb() {
      var vis = env.visibleConvs() || [];
      var added = 0;
      for (var i = 0; i < vis.length; i++) {
        var c = vis[i];
        if (c && c.cid && !seen[c.cid]) { seen[c.cid] = true; convs.push(c); added++; }
      }
      return added;
    }
    // ``complete`` is true ONLY when the walk reached the list's bottom on its own (``stop`` no-new steps),
    // not when it hit the step cap or Scott came back. The authoritative inbox sweep (a2795 A01) trusts the
    // catalog only then, so a half-walk can never drop live threads from the inbox.
    function finish(complete) {
      env.restore(startTop);
      return { convs: convs, steps: steps, restored: true, complete: !!complete };
    }
    function step() {
      if (env.focused()) return finish(false);
      if (steps >= max || (env.superseded && env.superseded())) return finish(false); // a newer pass took over
      env.scrollDown();
      return env.settle().then(function () {
        steps++;
        env.harvest();
        stale = absorb() > 0 ? 0 : stale + 1;
        if (stale >= stop) return finish(true); // revealed nothing new for ``stop`` steps -> bottom reached
        return step();
      });
    }
    function begin() {
      env.harvest();
      absorb();
      return step();
    }
    // Start at the newest row so the drawn set is a top-contiguous prefix of the recency-ordered list: then
    // every conversation NOT drawn is older than the oldest drawn row, which is what makes the walk's removal
    // floor trustworthy (a2884). Settle once so the top window renders before the first harvest. Guarded, so a
    // fake env without toTop (the unit tests) walks from wherever it starts, unchanged.
    if (env.toTop) { env.toTop(); return env.settle().then(begin); }
    return begin();
  });
}

// Bounded backfill of the conversation list so threads Scott never opened still get their real messages,
// not just the one-line preview. Enumerates the whole (virtualized) list newest-first, then opens each
// conversation -- skipping UNREAD ones, since opening a chat marks it read and only Scott may do that --
// so the scrape plus a walk-back pass ingest its bubbles, then returns to where he was. Runs ONLY while
// he is away and stops the instant he returns; the one and only thing it clicks is a conversation row.
// All DOM/timing behind ``env`` for unit testing. Counts-only {opened, skippedUnread, restored}.
function bentoMsgrBackfill(env, maxConvs) {
  var max = maxConvs || 25;
  // Optional counts-only phase beacon so a backfill that wedges live can be localised to a phase without
  // reading any conversation (a2795 M22 live hang): 1 enumerate, 2 enumerated, 3 opening, 4 walking,
  // 5 restore start, 6 restore resolved. The last phase the server sees before the tab goes quiet is where it
  // stuck -- a 5 with no 6 is a restore hang; a 4 with no 5 is a walk hang. No-op when env omits it.
  function phase(code, n) { if (env.phase) env.phase(code, n || 0); }
  return Promise.resolve().then(function () {
    if (env.focused()) return { opened: 0, skippedUnread: 0, restored: false };
    var startCid = env.currentCid(); // where Scott was, to return him there
    phase(1, 0);
    return Promise.resolve(env.enumerate()).then(function (convs) {
      convs = convs || [];
      phase(2, convs.length);
      var opened = 0, skippedUnread = 0, i = 0;
      function finish() {
        phase(5, opened); // restore start
        return Promise.resolve(env.restore(startCid)).then(function (restored) {
          phase(6, opened); // restore resolved -- a 5 without a 6 means restore itself hung
          return { opened: opened, skippedUnread: skippedUnread, restored: !!restored };
        });
      }
      function step() {
        // ``env.superseded`` is the generation guard: if a newer pass has started (the watchdog freed the lease
        // and a tick began another sweep), this older one stops here so the two never open conversations at once.
        if (i >= convs.length || opened >= max || env.focused() || (env.superseded && env.superseded())) return finish();
        var c = convs[i++];
        if (!c || !c.cid) return step();
        if (c.unread) { skippedUnread++; return step(); } // opening marks read -> never touch unread
        if (env.done(c.cid)) return step();
        phase(3, i);
        return Promise.resolve(env.openConv(c.cid)).then(function (ok) {
          if (!ok) return step(); // the row wouldn't open: skip it, try the next
          opened++;
          env.markDone(c.cid);
          phase(4, i);
          return Promise.resolve(env.walkBack()).then(function () { return step(); });
        });
      }
      return step();
    });
  });
}

// The Messenger row-menu control for a write action: ``label`` the menu item must match (so a verb never actuates
// the wrong control), an optional ``exclude``, a numeric diag ``code``, and the follow-up dialog buttons a real
// (non-dry) action must click: ``confirm`` for one ("Delete chat", live DOM), ``steps`` for a sequence. ``already``
// is the item shown in its place when the chat is in the wanted state, so there is nothing to do. null when Messenger
// has no control for the verb. dry-run stops at the menu item, so a destructive or outbound click only ever
// fires for real. Pure: the regexes ARE the safety.
function bentoMsgrActionControl(action) {
  // No ``already`` here on purpose: an archive is done ONLY after "Archive chat" is found and clicked. Giving it an
  // ``already`` let openRowMenu report done with NO click whenever it read an "Unarchive chat" menu -- including a
  // stale or wrong-row menu -- which false-reported archives as done without touching Messenger (a2884, Prime live).
  // The archived state is read instead by awaitArchived, with its own "Unarchive chat" probe, only AFTER a click.
  if (action === "archive") return { label: /^\s*archive chat\s*$/i, exclude: /unarchive/i, code: 0 };
  // One item that toggles: "Mark as read" on an unread chat, "Mark as unread" on a read one (live DOM).
  if (action === "unread") return { label: /^\s*mark as unread\s*$/i, exclude: null, code: 1, already: /^\s*mark as read\s*$/i };
  if (action === "read") return { label: /^\s*mark as read\s*$/i, exclude: null, code: 7, already: /^\s*mark as unread\s*$/i };
  // Unarchive ("Move to Inbox", code 6): an archived chat has NO Chats-list row, so it's driven by
  // driveUnarchive from the /archived/ list's row menu, not driveRowAction. The live item is exactly
  // "Unarchive chat"; exclude guards the regex off the menu's only other item, "Delete chat".
  if (action === "unarchive") return { label: /^\s*unarchive chat\s*$/i, exclude: /delete/i, code: 6 };
  // Mute ("Mute notifications") opens a TWO-step dialog (a2795 M21, live DOM): step 1 "Mute conversation"
  // (keep the pre-checked "Mute message notifications") -> Next; step 2 "Mute message notifications" -> pick
  // "Until I turn it back on" (over the pre-checked "For 15 minutes") -> Mute. So it stays muted until Scott
  // unmutes. dry-run stops at the "Mute notifications" menu item and never opens the dialog. Unmute is the same
  // item toggled to "Unmute notifications" and takes no dialog.
  if (action === "mute") {
    return {
      label: /^\s*mute\b/i, exclude: /unmute/i, code: 2, already: /^\s*unmute\b/i,
      steps: [/^\s*next\s*$/i, /^\s*until i turn it back on\s*$/i, /^\s*mute\s*$/i],
    };
  }
  if (action === "unmute") return { label: /^\s*unmute\b/i, exclude: null, code: 3, already: /^\s*mute\b/i };
  if (action === "delete") return { label: /^\s*delete chat\s*$/i, exclude: null, code: 4, confirm: /^\s*delete( chat)?\s*$/i };
  // Spam is a REPORT, offered only on an end-to-end-encrypted chat (the server refuses it on any other
  // thread, so this control is only ever handed an e2ee conversation). Its live flow walks three dialogs:
  // "Other" (reason), then "Spam", then the "Submit"/"Report" confirmation, which is ``submit``: only Messenger's own
  // word after that one is a report (a2923). dry-run stops at the "Report" menu item, so the chain is never sent to
  // Messenger until Scott runs it live with Prime watching.
  if (action === "spam") {
    return { label: /^\s*report\b/i, exclude: /unreport/i, code: 5, steps: [/^\s*other\b/i, /^\s*spam\b/i], submit: /^\s*(submit|report)\b/i };
  }
  return null;
}

// Whether ``words``, from a dialog or a notice that came up once a report was submitted, say Messenger has it. What
// Messenger shows there has not been seen live, so any of the usual ways to put it counts, and none that also says it
// went wrong, or is only about to happen (a2923).
function bentoMsgrReportTaken(words) {
  var said = String(words || "").replace(/\u2019/g, "'");
  if (/\b(couldn't|could not|can't|cannot|unable|wasn't|weren't|not (sent|submitted|received)|try again|went wrong|failed|error)\b/i.test(said)
    || /\b(will|to) be (sent|submitted|received|reported)\b/i.test(said)) return false;
  return /\b(thanks|thank you)\b/i.test(said) || /\breport(ed)?\b.*\b(sent|submitted|received)\b/i.test(said)
    || /\b(sent|submitted|received)\b.*\b(report|review)\b/i.test(said) || /\byou('ve| have)? reported\b/i.test(said);
}

// The six quick reactions Messenger's "Messages reactions" menu offers, in the order they render. Each is
// matched by the inner <img alt> of its menu item (the items carry no aria-label). The heart is the BARE
// U+2764 with NO variation selector-16 -- the live alt has no VS16, so an emoji sent to react with must be
// one of exactly these strings or it will never match an item.
var MESSENGER_REACTIONS = ["❤", "😆", "😮", "😢", "😡", "👍"];

// The display names an inline reaction label exposes for ``emoji``, read-only (a2878 reactor capture). Messenger
// renders a reactor's name right on the badge/pill aria-label/title -- "Pat Lee reacted with 👍", or a group
// summary "Pat Lee, Sam Ng reacted with 👍", or "👍 reaction from Pat Lee" -- so the names are there without ever
// opening the Reactions sheet (which we NEVER do). Only a label that itself names THIS emoji contributes, so a
// second reaction's reactors never bleed onto the first. Names are split on comma/"and"/"&", the "a participant"
// stand-in is dropped, blanks squeezed, order preserved and de-duplicated. "" count/"1 reaction" pills carry no
// name and yield nothing. Pure, for node tests.
function bentoMsgrReactorNames(emoji, labels) {
  var names = [];
  function add(chunk) {
    String(chunk || "").split(/\s*(?:,|\band\b|&)\s*/i).forEach(function (part) {
      // Drop any of the six reaction glyphs and surrounding punctuation that rode along with the name text.
      var name = part;
      for (var i = 0; i < MESSENGER_REACTIONS.length; i++) name = name.split(MESSENGER_REACTIONS[i]).join(" ");
      name = name.replace(/[❤️]/g, " ").replace(/\s+/g, " ").trim();
      if (name && !bentoMsgrIsPlaceholderName(name) && names.indexOf(name) === -1) names.push(name);
    });
  }
  (labels || []).forEach(function (raw) {
    var label = String(raw || "");
    if (label.indexOf(emoji) === -1) return; // only a label naming THIS emoji lends its names to it
    var m = /^([\s\S]*?)\breacted with\b/i.exec(label); // "<names> reacted with <emoji>"
    if (m && m[1].trim()) { add(m[1]); return; }
    m = /\breactions?\s+from\b([\s\S]*)$/i.exec(label); // "<emoji> reaction from <names>"
    if (m) { add(m[1]); return; }
  });
  return names;
}

// Parse a Messenger reaction badge's accessible text into the stored reactions JSON ("[{emoji,count,reactors?}]").
// Message reactions are drawn from the six quick reactions, so scan for those exact emoji rather than a
// general emoji regex -- robust, and no false positive from a body that merely contains an emoji. The inline
// badge does not reliably expose a per-emoji count, so each defaults to 1 (the reader shows a count only when
// >1). ``labels`` (the per-node aria-label/title strings the read gathered) lets each reaction also carry the
// reactor display names the inline DOM already exposes (a2878), omitting ``reactors`` when none are named. The
// emoji text stays in the returned string, so the react-verify path's indexOf still finds it. "" when the badge
// names no known reaction (a2795 live-QE #18). Pure.
function bentoMsgrParseReactions(raw, labels) {
  var s = String(raw || "");
  // MESSENGER_REACTIONS has no repeats, so filtering it yields the distinct reactions present, in the known
  // order -- each defaulted to count 1 (the inline badge has no reliable per-emoji count).
  var found = MESSENGER_REACTIONS
    .filter(function (e) { return s.indexOf(e) !== -1; })
    .map(function (e) {
      var obj = { emoji: e, count: 1 };
      var reactors = bentoMsgrReactorNames(e, labels);
      if (reactors.length) obj.reactors = reactors;
      return obj;
    });
  return found.length ? JSON.stringify(found) : "";
}

// --- Who reacted (a2898) -----------------------------------------------------------------------------
// The inline badge carries counts alone; Messenger names who reacted ONLY in the Reactions dialog the badge
// opens (a group chat's stored reactions are {emoji,count} with no names). These pure helpers read that dialog
// and fold the names back into the SAME reactions JSON the harvest already stores -- shape [{emoji,count}] with
// an extra reactors:[names] where known, which the server and the web panel already carry for Slack and Gmail.
// bentoMsgrReadReactorDialog maps Messenger's OWN dialog DOM from the codebase's aria-label conventions, not a
// live read (no messenger.com egress on this seat): it is the one isolated place to adjust, and a wrong guess
// yields {} (no names), never a bad capture.

// A reactions JSON ("[{emoji,count}]") parsed to an array, or [] for "" or anything malformed. Pure.
function bentoMsgrSafeReactions(reactionsJson) {
  if (!reactionsJson) return [];
  try {
    var v = JSON.parse(reactionsJson);
    return Array.isArray(v) ? v.filter(function (r) { return r && r.emoji; }) : [];
  } catch (e) { void e; return []; }
}

// A stable, order- and count-free signature of a reactions JSON's emoji set, so a capture knows when a message's
// reactions changed and its cached reactor names went stale. "" for none. Pure.
function bentoMsgrReactionSig(reactionsJson) {
  return bentoMsgrSafeReactions(reactionsJson).map(function (r) { return r.emoji; }).sort().join("|");
}

// The open Reactions dialog as { "<emoji>": ["Name", ...] } keyed by the six known quick reactions, each name
// once and in first-seen order, or {} when it names nobody. The live dialog has no list or row
// roles: under its "All N" / per-emoji tabs, each person is a plain block holding an avatar (<svg><image>), a
// 28px <img alt="<emoji>"> for their reaction, their name, and a hint -- "Click to view profile", or "Click to
// remove" on Scott's own reaction, which reads "You". So each known-emoji img climbs to the nearest ancestor that
// also holds an avatar (the tab headers' emoji imgs have none and are skipped), and that block's text leaves,
// minus counts and "Click to ..." hints, are the name. Older role=listitem/row shapes still read the same way.
// Reads only the passed element -- pure given it, node-testable with a fake dialog.
function bentoMsgrReactorRowName(row) {
  var leaves = row.querySelectorAll ? row.querySelectorAll("span, div") : [];
  var own = false;
  var name = "";
  for (var i = 0; i < leaves.length; i++) {
    if (leaves[i].children && leaves[i].children.length) continue;
    var t = String(leaves[i].textContent || "").replace(/\s+/g, " ").trim();
    if (!t) continue;
    if (/^click to remove\b/i.test(t)) { own = true; continue; }
    if (/^click to\b/i.test(t) || /^\d+$/.test(t)) continue;
    if (!name) name = t;
  }
  if (!leaves.length) name = String(row.textContent || "").replace(/\s+/g, " ").trim();
  if (own) return "You";
  if (!name || /^\d+$/.test(name) || bentoMsgrIsPlaceholderName(name)) return "";
  return name.slice(0, 80);
}

function bentoMsgrReadReactorDialog(dialog) {
  var out = {};
  if (!dialog || !dialog.querySelectorAll) return out;
  var imgs = dialog.querySelectorAll("img[alt]");
  for (var i = 0; i < imgs.length; i++) {
    var emoji = ((imgs[i].getAttribute && imgs[i].getAttribute("alt")) || "").replace(/\uFE0F/g, ""); // "❤️" -> "❤"
    if (MESSENGER_REACTIONS.indexOf(emoji) === -1) continue; // an avatar or other img
    var row = imgs[i].parentElement;
    for (var k = 0; row && row !== dialog && k < 8; k++) {
      if (row.querySelector && row.querySelector("svg image, img:not([alt])")) break;
      row = row.parentElement;
    }
    if (!row || row === dialog || !(row.querySelector && row.querySelector("svg image, img:not([alt])"))) continue;
    var name = bentoMsgrReactorRowName(row);
    if (!name) continue;
    if (!out[emoji]) out[emoji] = [];
    if (out[emoji].indexOf(name) === -1) out[emoji].push(name);
  }
  return out;
}

// ``reactionsJson`` ("[{emoji,count}]") with a reactors:[names] folded into each entry from ``byEmoji``
// ({emoji:[names]}); an entry whose emoji has no names is left as {emoji,count}. Returns the re-serialized JSON,
// or the input unchanged when there is nothing to add. Pure.
function bentoMsgrAttachReactors(reactionsJson, byEmoji) {
  var list = bentoMsgrSafeReactions(reactionsJson);
  if (!list.length || !byEmoji) return reactionsJson || "";
  var changed = false;
  var out = list.map(function (r) {
    var names = byEmoji[r.emoji];
    if (names && names.length) { changed = true; return { emoji: r.emoji, count: r.count, reactors: names.slice() }; }
    return { emoji: r.emoji, count: r.count };
  });
  return changed ? JSON.stringify(out) : (reactionsJson || "");
}

// An encrypted chat names a bubble "<user>@msgr.<number>" and a plain one "mid.$...". For about 300ms after a
// send, though, the encrypted bubble carries only the bare "<number>" (live DOM, a2795 M19), and a harvest in
// that window stored the message under it. This is the source_message_id that harvest would have used for this
// now settled bubble, so the server can drop the stray copy; "" when its id never had such a form. Pure.
function bentoMsgrSupersededId(cid, mid) {
  var m = /^\d+@msgr\.(\d+)$/.exec(String(mid || ""));
  return cid && m ? "M" + cid + "_" + bentoMsgrHash(m[1]) : "";
}

// The attachment kinds by the word in the line Messenger writes for one ("One video attached"). A picture is not
// here: it renders as itself. "Rich content" is a shared link or a call.
var MSGR_MEDIA_KINDS = { "video": "video", "audio file": "audio", "voice message": "audio", "file": "file",
  "rich content attachment": "link" };

// A shared link's own address: Facebook's l.php redirect unwrapped, http(s) only, "" for anything else. Pure.
function bentoMsgrShareUrl(href) {
  try {
    var u = new URL(String(href || ""));
    if (/^l\.(facebook|messenger)\.com$/.test(u.hostname) && u.searchParams.get("u")) u = new URL(u.searchParams.get("u"));
    return /^https?:$/.test(u.protocol) ? u.href : "";
  } catch (e) { void e; return ""; }
}

// A call's entry in the thread, which Messenger words as the same "rich content attachment" as a share. It has a
// "Call again" button, and its own words name the call and its length ("Video call", "10 mins"). Else null.
function bentoMsgrReadCall(art) {
  if (!art || !art.querySelector || !art.querySelector('[role="button"][aria-label="Call again"]')) return null;
  var words = Array.prototype.filter.call(art.querySelectorAll("span, div"), function (n) { return !n.children.length; })
    .map(function (n) { return (n.textContent || "").trim(); });
  function first(re) { return words.filter(function (w) { return re.test(w); })[0] || ""; }
  var title = [first(/^[a-z ]*\bcall$/i), first(/^\d+ (sec|min|hour|hr)s?$/i)].filter(Boolean).join(" · ");
  return { kind: "call", url: "", title: title };
}

// What a bubble carries besides text, as [{kind, url, title}] or []. A file is titled by its name. Only a link share has
// a url: the card is the bubble's new-tab link, titled by its "Open attachment, <title>" label or, without one, its own words.
function bentoMsgrReadMedia(art, text) {
  var line = /^(?:an?|one|\d+)\s+(.+?)s?\s+attached\b/i.exec(String(text || "").trim());
  var kind = line && MSGR_MEDIA_KINDS[line[1].toLowerCase()];
  if (!kind) return [];
  if (kind !== "link") {
    var name = kind === "file" && /\sattached, named\s+([\s\S]+)$/i.exec(String(text)); // "One file attached, named plan.txt"
    return [{ kind: kind, url: "", title: name ? name[1].trim().slice(0, 300) : "" }];
  }
  var card = art && art.querySelector ? art.querySelector('a[role="link"][target="_blank"][href]') : null;
  var url = card ? bentoMsgrShareUrl(card.getAttribute("href")) : "";
  if (!url) return [bentoMsgrReadCall(art) || { kind: "link", url: "", title: "" }];
  var named = /^open attachment,\s*([\s\S]+)$/i.exec(card.getAttribute("aria-label") || "");
  var title = (named ? named[1] : card.textContent || "").replace(/\s+/g, " ").trim();
  return [{ kind: "link", url: url, title: title.slice(0, 300) }];
}

// Whether an OUTGOING Messenger bubble is still PENDING (sending) and must be SKIPPED this harvest: it has no
// stable id yet, is marked busy, or shows a "Sending" status (not yet sent/delivered/seen). A pending render
// carries a transient id and a ts that can fall in the previous minute, so storing it beside the bubble the
// NEXT harvest reads settled (real id, real ts) duplicated the one message -- skipping it until it settles
// fixes that at the source (a2795 batch 15). Only an outgoing bubble can be pending-outbound; an incoming one
// is never skipped. Pure, for node tests.
function bentoMsgrIsPending(outgoing, mid, ariaBusy, statusText) {
  if (!outgoing) return false;
  if (!mid) return true; // no stable id yet
  if (/^\d+$/.test(mid)) return true; // the bare number an encrypted send carries before its lasting id
  if (ariaBusy) return true; // aria-busy while the send is in flight
  return /\bsending\b/i.test(String(statusText || ""));
}

// The "Messages reactions" menu item for ``emoji`` -- the six quick reactions are [role=menuitemradio] with
// NO aria-label, each identified by its inner <img alt>. Returns {item, checked} or null. ``checked``
// (aria-checked="true") means Scott already reacted with this emoji, so clicking it would REMOVE the
// reaction: a "react" must NEVER click a checked item (that is an unreact). Pure, for node tests.
function bentoMsgrReactionItem(menu, emoji) {
  if (!menu || !menu.querySelectorAll || !emoji) return null;
  var items = menu.querySelectorAll('[role="menuitemradio"]');
  for (var i = 0; i < items.length; i++) {
    var img = items[i].querySelector && items[i].querySelector("img[alt]");
    if (img && img.getAttribute("alt") === emoji) {
      return { item: items[i], checked: items[i].getAttribute("aria-checked") === "true" };
    }
  }
  return null;
}

(function () {
  "use strict";

  // Pure-helper require under node (tests) skips all browser wiring.
  if (typeof window === "undefined") return;
  // Needs common.js. The flag names the Bento copy this script started under: a second injection into a
  // live page does nothing, and one after an extension reload (a new Bento) starts fresh.
  if (!window.Bento || window.__bentoMessengerStarted === window.Bento) return;
  window.__bentoMessengerStarted = window.Bento;

  var Bento = window.Bento;
  var q = Bento.q;
  var attr = Bento.attr;
  var text = Bento.text;
  var controlMatching = Bento.controlMatching;
  // Worker-paced delay (see common.js): NOT subject to the background tab's intensive timer throttling, so the
  // backfill poll loops below keep real-time pacing while the tab is hidden (a2795 M22). Falls back to a page
  // timer if common.js predates it, so a wait never hangs.
  var bgTick = Bento.bgTick || function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  function openConvId() {
    return bentoMsgrConvIdFromHref(location.pathname || "");
  }

  // The active conversation's sidebar row -- {cid, name} -- from the DOM, never location (a2795 Sev1). It is the
  // aria-current link to a /t/ or /e2ee/t/ thread that sits inside a role=gridcell (the chat-list row), with the
  // left-rail nav links that also carry aria-current + a thread id excluded (bentoMsgrHrefIsNavTrap, the "Chats"
  // label, and the gridcell test). {cid:"", name:""} when the page marks no conversation row current.
  function domActiveConvRow() {
    var anchors = document.querySelectorAll('a[aria-current="page"]');
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      var href = attr(a, "href") || "";
      if (href.indexOf("/t/") === -1 || bentoMsgrHrefIsNavTrap(href)) continue;
      if (/^\s*chats\s*$/i.test(attr(a, "aria-label") || "")) continue;
      var cell = a.closest ? a.closest('[role="gridcell"]') : null;
      if (!cell) continue; // a conversation row lives in a gridcell; the left-rail nav links do not
      return { cid: bentoMsgrConvIdFromHref(href), name: rowName(cell, a, whenText(cell)) };
    }
    return { cid: "", name: "" };
  }

  // The conversation the RENDERED pane is PROVEN to show, from the DOM alone (a2795 Sev1) -- "" when it cannot be
  // proven. The active sidebar row's conversation must match the name the message log says it is showing. Used
  // both to stamp harvested bubbles (scrapeOpen) and to gate a write (withOpenConversation) so a reply/react can
  // never land in the previous chat while the URL has already moved on.
  function provenOpenConvId() {
    var a = domActiveConvRow();
    var logEl = document.querySelector('[aria-label^="Messages in conversation "]');
    return bentoMsgrProveOpenThread({
      currentCid: a.cid,
      rowName: a.name,
      logName: bentoMsgrLogName(logEl ? attr(logEl, "aria-label") : ""),
    });
  }

  // The rendered time text nearest a scope: an <abbr> (Messenger's timestamp element) or a <time>,
  // else "". TEXT only -- Messenger exposes no machine-readable timestamp in the rendered list, so
  // time is parsed best-effort from the label (see bentoMsgrParseWhen).
  // Every dir="auto" span's text within a scope, trimmed, in document order. Messenger renders the name,
  // the preview/message text and the time as separate dir="auto" spans, so reading them all lets the pure
  // pickers tell text from the name and the timestamp (a2795) rather than guessing by position.
  // An emoji is an image whose alt text is the character. Without it every emoji-only line reads the same.
  function drawnText(node) {
    if (node.tagName === "IMG") return attr(node, "alt") || "";
    var kids = node.childNodes || [];
    return kids.length ? Array.prototype.map.call(kids, drawnText).join("") : node.textContent || "";
  }
  function spanTextsOf(scope) {
    var spans = scope && scope.querySelectorAll ? scope.querySelectorAll('[dir="auto"]') : [];
    return Array.prototype.map.call(spans, function (span) { return drawnText(span).trim(); });
  }

  // The rendered time text for a scope: an <abbr>/<time> element when present, else a dir="auto" span that
  // reads as a bare time/age label. Messenger's list often renders the age ("1w") as a plain span, not an
  // <abbr>, so the element-only read returned "" and the row never got a ts (a2795). TEXT only; parsed
  // best-effort (see bentoMsgrParseWhen / bentoMsgrParseAge). ``spans`` is the scope's dir="auto" texts.
  function whenText(scope, spans) {
    var t = text(q(scope, "abbr")) || text(q(scope, "time"));
    if (t) return t;
    var list = spans || spanTextsOf(scope);
    for (var i = list.length - 1; i >= 0; i--) {
      if (bentoMsgrIsTimeLabel(list[i])) return (list[i] || "").replace(/\s+/g, " ").trim();
    }
    return "";
  }

  // Every conversation-list LINK, as an array. The list is a grid of links to "/t/<id>"; anchoring on
  // the href is the one stable signal (class names churn). De-duped by conversation id so a link that
  // appears twice in the DOM (e.g. an aria duplicate) yields one row.
  // The chat-list row anchors, one per conversation: only anchors that pass bentoMsgrIsChatListAnchor (in a
  // role=gridcell, nav traps and the "Chats" rail excluded) -- the same scope as the identity proof. Without
  // the gridcell/trap filter, the cid de-dup collapsed an open chat onto its earlier nav trap (a2795 C04).
  // Messenger's search results take the chat list's place, and a single match is drawn exactly like a chat: name, text,
  // age. So while they are up there is no chat list to read (a2979).
  function listLinks() {
    return searchResultsShown() ? [] : chatRowLinks();
  }

  function chatRowLinks() {
    var anchors = document.querySelectorAll('a[href^="/t/"], a[href*="/e2ee/t/"]');
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      var href = attr(a, "href") || "";
      var inCell = !!(a.closest && a.closest('[role="gridcell"]'));
      if (!bentoMsgrIsChatListAnchor(href, attr(a, "aria-label"), inCell)) continue;
      var cid = bentoMsgrConvIdFromHref(href);
      if (!cid || seen[cid]) continue;
      seen[cid] = true;
      out.push(a);
    }
    return out;
  }

  // What the list column is actually showing at the moment of a read, for the inbox-truth ``view`` (a2985):
  // "search" when search results have taken the chat list's place, "requests"/"archived" when the tab is
  // stranded on (or walking) those full-navigation views, else "inbox" -- the real Chats list. Composes the
  // detectors the rest of the file already uses (searchResultsShown and the /requests//archived/ pathname
  // checks); it invents no new DOM heuristic. So the server can tell a genuine inbox read from one taken while
  // the same column was showing something else, and never let the latter overwrite inbox membership.
  function listViewState() {
    if (location.pathname.indexOf("/requests") === 0) return "requests";
    if (location.pathname.indexOf("/archived") === 0) return "archived";
    if (searchResultsShown()) return "search";
    return "inbox";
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

  // The conversation name for a row: its aria-label (the accessible conversation title) with a trailing
  // time/age token stripped, NEVER comma-split -- splitting truncated group member lists to one name
  // ("TRIPS", "Alex,") -- a2795 bug 3. Falls back to the FIRST dir="auto" span that is not a bare time
  // label when there is no aria-label. ``wt`` is the row's already-read time, stripped off the label.
  function rowName(row, link, wt) {
    var label = attr(link, "aria-label") || attr(row, "aria-label");
    if (label) return bentoMsgrCleanName(label, wt);
    var spans = spanTextsOf(row);
    for (var i = 0; i < spans.length; i++) {
      var s = (spans[i] || "").replace(/\s+/g, " ").trim();
      if (s && !bentoMsgrIsTimeLabel(s)) return s;
    }
    return "";
  }

  // Whether a conversation-list row is UNREAD. Best-effort and UNVERIFIED on the live client: an
  // aria-label naming it unread, or a data attribute, else false. A missed unread only costs a bold
  // badge, never correctness.
  function rowUnread(row, link) {
    var label = (attr(link, "aria-label") || attr(row, "aria-label") || "").toLowerCase();
    if (label.indexOf("unread") >= 0) return true;
    if (q(row, '[data-testid*="unread" i]')) return true;
    // Messenger marks an unread conversation with an "Unread message:" label. In the live DOM it is a leaf DIV
    // inside a SPAN whose own text reads "Unread message: <preview>", so the old exact-span match never fired and
    // an inbound-unread chat showed as read in Bento (a2795). Check every span/div leaf and wrapper via the pure
    // bentoMsgrIsUnreadLabel.
    var scope = row || link;
    var els = scope && scope.querySelectorAll ? scope.querySelectorAll("span, div") : [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var tag = el.tagName ? el.tagName.toLowerCase() : "";
      var isLeaf = !el.querySelector || !el.querySelector("*");
      if (bentoMsgrIsUnreadLabel(tag, text(el), isLeaf)) return true;
    }
    return false;
  }

  // Whether a conversation is a GROUP (vs a 1:1 DM): a group thread stacks 2+ avatar faces in its
  // row. An emoji in the name or preview is an image too, but it has its character as alt text and a face has none.
  // Best-effort; a missed group only mislabels the chip "DM".
  function rowGroup(row) {
    var imgs = row.querySelectorAll ? row.querySelectorAll("img") : [];
    return Array.prototype.filter.call(imgs, function (img) { return !attr(img, "alt"); }).length >= 2;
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
        var spans = spanTextsOf(row);
        var wt = whenText(row, spans);
        var name = rowName(row, link, wt);
        // the real preview, with the name and timestamp spans excluded (the last-span guess returned
        // "Full Name: 1w" -- a2795 bug 2); "" when no span holds preview text
        var preview = bentoMsgrPickText(spans, name, wt);
        // A row reading "N matched messages" is a hit on Messenger's OWN search page, not an inbox conversation: when
        // another tab left Messenger on its search results, the walk scraped these and filed the count as a message
        // (a2967). Skip it whole -- no list row, no removal-floor meta -- so search results never enter the inbox.
        if (bentoMsgrIsSearchSummary(preview)) return null;
        listMeta.push({ whenText: wt, pinned: rowPinned(row, link) });
        // One photo drawn at full size is the chat's own; an unnamed group shows two of its members' smaller.
        var face = Array.prototype.filter.call(row && row.querySelectorAll ? row.querySelectorAll("img") : [], function (img) {
          return drawnWidth(img) >= MSGR_CHAT_FACE_PX;
        })[0];
        return withFace(face, bentoMsgrListRow({
          cid: bentoMsgrConvIdFromHref(attr(link, "href")),
          name: name,
          snippet: preview,
          group: rowGroup(row),
          unread: rowUnread(row, link),
          whenText: wt,
          e2ee: bentoMsgrHrefIsE2ee(attr(link, "href"))
        }));
      },
      function (row) {
        messages.push(row);
        inboxIds.push(row.source_message_id);
      }
    );
  }

  // When Scott is on /requests/, Messenger shows the Requests grid instead of Chats. Read its rows so
  // message requests surface in Bento (under the Requests filter, out of the inbox). The active tab
  // classifies them; rows link /requests/t/<id>/ or /e2ee/requests/t/<id>/. They go into ``messages`` but
  // NOT inboxIds -- a request is never inbox membership. Opportunistic (no navigation): only what's drawn.
  // The class ('request'/'spam') of the selected Requests sub-tab, read from the tablist that actually holds
  // the "You may know" / "Spam" tabs -- NOT a document-wide [role=tab][aria-selected] read, which could pick up
  // an unrelated selected tab (the left nav, an inbox category) and stamp every grid row with the wrong class
  // (the M22 "left the group" misclassification). "" when no requests tablist is found (a2795 M22, Prime live-QE).
  function activeRequestsClass() {
    var tablists = document.querySelectorAll('[role="tablist"]');
    for (var i = 0; i < tablists.length; i++) {
      var tabs = tablists[i].querySelectorAll('[role="tab"]');
      var isRequestsTablist = false;
      var selectedCls = "";
      for (var j = 0; j < tabs.length; j++) {
        if (bentoMsgrRequestClass(text(tabs[j]))) isRequestsTablist = true;
        if (attr(tabs[j], "aria-selected") === "true") selectedCls = bentoMsgrRequestClass(text(tabs[j]));
      }
      if (isRequestsTablist && selectedCls) return selectedCls;
    }
    return "";
  }

  function scrapeRequests(messages) {
    var grid = q(document, '[role="grid"][aria-label="Requests"]');
    if (!grid || !grid.querySelectorAll) return 0;
    var cls = activeRequestsClass();
    if (!cls) return 0;
    var anchors = grid.querySelectorAll('a[href*="/requests/t/"]');
    return bentoMsgrCollect(
      anchors.length,
      function (i) {
        if (messages.length >= Bento.MAX_ROWS) return null;
        var link = anchors[i];
        var row = rowOf(link);
        var spans = spanTextsOf(row);
        var wt = whenText(row, spans);
        var name = rowName(row, link, wt);
        var snippet = bentoMsgrPickText(spans, name, wt);
        // A "<name> left the group" row is group activity, not a request -- never file it as one.
        if (bentoMsgrIsLeftGroupRow(snippet)) return null;
        return bentoMsgrListRow({
          cid: bentoMsgrConvIdFromHref(attr(link, "href")),
          name: name,
          snippet: snippet,
          group: rowGroup(row),
          whenText: wt,
          request: cls,
          e2ee: bentoMsgrHrefIsE2ee(attr(link, "href"))
        });
      },
      function (row) { messages.push(row); }
    );
  }

  // A message article's accessible label, "At <time>, <sender>: <text>". Messenger hangs it on the
  // [role=article] bubble itself or on a descendant div; prefer one that starts with "At " (the message
  // label) over any other. "" when the article carries none. The ONE place the open-thread text is read:
  // a reply article's own text is in this label, while its dir="auto" spans also include the QUOTED
  // message, so reading the label (not the spans) captures the reply alone (a2795 live DOM map).
  function articleLabel(art) {
    if (!art) return "";
    var al = attr(art, "aria-label");
    if (al && al.indexOf("At ") === 0) return al;
    var el = art.querySelector && art.querySelector('[aria-label^="At "]');
    if (el) return attr(el, "aria-label");
    return al || "";
  }

  // A bubble's stable Messenger id ("mid.$…"). It rides on the article or, when not there, on a
  // descendant (the live DOM hangs data-message-id off an inner node, not always the article itself);
  // "" when neither has it, and the row then keys on its body + position instead.
  function articleMid(art) {
    if (!art) return "";
    var m = attr(art, "data-message-id");
    if (m) return m;
    var el = art.querySelector && art.querySelector("[data-message-id]");
    return el ? attr(el, "data-message-id") : "";
  }

  // A bubble's reaction badge as the stored reactions JSON, or "". Scope the read to reaction-labelled nodes
  // (aria-label mentioning "react") and to reaction-emoji <img alt>s, NOT the whole article -- so a body that
  // merely contains an emoji is never mistaken for a reaction (a2795 live-QE #18). bentoMsgrParseReactions
  // keeps only the six known quick reactions, so stray text in a react-labelled node is ignored too.
  function articleReactions(art) {
    if (!art || !art.querySelectorAll) return "";
    var raw = "";
    var labels = []; // the per-node accessible strings, kept apart so a reactor name ties to its own emoji (a2878)
    var labeled = art.querySelectorAll('[aria-label*="react" i], [title*="react" i]');
    for (var i = 0; i < labeled.length; i++) {
      var lab = attr(labeled[i], "aria-label") || attr(labeled[i], "title") || "";
      raw += " " + lab;
      if (lab) labels.push(lab);
    }
    var imgs = art.querySelectorAll("img[alt]");
    for (var k = 0; k < imgs.length; k++) {
      var alt = attr(imgs[k], "alt") || "";
      if (MESSENGER_REACTIONS.indexOf(alt) !== -1) raw += " " + alt;
    }
    return bentoMsgrParseReactions(raw, labels);
  }

  // The bubble's reactions JSON with the reactor names folded in when a capture pass has read this message's
  // Reactions dialog for this exact reaction set (a2898). The inline badge still supplies the emoji+count; the
  // cache only adds who reacted, and only while it matches (a changed reaction set re-reads). "" stays "".
  function articleReactionsWithReactors(art, mid) {
    var reactions = articleReactions(art);
    var cached = mid && msgrReactors[mid];
    if (!reactions || !cached || cached.sig !== bentoMsgrReactionSig(reactions)) return reactions;
    return bentoMsgrAttachReactors(reactions, cached.reactors);
  }

  // Whether an outgoing bubble is still sending (see bentoMsgrIsPending): gathers its id, aria-busy and the
  // concatenated aria-label status text from the live article and applies the pure rule (batch 15).
  function articlePending(art, outgoing, mid) {
    if (!art) return false;
    var busy = !!(art.getAttribute && art.getAttribute("aria-busy") === "true");
    var status = "";
    if (art.querySelectorAll) {
      var labeled = art.querySelectorAll("[aria-label]");
      for (var i = 0; i < labeled.length; i++) {
        var label = attr(labeled[i], "aria-label") || "";
        if (label.indexOf("At ") !== 0) status += " " + label; // not the message's own words, which may say "sending"
      }
    }
    return bentoMsgrIsPending(outgoing, mid, busy, status);
  }

  // The text of the message this bubble replies to, or "". A reply holds a "Go to replied message" button reading
  // "Original message:" and then the quoted text, or "Attachment" when that was a photo or a card (live DOM). It is
  // Scott's own conversation content, stored like a body.
  function articleReplyTo(art) {
    var quote = q(art, '[role="button"][aria-label*="replied message" i]');
    return text(quote).replace(/^original message:\s*/i, "").replace(/\s+/g, " ").trim();
  }

  // The open conversation's messages, enriching the one conversation Scott has open with full text. Each
  // [role=article] bubble under [role=main] [role=log] carries its id in data-message-id and its time,
  // sender and text in one accessible label; a first pass parses every label to count the distinct
  // non-"You" senders (so a group is detected from the thread itself, not a mislabelled list row), then a
  // second builds the rows. Reading the label -- not the dir="auto" spans -- avoids the per-message
  // timestamp span the old read stored (the a2795 phantom messages) and a reply's quoted text. Fills
  // ``counts`` (articles seen / with a mid / timed / distinct senders / skipped), content-free. Returns
  // the count of rows that threw.
  function scrapeOpen(messages, links, counts, openInfo) {
    var main = q(document, '[role="main"]') || document;
    var log = q(main, '[role="log"]') || main;
    // The authoritative name + group signal is the header control in [role=main] OUTSIDE the log (there
    // whether or not the details panel is open); fall back to the list row only when it is absent. a2795.
    var header = null;
    var hdrs = main.querySelectorAll
      ? main.querySelectorAll('[aria-label^="Conversation titled "], [aria-label^="Conversation information about "]')
      : [];
    for (var h = 0; h < hdrs.length && !header; h++) {
      if (hdrs[h].closest && hdrs[h].closest('[role="log"]')) continue; // a per-message label, not the header
      header = bentoMsgrParseConvHeader(attr(hdrs[h], "aria-label"));
    }
    counts.header = header ? 1 : 0;
    // Thread identity from the DOM, never the URL (a2795 Sev1): the URL leads the pane on a chat switch, so a
    // harvest in that window would misattribute one chat's bubbles to another. provenOpenConvId proves the open
    // thread by matching the active sidebar row's conversation to the message log's name; if it cannot be proven,
    // stamp nothing and let the next tick retry once the pane has settled.
    var cid = provenOpenConvId();
    if (!cid) { counts.unproven = 1; return 0; }
    var link = null;
    for (var li = 0; li < links.length; li++) {
      if (bentoMsgrConvIdFromHref(attr(links[li], "href")) === cid) { link = links[li]; break; }
    }
    var activeRow = link ? rowOf(link) : null;
    var convName = bentoMsgrSanitizeNameList((header && header.name) ||
      (activeRow ? rowName(activeRow, link, whenText(activeRow)) : ""));
    var arts = log.querySelectorAll ? log.querySelectorAll('[role="article"]') : [];
    // First pass: parse each article's label and tally the distinct non-"You", non-stand-in senders.
    var parsed = [];
    var seen = Object.create(null);
    var distinct = 0;
    for (var a = 0; a < arts.length; a++) {
      var mid = articleMid(arts[a]);
      var info = bentoMsgrParseAriaLabel(articleLabel(arts[a]));
      var outgoing = !!(info && info.sender === "You");
      parsed.push({
        mid: mid,
        info: info,
        art: arts[a], // the article element, so the row loop can read its bubble images for media capture
        reactions: articleReactionsWithReactors(arts[a], mid),
        replyTo: articleReplyTo(arts[a]),
        pending: outgoing && articlePending(arts[a], true, mid), // a still-sending bubble is skipped (batch 15)
      });
      if (mid) counts.withMid++;
      if (info && info.sender && info.sender !== "You" && !bentoMsgrIsPlaceholderName(info.sender) && !seen[info.sender]) {
        seen[info.sender] = true;
        distinct++;
      }
    }
    counts.distinctSenders = distinct;
    // The group flag is the header control's. When the header is absent, fall back to the list row's stacked
    // avatars OR to 2+ distinct senders in the drawn window (a 1:1 DM never has two other speakers), so an
    // unnamed group whose header read was missed is still not mislabelled "DM" (a2795 QE). A quiet group
    // (only one other has spoken, header missed) is the one residual miss -- the header is the primary.
    var group = header ? header.group : ((activeRow ? rowGroup(activeRow) : false) || distinct >= 2);
    counts.group = group ? 1 : 0; // the final chip decision, surfaced for the DM-vs-group diag check
    // Expose the open conversation so scrapeMessenger can guarantee it has a list row even when its
    // active sidebar link was not scraped (a2795). Preview/time come from the newest bubble (last in the
    // oldest-first log) that carried real text.
    if (openInfo) {
      openInfo.cid = cid;
      openInfo.convName = convName;
      openInfo.group = group;
      for (var bubbleIdx = parsed.length - 1; bubbleIdx >= 0; bubbleIdx--) {
        if (parsed[bubbleIdx].info && parsed[bubbleIdx].info.text && !parsed[bubbleIdx].pending) {
          openInfo.preview = parsed[bubbleIdx].info.text;
          openInfo.whenText = parsed[bubbleIdx].info.timeText;
          openInfo.ts = bentoMsgrParseAriaTime(parsed[bubbleIdx].info.timeText); // newest bubble's real ts
          break;
        }
      }
    }
    // Re-prove right before we commit the rows that the pane STILL shows the chat we read (a2795): if the
    // backfill/action driver navigated this tab mid-harvest, proveOpen() now differs from the cid we stamped
    // the bubbles with, so drop the whole batch rather than attribute one chat's bubbles to another. The
    // server refuses such a batch too, but this stops it leaving the tab.
    if (provenOpenConvId() !== cid) {
      counts.navaway = 1;
      return 0;
    }
    return bentoMsgrCollect(
      parsed.length,
      function (i) {
        if (messages.length >= Bento.MAX_ROWS) return null;
        var p = parsed[i];
        counts.seen++;
        if (!p.info) { counts.skippedNoText++; return null; } // a divider/system article with no "At …" label
        // A system notice (the e2ee "messages are secured" line) is stamped with the generic "a
        // participant" sender and an epoch-zero time; drop it so it is never stored as a message nor leaks
        // "a participant" into the thread's participant list (a2795 QE).
        if (bentoMsgrIsPlaceholderName(p.info.sender)) { counts.skippedSystem = (counts.skippedSystem || 0) + 1; return null; }
        // A still-sending outgoing bubble is skipped this pass; the next harvest reads it settled, with its
        // real id and ts, so the one message is stored once rather than as a pending+settled pair (batch 15).
        if (p.pending) { counts.skippedPending = (counts.skippedPending || 0) + 1; return null; }
        var body = p.info.text;
        if (!body) { counts.skippedNoText++; return null; }
        if (bentoMsgrIsTimeLabel(body)) { counts.skippedTimeOnly++; return null; }
        counts.text++;
        var ts = bentoMsgrParseAriaTime(p.info.timeText);
        if (ts !== null) counts.timed++;
        var row = bentoMsgrMessageRow({
          cid: cid,
          body: body,
          sender: p.info.sender,
          group: group,
          convName: convName,
          rawId: p.mid,
          index: i,
          whenText: p.info.timeText,
          ts: ts,
          reactions: p.reactions,
          media: bentoMsgrReadMedia(p.art, body),
          reply_to: p.replyTo
        });
        // Stash this bubble's rendered images against the row for enrichMessengerPhotos to read the bytes from:
        // images, GIFs, stickers and a shared link's picture (a2795 media). Messenger decrypts an encrypted chat's
        // itself; the rest come from its image servers, along with faces and emoji, which are drawn far smaller.
        if (row && p.art && p.art.querySelectorAll) {
          var imgs = p.art.querySelectorAll("img");
          var own = Array.prototype.filter.call(imgs, function (img) {
            return Bento.photoSrc(img) || (Bento.photoSrc(img, MSGR_CDN) && drawnWidth(img) >= MSGR_PICTURE_PX
              && !(img.closest && img.closest('[role="button"][aria-label*="replied message" i]')));
          });
          msgrPhotosSkipped += imgs.length - own.length;
          if (own.length) { msgrPhotoRefs[row.source_message_id] = own; row.pictures = own.length; }
          if (row.from_address !== "self") {
            withFace(Array.prototype.filter.call(imgs, function (img) {
              return attr(img, "alt") && attr(img, "alt") === p.info.sender;
            })[0], row);
          }
          // Counted with its pictures, as its contents can come after the bubble was first read.
          var files = row.media && row.media[0].kind === "file" ? bubbleFiles(p.art) : [];
          if (files.length) { msgrFileRefs[row.source_message_id] = files; row.pictures = (row.pictures || 0) + files.length; }
          var video = row.media && row.media[0].kind === "video" ? p.art.querySelector("video") : null;
          if (video && Bento.photoSrc(video)) msgrVideoRefs[row.source_message_id] = video;
        }
        return row;
      },
      function (row) {
        messages.push(row);
      }
    );
  }

  // Counts-only diagnostic: never a name or any message text. ``failures`` surfaces rows that threw
  // during scraping, so a selector drift is observable without logging content. Best-effort, like
  // every chrome.runtime.sendMessage in common.js: the callback clears lastError, no re-wrap.
  // Counts-only STRUCTURAL probe of the OPEN thread: how many nodes each anchor in the live DOM map
  // matches, so a selector drift (the log disappears, articles lose their data-message-id) is visible
  // without logging a single character of content. Returns {label: count}; a -1 marks a selector the
  // engine rejected. Pure counts; never a name, never text.
  var OPEN_THREAD_PROBE_SELECTORS = [
    ["main", '[role="main"]'],
    ["log", '[role="main"] [role="log"]'],
    ["article", '[role="main"] [role="log"] [role="article"]'],
    ["articleMain", '[role="main"] [role="article"]'],
    ["mid", '[role="main"] [role="log"] [role="article"][data-message-id]'],
    ["midDesc", '[role="main"] [role="log"] [role="article"] [data-message-id]'],
    ["midAny", '[role="main"] [role="log"] [data-message-id]'],
    ["atLabel", '[role="main"] [role="log"] [aria-label^="At "]'],
    ["hdrTitled", '[role="main"] [aria-label^="Conversation titled "]'],
    ["hdrAbout", '[role="main"] [aria-label^="Conversation information about "]'],
    ["h4", '[role="main"] h4'],
    ["loading", '[role="main"] [role="log"] [aria-busy="true"]']
  ];
  function openThreadProbe() {
    var out = {};
    for (var i = 0; i < OPEN_THREAD_PROBE_SELECTORS.length; i++) {
      var label = OPEN_THREAD_PROBE_SELECTORS[i][0];
      try {
        out[label] = document.querySelectorAll(OPEN_THREAD_PROBE_SELECTORS[i][1]).length;
      } catch (e) {
        out[label] = -1; // a selector the engine rejected; -1 marks it without aborting the probe
      }
    }
    return out;
  }

  function sendDiag(convCount, msgCount, unreadCount, failures, removal, bubbles, probe) {
    var diag = bentoMsgrScrapeDiag({
      conversations: convCount,
      rows: msgCount,
      unread: unreadCount,
      failures: failures,
      removal: removal,
      bubbles: bubbles,
      probe: probe,
      open: openConvId() ? 1 : 0,
      host: location.host,
      now: new Date()
    });
    chrome.runtime.sendMessage(
      { type: "BENTO_DIAG", diag: diag },
      function () { void chrome.runtime.lastError; }
    );
  }

  function postInboxTruth(ids, complete, removals, floor, observedAt, view) {
    var payload = {
      type: "BENTO_INBOX_TRUTH",
      account: MESSENGER_ACCOUNT,
      source: "messenger",
      ids: ids,
      complete: complete,
      removals: removals,
      // observed_at: when this scrape read the list (a2985), set by the caller at the scrape's start; view:
      // what the list column was showing then (listViewState). The worker forwards both and adds sent_at.
      observed_at: observedAt,
      view: view
    };
    if (floor !== null && floor !== undefined) payload.floor = floor;
    chrome.runtime.sendMessage(payload, function () { void chrome.runtime.lastError; });
  }

  // Photo capture caps, matching messages-content and the server's own re-cap: a first fence on a runaway
  // scrape. Images, GIFs and stickers all render as an <img> in a Messenger bubble, so one path captures all
  // three; a bubble's accessibility placeholder ("One image attached") stays as the body text (a2795 media).
  var MSGR_MAX_PHOTOS_PER_MSG = 6;
  var MSGR_MAX_PHOTOS_PER_BATCH = 24;
  var MSGR_MAX_PHOTO_BYTES = 2 * 1024 * 1024;
  var MSGR_MAX_BATCH_CHARS = 8 * 1024 * 1024; // of base64 in one batch, which the server takes up to 40 MB of
  var MSGR_MAX_FACES_PER_BATCH = 60;
  var MSGR_MAX_FACE_BYTES = 50 * 1024; // they are 2 to 5 KB
  var MSGR_CDN = /^https:\/\/[a-z0-9.-]+\.fbcdn\.net\//; // where Messenger's own page gets its pictures
  var MSGR_PICTURE_PX = 64;    // a picture is drawn at least this wide (127 live); a face beside a bubble is 28
  var MSGR_CHAT_FACE_PX = 48;  // a chat's photo in the list is drawn 56 wide, each of an unnamed group's two 37
  var MSGR_MAX_VIDEOS_PER_BATCH = 6;
  var MSGR_VIDEO_STILL_PX = 640; // the longer side of a stored still
  var MSGR_VIDEO_WAIT_MS = 3000;
  var MSGR_MAX_FILE_BYTES = 25 * 1024 * 1024; // the server keeps no larger file
  var MSGR_MAX_FILES_HELD = 40;
  var MSGR_MAX_HELD_BYTES = 320 * 1024 * 1024; // all of them together, in the tab's memory
  var msgrFileRefs = Object.create(null); // the current render's files: source_message_id -> [{name, url}]
  // Files Bento may ask for, by their page-local address, oldest first. The page can drop its own copy as soon as another
  // chat is opened, and a history walk opens one after another.
  var msgrFilesHeld = new Map();
  // The current render's bubble images, keyed by the row's source_message_id, for enrichMessengerPhotos to read
  // bytes from; only valid for the pass that filled it, so scrapeMessenger resets it. Never holds bytes.
  var msgrPhotoRefs = Object.create(null);
  var msgrVideoRefs = Object.create(null); // likewise each encrypted video, whose page-local copy can be drawn
  var msgrPhotosSkipped = 0; // images that are not a message's picture: faces, emoji, a quoted message's
  var msgrFaceRefs = Object.create(null); // and the profile photo each row shows
  var msgrFaceBytes = Object.create(null); // address of a photo already read by this page -> its bytes, as a promise

  function drawnWidth(img) {
    return img.getBoundingClientRect ? img.getBoundingClientRect().width : 0;
  }
  // Note the profile photo ``img`` against ``row``, which is returned. Counted with its pictures, so that a photo
  // drawn after the row was first read sends the row again.
  function withFace(img, row) {
    if (row && img && Bento.photoSrc(img, MSGR_CDN)) {
      msgrFaceRefs[row.source_message_id] = img;
      row.pictures = (row.pictures || 0) + 1;
    }
    return row;
  }

  // A still of the video's current frame as a JPEG, or null when it has not drawn one within the wait.
  function videoStill(video) {
    return new Promise(function (resolve) {
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        try {
          if (video.readyState < 2 || !video.videoWidth) { resolve(null); return; }
          var scale = Math.min(1, MSGR_VIDEO_STILL_PX / Math.max(video.videoWidth, video.videoHeight));
          var canvas = document.createElement("canvas");
          canvas.width = Math.round(video.videoWidth * scale);
          canvas.height = Math.round(video.videoHeight * scale);
          canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
          var jpegBase64 = canvas.toDataURL("image/jpeg", 0.75).split(",")[1] || "";
          resolve(jpegBase64 ? { mime: "image/jpeg", data: jpegBase64 } : null);
        } catch (e) { void e; resolve(null); }
      }
      if (video.readyState >= 2) { finish(); return; }
      video.addEventListener("loadeddata", finish, { once: true });
      setTimeout(finish, MSGR_VIDEO_WAIT_MS);
    });
  }

  // enrich hook (the third arg to Bento.start): the shared, source-neutral capture (common.js) over this pass's
  // stashed bubble images, keyed by our media id into the one media table shared with Google Messages (a2795).
  // Each encrypted video then gets a still. A plain chat's video is on Facebook's servers and is never fetched, so it
  // has none and the reader shows a play tile instead. Files go first, before the page can move on. Last, each row's profile photo is read, once per page.
  function enrichMessengerPhotos(rows) {
    var videoRefs = msgrVideoRefs; // this pass's own: another scrape may replace it while the photos are read
    var faceRefs = msgrFaceRefs;
    var fileRefs = msgrFileRefs;
    return enrichMessengerFiles(rows, fileRefs).then(function () { return Bento.enrichPhotos(rows, {
      refs: msgrPhotoRefs,
      mediaId: bentoMsgrMediaId,
      maxPerMsg: MSGR_MAX_PHOTOS_PER_MSG,
      maxPerBatch: MSGR_MAX_PHOTOS_PER_BATCH,
      maxBytes: MSGR_MAX_PHOTO_BYTES,
      maxTotal: MSGR_MAX_BATCH_CHARS,
      cdn: MSGR_CDN,
      diagType: "messenger-photos",
      skipped: msgrPhotosSkipped
    }); }).then(function () {
      var videos = rows.filter(function (row) { return videoRefs[row.source_message_id]; });
      return Promise.all(videos.slice(0, MSGR_MAX_VIDEOS_PER_BATCH).map(function (row) {
        return videoStill(videoRefs[row.source_message_id]).then(function (still) {
          if (still) row.photos = [{ id: bentoMsgrMediaId(row.source_message_id, 0), mime: still.mime, data: still.data }];
        });
      }));
    }).then(function () {
      var faced = rows.filter(function (row) { return faceRefs[row.source_message_id]; });
      return Promise.all(faced.slice(0, MSGR_MAX_FACES_PER_BATCH).map(function (row) {
        var img = faceRefs[row.source_message_id];
        var at = Bento.photoSrc(img, MSGR_CDN);
        msgrFaceBytes[at] = msgrFaceBytes[at] || Bento.capturePhoto(img, MSGR_MAX_FACE_BYTES, MSGR_CDN);
        return msgrFaceBytes[at].then(function (face) { if (face) row.avatar = face; else delete msgrFaceBytes[at]; });
      }));
    });
  }

  // The files an encrypted bubble offers, whose contents Messenger has already decrypted into the page, as [{name, url}].
  // One with no page-local address is left for Messenger to open (a2936).
  function bubbleFiles(art) {
    return Array.prototype.filter.call(art.querySelectorAll('a[download][href^="blob:"]'), function (link) {
      return attr(link, "download");
    }).map(function (link) { return { name: attr(link, "download"), url: attr(link, "href") }; });
  }

  function letGoOfOldFiles() {
    var bytes = 0;
    msgrFilesHeld.forEach(function (blob) { bytes += blob.size; });
    msgrFilesHeld.forEach(function (blob, url) { // oldest first
      if (msgrFilesHeld.size <= MSGR_MAX_FILES_HELD && bytes <= MSGR_MAX_HELD_BYTES) return;
      msgrFilesHeld.delete(url);
      bytes -= blob.size;
    });
  }

  // Name each row's files for Bento, {id, name, mime, size, url}, and hold on to their contents for when it asks.
  function enrichMessengerFiles(rows, refs) {
    return Promise.all(rows.map(function (row) {
      var found = refs[row.source_message_id];
      if (!found) return undefined;
      return Promise.all(found.map(function (file, i) {
        return fetch(file.url).then(function (r) { return r.blob(); }).then(function (blob) {
          if (blob.size <= MSGR_MAX_FILE_BYTES) {
            msgrFilesHeld.set(file.url, blob);
            letGoOfOldFiles();
          }
          return blob;
        }).catch(function (err) { // unread: Bento lists it and asks for nothing
          console.warn("Bento: Messenger file not read", err);
          return { type: "", size: 0 };
        }).then(function (blob) {
          return { id: row.source_message_id + "_" + i, name: file.name, mime: blob.type, size: blob.size, url: file.url };
        });
      })).then(function (files) { row.files = files; });
    }));
  }

  // The worker asks for the contents of one file Bento wants, and is answered {data} in base64, or {error}.
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_MSGR_FILE") return undefined;
    var blob = msgrFilesHeld.get((message.file || {}).url);
    if (!blob) { sendResponse({ error: "the page no longer has this file" }); return undefined; }
    Bento.blobBase64(blob).then(function (data) { sendResponse(data ? { data: data } : { error: "the file couldn't be read" }); });
    return true; // async response
  });

  function scrapeMessenger() {
    // observed_at for this pass's inbox-truth posts: when the scrape STARTED, before the first list read
    // below, not when it posts (a2985). scrapeMessenger is one synchronous snapshot, so its start is here.
    var observedAt = Bento.observedAt(Date.now());
    var view = listViewState();
    var messages = [];
    var inboxIds = [];
    var listMeta = [];
    msgrPhotosSkipped = 0;
    msgrVideoRefs = Object.create(null);
    msgrFaceRefs = Object.create(null);
    msgrFileRefs = Object.create(null);
    msgrPhotoRefs = Object.create(null); // only the current render's bubble images are valid
    var links = listLinks();
    var fails = scrapeList(messages, inboxIds, listMeta, links);
    fails += scrapeRequests(messages); // the /requests/ grid, when Scott is on it (not inbox membership)
    var listTruncated = messages.length >= Bento.MAX_ROWS; // list scraped first, so this is the list's own cap
    var bubbles = { seen: 0, withMid: 0, text: 0, timed: 0, distinctSenders: 0, group: 0, header: 0, skippedNoText: 0, skippedTimeOnly: 0 };
    var openInfo = {};
    fails += scrapeOpen(messages, links, bubbles, openInfo);
    // Guarantee the OPEN conversation has a list row. Messenger's active/selected sidebar row often has
    // no scrapeable href or a name that reads as page chrome, so scrapeList produces no list row for it
    // -- leaving the thread's bubbles with no inbox-membership anchor (membership rides the list row) and
    // the conversation invisible in Bento even though its messages are stored (a2795). Synthesize its
    // summary row from the header name and newest bubble whenever no list row for it was produced. The
    // server drops this summary from the thread cards (it has bubbles), so it only serves the inbox list
    // and membership. bubbles.synthList surfaces it in the counts-only diag.
    var openCid = openConvId();
    bubbles.synthList = 0;
    var hasOpenList = false;
    for (var mi = 0; mi < messages.length; mi++) {
      if (messages[mi].source_thread_id === openCid && messages[mi].source_message_id.charAt(0) === "L") {
        hasOpenList = true;
        break;
      }
    }
    if (openCid && openInfo.cid && !hasOpenList) {
      var synthesized = bentoMsgrListRow({
        cid: openCid,
        name: openInfo.convName || "",
        snippet: openInfo.preview || "",
        group: openInfo.group,
        whenText: openInfo.whenText || "",
        ts: openInfo.ts, // the newest bubble's real ts, so the conversation sorts by its latest message
        e2ee: bentoMsgrHrefIsE2ee(location.pathname || "") // the open chat's own URL says whether it's e2ee
      }, new Date());
      if (synthesized) {
        messages.push(synthesized);
        inboxIds.push(synthesized.source_message_id);
        bubbles.synthList = 1;
      }
    }
    var unread = 0;
    for (var i = 0; i < messages.length; i++) if (messages[i].unread) unread++;
    // Decide the removal pass BEFORE the diag so the diag can report its floor or the reason it
    // skipped. The two DOM gates (truncated, top-drawn) and the pure floor math live in the pass.
    var removal = bentoMsgrRemovalPass(listMeta, listTruncated, listTopDrawn(links), new Date());
    var probe = openConvId() ? openThreadProbe() : null; // structural counts, only when a thread is open
    sendDiag(inboxIds.length, messages.length, unread, fails, removal, bubbles, probe);
    if (inboxIds.length) {
      // (1) Add-only membership, always: post the conversation ids seen so each appears in Bento's
      // inbox. This pass NEVER removes, so it can only surface conversations -- it is the sole way the
      // oldest drawn rows (which sit at or below the removal floor) ever enter the inbox.
      postInboxTruth(inboxIds, false, false, null, observedAt, view);
      // (2) Removal pass, only when the drawn list is a trustworthy recency-ordered, fully-drawn top:
      // sweep out conversations NEWER than the floor that are gone from the list (deleted or archived
      // in Messenger). The floor is the oldest UNPINNED drawn row rounded up; a null floor means the
      // list could not be trusted (reason in the diag) -- skip removal so a virtualised or partly
      // drawn list never archives a conversation that is still there. A pinned conversation is always
      // drawn, so always in inboxIds, so the server never removes it even when the pass fires. And NEVER
      // during a backfill sweep: it scrolls the virtualized list, recycling the newest rows out of the
      // DOM mid-scroll, so a floor taken then would wrongly sweep conversations that are simply off-screen.
      if (removal.floor !== null && !backfilling) postInboxTruth(inboxIds, true, true, removal.floor, observedAt, view);
    }
    return {
      account: MESSENGER_ACCOUNT,
      account_name: MESSENGER_ACCOUNT_NAME,
      messages: messages
    };
  }

  // --- Bounded history walk-back (a2802) and conversation-list backfill (a2795) --------------------
  var WALKBACK_MAX_STEPS = 20;    // never scroll more than this many older pages in one thread pass
  var WALKBACK_FLOOR_DAYS = 30;   // don't walk a thread's history (nor the list) older than this
  var LIST_WALK_MAX_STEPS = 40;   // never scroll the chat list more than this many pages in one sweep (329 chats)
  var LIST_WALK_SETTLE_MS = 900;  // wait for the next virtualized window to render after scrolling a row in
  var WALKBACK_SETTLE_MS = 250;   // poll interval while a page loads
  var WALKBACK_SETTLE_TICKS = 12; // ~3s hard cap per page
  var WALKBACK_SETTLE_MIN = 4;    // ~1s minimum before "settled" is believed (loading can lag the scroll)
  var WALKBACK_INTERVAL_MS = 60 * 1000;
  var BACKFILL_INTERVAL_MS = 20 * 1000;  // ticks are cheap now (cached catalog), so churn through faster
  var BACKFILL_MAX_CONVS = 8;     // OPEN up to this many conversations back-to-back per tick (breadth)
  var BACKFILL_WALK_STEPS = 4;    // shallow per-chat walk: breadth over depth, so all chats fill soon
  var BACKFILL_RESCAN_EVERY = 8;  // re-scroll the list only every Nth tick; reuse the catalog otherwise
  var BACKFILL_SETTLE_MS = 200;   // poll interval while a conversation opens
  var BACKFILL_OPEN_TICKS = 15;   // ~3s cap waiting for a conversation's articles to render
  var OPEN_BY_URL_TICKS = 25;     // ~5s cap waiting for the PANE to prove the chat after opening it by URL
  var HUNT_END_STALE = 6;         // this many scrolls with no new conversation: the hunt for a row is at the list's end
  var HUNT_MAX_MS = 20 * 1000;    // the hunt's share of the worker's 35s for one action; past it, hold and retry
  var ARCHIVED_FIND_TICKS = 100;  // look for a row on /archived/ for up to ~20s (x BACKFILL_SETTLE_MS)
  var ARCHIVED_TOP_TICKS = 5;     // the same for ~1s, scrolled up, is its top
  var ARCHIVED_STILL_TICKS = 20;  // a list that draws nothing new for ~4s, scrolled to its last row, has ended
  var ARCHIVED_EMPTY_TICKS = 50;  // drawn with no rows and nothing loading for the last ~10s of that look: it came up empty
  var ARCHIVED_EMPTY_LOOKS = 3;   // that many looks in a row, each on a list opened anew, and there is nothing archived
  var ARCHIVED_EMPTY_KEY = "bentoMsgrArchiveEmpty"; // cid -> {looks, at}: those so far, for a delete
  var ARCHIVED_EMPTY_MS = 60 * 60 * 1000;           // looks further apart than this don't add up
  var MOVED_GONE_TRIES = 125;     // ~10s (x APPLY_MENU_SETTLE_MS) for an archived or unarchived row to leave its list for good
  var MOVED_SAVED_TRIES = 63;     // Messenger drops the row before saving: leaving the page within ~5s undoes it
  var ARCHIVE_CONFIRM_TRIES = 15; // re-read a row's menu this many times for its "Archive chat" -> "Unarchive chat" flip (a2884)
  var REQUESTS_READY_TICKS = 40;  // ~8s for /requests/ to route and render (M22)
  var REQUESTS_TAB_TICKS = 600;   // ~120s to read one Requests tab to its end; 61 chats took ~56s in a hidden tab
  var REQUESTS_STILL_TICKS = 5;   // a list that has shown its end for ~1s has been read
  // Run the /requests/ walk at most this often, tracked by a TIMESTAMP in the extension's own storage. An
  // in-memory counter resets with every page load, and Messenger wipes localStorage keys it doesn't know as it
  // loads, so a stamp kept there never held and the walk reloaded the tab after every sweep (a2795).
  var REQUESTS_WALK_INTERVAL_MS = 10 * 60 * 1000;
  var REQUESTS_WALK_TS_KEY = "bentoMsgrRequestsWalkAt";
  var MSGR_RETURN_PATH_KEY = "bentoMsgrReturnPath"; // where a walk started, so a reload mid-walk can return there
  var MSGR_WALK_PENDING_KEY = "bentoMsgrWalkPending"; // a requests walk is in flight across the /requests/ navigation
  var MSGR_ARCHIVED_NAV_KEY = "bentoMsgrArchivedNav"; // "<cid>|<ms>": a Bento action took this tab to /archived/ for <cid>
  var MSGR_ARCHIVED_NAV_MS = 90 * 1000; // how long that page is left there for the action (unarchive, or an archived delete) to finish
  // Scott's Messenger tab is ALWAYS a background tab, where Chrome's intensive timer throttling clamps a chained
  // setTimeout (depth >= 5) to ~once a MINUTE after 5 minutes hidden. Every poll below is such a chain, so one
  // walk-back pass stretched to tens of minutes -- past the watchdog, which freed ``backfilling`` mid-pass so the
  // next tick stacked a SECOND pass that thrashed, and none finished (a2795 M22, Prime's diagnosis). Fix: pace
  // every wait with ``bgTick`` (driven by the un-throttled service worker), so the loops run at real speed; and
  // give each pass a generation token so a newer pass makes every step of an older one exit -- never two at once.
  var BACKFILL_WATCHDOG_MS = 60 * 1000; // a backstop only: a pass is normally ended by its own bounded steps
  var walkingBack = false;
  var actionBusy = false;         // an apply/react is running in this tab; the backfill pauses so it can't navigate away (#17)
  var backfilling = false;        // a conversation-list backfill sweep is in flight (see runBackfill)
  var backfillGen = 0;            // bumped per pass; an older pass whose gen != this exits at its next step (M22)
  var msgrReactors = Object.create(null); // mid -> {sig, reactors:{emoji:[names]}}, read from the Reactions dialog (a2898)
  var backfillStartedAt = 0;      // when the in-flight sweep set ``backfilling`` (for the watchdog)
  var BACKFILL_DONE_KEY = "bentoMsgrBackfillDone"; // cid -> when a sweep last read it, kept across page loads
  var BACKFILL_DONE_MS = 60 * 60 * 1000; // then read it again, for messages that came in since
  var UNLISTED_KEY = "bentoMsgrUnlisted"; // cid -> when it was in neither the Chats nor the Archived list
  var UNLISTED_MS = 5 * 60 * 1000;
  var STILL_TICKS = 50;           // ~10s (x BACKFILL_SETTLE_MS) for the background reading to stop for a job
  var tabJobs = Promise.resolve(); // the sends, reactions and row actions this tab was handed, one at a time
  var probedAt = 0;               // when the worker last asked this tab what it can see, for a send or action
  var backfillCatalog = null;     // the last enumerated conversation list, reused across ticks
  var backfillSweeps = 0;         // tick counter, so the catalog is re-scrolled only periodically
  var INBOX_SWEEP_MIN = 10;       // never run the authoritative sweep off a walk smaller than this (server owns
                                  // the cross-tab high-water shrink guard; a2795 A01)

  // A {cid: time} map in sessionStorage, which outlives the page loads this tab goes through. Entries older than
  // ``keepMs`` are dropped as it is read, and unreadable storage is an empty map.
  function recentCids(key, keepMs) {
    var kept = {};
    try {
      var all = JSON.parse(sessionStorage.getItem(key) || "{}");
      Object.keys(all).forEach(function (cid) { if (Date.now() - all[cid] < keepMs) kept[cid] = all[cid]; });
    } catch (e) { void e; }
    return kept;
  }
  function rememberCid(key, keepMs, cid, forget) {
    var kept = recentCids(key, keepMs);
    if (forget) delete kept[cid]; else kept[cid] = Date.now();
    try { sessionStorage.setItem(key, JSON.stringify(kept)); } catch (e) { void e; }
  }

  // Run one job of Scott's (a send, a reaction, a batch of row actions) alone in this tab: behind any job already
  // running, and only once the background reading has stopped, so neither can change the open chat under the other.
  // The new generation is what stops the reading. ``job(still)`` is told false if it hadn't stopped in time.
  function runTabJob(job) {
    actionBusy = true;
    backfillGen++;
    var mine = tabJobs.then(function () {
      actionBusy = true; // the job ahead cleared it as it finished
      return new Promise(function (resolve) {
        var ticks = 0;
        (function wait() {
          if (!backfilling && !walkingBack) { resolve(true); return; }
          if (++ticks > STILL_TICKS) { resolve(false); return; }
          bgTick(BACKFILL_SETTLE_MS).then(wait);
        })();
      });
    }).then(job);
    var over = function () { if (tabJobs === ended) actionBusy = false; };
    var ended = tabJobs = mine.then(over, over);
    return mine;
  }

  // True when Scott is actively viewing this tab -- the walk-back and the backfill must not move his view then.
  function userViewing() {
    var visible = document.visibilityState === "visible";
    var focused = typeof document.hasFocus !== "function" || document.hasFocus();
    return visible && focused;
  }

  // Add-only ingest of whatever is rendered right now: never reconciles membership, so a partial
  // virtualized view (mid-scroll, newest rows recycled out) can only surface rows, never archive them.
  function harvest() {
    try { window.Bento.syncNow({ reconcile: false }); } catch (e) { void e; }
  }

  // The epoch of the OLDEST article currently in the log, parsed from its "At <date>…" descendant label
  // (the article itself has none), or null. Lets the walk stop once it reaches the window floor.
  function oldestArticleEpoch() {
    var arts = document.querySelectorAll('[role="main"] [role="log"] [role="article"]');
    if (!arts.length) return null;
    var labelled = arts[0].querySelector('[aria-label^="At "]');
    if (!labelled) return null;
    var parsed = bentoMsgrParseAriaLabel(attr(labelled, "aria-label"));
    return parsed ? bentoMsgrParseAriaTime(parsed.timeText, new Date()) : null;
  }

  // The nearest scrollable ancestor of ``root`` (or root itself), null when root is null. Both the thread
  // log and the chat list are virtualized inside such a scroller.
  function nearestScroller(root) {
    var el = root;
    for (var n = root; n && n !== document.body; n = n.parentElement) {
      if ((n.scrollHeight || 0) - (n.clientHeight || 0) > 4) { el = n; break; }
    }
    return el;
  }

  // The env fields common to the log walk and the list walk: reading/restoring one scroller ``el`` and
  // the shared harvest + settle. Each caller adds its own scroll + read fields (scrollUp/oldestEpoch, or
  // scrollDown/visibleConvs).
  function scrollEnv(el) {
    return {
      hasContainer: function () { return !!el; },
      focused: userViewing,
      scrollTop: function () { return el ? el.scrollTop : 0; },
      scrollHeight: function () { return el ? el.scrollHeight : 0; },
      restore: function (top) { if (el) el.scrollTop = top; },
      harvest: function () { harvest(); },
      // Resolve once scrollHeight holds steady for two consecutive polls (past a minimum, so a lagging
      // load is not read as "done") or the tick cap is hit -- the "Loading…" clearing without reading it.
      // Paced by bgTick (worker, not tab-throttled) so the cap is real-time in a background tab (a2795 M22).
      settle: function () {
        return new Promise(function (resolve) {
          var last = -1, stable = 0, ticks = 0;
          (function poll() {
            var c = el ? el.scrollHeight : 0;
            if (c === last) stable++; else { stable = 0; last = c; }
            ticks++;
            if ((stable >= 2 && ticks >= WALKBACK_SETTLE_MIN) || ticks >= WALKBACK_SETTLE_TICKS) { resolve(); return; }
            bgTick(WALKBACK_SETTLE_MS).then(poll);
          })();
        });
      }
    };
  }

  // One bounded walk-back pass over whatever thread is open now, driving bentoMsgrWalkBack with the live
  // (virtualized) log. The window of articles is harvested every step; this only scrolls and restores.
  // Returns the counts-only {steps, harvested, restored}; shared by the walk-back timer and the backfill.
  function walkBackPass(maxSteps, superseded) {
    var main = q(document, '[role="main"]');
    var el = nearestScroller(main ? q(main, '[role="log"]') : null);
    var env = scrollEnv(el);
    if (superseded) env.superseded = superseded; // the backfill's generation guard; omitted for the standalone walk
    env.oldestEpoch = oldestArticleEpoch;
    env.scrollUp = function () { if (el) { el.scrollTop = 1; el.scrollTop = 0; } }; // nudge the top to re-load
    var floorEpoch = Math.floor(Date.now() / 1000) - WALKBACK_FLOOR_DAYS * 86400;
    return bentoMsgrWalkBack(env, { maxSteps: maxSteps || WALKBACK_MAX_STEPS, floorEpoch: floorEpoch });
  }

  // The walk-back timer: only when a thread is open and Scott is away, and never during a backfill sweep
  // (which runs its own per-conversation walk-back). Reports a counts-only diag (steps, harvests).
  function runWalkBack() {
    if (walkingBack || backfilling || actionBusy || !openConvId() || userViewing()) return;
    walkingBack = true;
    var gen = backfillGen;
    walkBackPass(0, function () { return gen !== backfillGen; }).then(function (r) {
      walkingBack = false;
      chrome.runtime.sendMessage(
        { type: "BENTO_DIAG", diag: { type: "messenger-walkback", steps: r.steps, harvested: r.harvested, restored: r.restored ? 1 : 0, host: location.host } },
        function () { void chrome.runtime.lastError; }
      );
    }, function () {
      walkingBack = false;
      // A failed walk-back (a rejection in the pass) surfaces as a content-free diag -- a numeric flag,
      // never the error text -- so a broken pass is observable instead of silently dropped, matching backfill.
      chrome.runtime.sendMessage(
        { type: "BENTO_DIAG", diag: { type: "messenger-walkback", failed: 1, host: location.host } },
        function () { void chrome.runtime.lastError; }
      );
    });
  }
  setInterval(runWalkBack, WALKBACK_INTERVAL_MS);

  // --- Who reacted: read the Reactions dialog (a2898) --------------------------------------
  // The inline badge gives counts only; the names live in the dialog the badge opens. While Scott is AWAY (never
  // in his view, so no dialog he could see flash), open each reacted message's dialog one at a time, read who
  // reacted, cache it against the message, close the dialog, and let the next harvest fold the names into that
  // message's stored reactions (scrapeOpen). Capped per pass and gated like the walk-back, so it never races
  // Scott or an action and is never rapid. Read-only: it opens and closes the dialog, it never reacts.
  var REACTOR_CAPTURE_INTERVAL_MS = 90 * 1000;
  var REACTOR_DIALOG_TRIES = 25;   // ~2s (x APPLY_MENU_SETTLE_MS) for the dialog to render after the badge click
  var REACTOR_MAX_PER_PASS = 3;    // a few messages per pass -- deliberate, not rapid automation
  var REACTOR_CACHE_MAX = 500;     // bound the per-mid cache so a long session can't grow it without limit

  // The open-log articles whose reactions still have names to read: a non-empty inline badge whose emoji set
  // differs from what we last cached for that message. [{art, mid, sig}], capped at ``cap``.
  function reactorTargets(cap) {
    var arts = document.querySelectorAll('[role="main"] [role="log"] [role="article"]');
    var out = [];
    for (var i = 0; i < arts.length && out.length < cap; i++) {
      var mid = articleMid(arts[i]);
      if (!mid) continue;
      var reactions = articleReactions(arts[i]);
      if (!reactions) continue;
      var sig = bentoMsgrReactionSig(reactions);
      var cached = msgrReactors[mid];
      if (cached && cached.sig === sig) continue; // already read for this exact reaction set
      out.push({ art: arts[i], mid: mid, sig: sig });
    }
    return out;
  }

  // Open one article's Reactions dialog, read who reacted into {emoji:[names]}, and ALWAYS leave the dialog
  // closed (its own Close/Done, else Escape -- a synthetic Escape may not dismiss a Messenger dialog, a2795 M21).
  function readOneReactorDialog(art) {
    // The badge that opens the "who reacted" dialog -- NOT the "React with an emoji" picker. Messenger labels it
    // "See who reacted" (the string parseReactions is tested against); fall back to an "N reactions" label.
    var badge = controlMatching(art, /see who reacted/i) || controlMatching(art, /^\s*\d+\s+reactions?\b/i);
    if (!badge || !clickControl(badge)) return Promise.resolve({});
    return pollFor(function () { return q(document, '[role="dialog"]'); }, REACTOR_DIALOG_TRIES).then(function (dialog) {
      var names = dialog ? bentoMsgrReadReactorDialog(dialog) : {};
      var closeBtn = dialog ? dialogStepTarget(dialog, /^\s*(close|done)\s*$/i) : null;
      if (!(closeBtn && realClick(closeBtn))) closeMenu();
      return bgTick(APPLY_MENU_SETTLE_MS).then(function () {
        if (q(document, '[role="dialog"]')) closeMenu();
        return names;
      });
    });
  }

  // One capture pass: only while a thread is open, Scott is away, and nothing else is driving the tab. Reads a
  // few messages' Reactions dialogs serialized behind any running job, caches the names (even {} -- so a set that
  // names nobody is not reopened), then harvests so the names reach the server through the normal reactions path.
  function captureReactorsPass() {
    if (actionBusy || backfilling || walkingBack || !openConvId() || userViewing()) return;
    var targets = reactorTargets(REACTOR_MAX_PER_PASS);
    if (!targets.length) return;
    runTabJob(function () {
      var i = 0;
      return (function next() {
        if (i >= targets.length || userViewing()) return Promise.resolve(); // Scott came back -> don't open a dialog
        var t = targets[i++];
        if (!t.art.isConnected) return next();
        return readOneReactorDialog(t.art).then(function (byEmoji) {
          if (Object.keys(msgrReactors).length >= REACTOR_CACHE_MAX) msgrReactors = Object.create(null);
          msgrReactors[t.mid] = { sig: t.sig, reactors: byEmoji };
          return bgTick(APPLY_MENU_SETTLE_MS).then(next);
        });
      })().then(function () { harvest(); });
    });
  }
  setInterval(captureReactorsPass, REACTOR_CAPTURE_INTERVAL_MS);

  // --- Conversation-list backfill (a2795) -------------------------------------------------
  // Most threads only ever show their one-line list preview because Scott never opened them, so the
  // server holds a single L-row and no real bubbles. While he is away this enumerates the whole
  // virtualized list, then opens each conversation (skipping unread ones -- opening marks a chat read)
  // so the scrape + a walk-back pass fill in its messages, then returns him to where he was. The only
  // click is on a conversation row; it never touches a menu, a button, or his active tab.

  // The conversation-list anchor for a conversation id, or null. Reuses the list's /t/ + /e2ee/t/ map.
  function convAnchor(cid) {
    var links = listLinks();
    for (var i = 0; i < links.length; i++) {
      if (bentoMsgrConvIdFromHref(attr(links[i], "href")) === cid) return links[i];
    }
    return null;
  }

  // The conversations currently rendered in the list, each {cid, unread}. A row is unread when it carries
  // the visually-hidden leaf "Unread message:" (bold/blue is unreliable); an unread row is never opened,
  // since opening marks it read. Folder rows carry no /t/ link, so listLinks already excludes them.
  function visibleConvs() {
    var links = listLinks();
    var out = [];
    for (var i = 0; i < links.length; i++) {
      var cid = bentoMsgrConvIdFromHref(attr(links[i], "href"));
      if (!cid) continue;
      var row = links[i].closest ? links[i].closest('[role="row"]') : null;
      var scope = row || links[i];
      var unread = false;
      var spans = scope.querySelectorAll("span");
      for (var j = 0; j < spans.length; j++) {
        if (text(spans[j]) === "Unread message:") { unread = true; break; }
      }
      // whenText + pinned so the walk can compute its deep removal floor (bentoMsgrRemovalFloor): the oldest
      // drawn row's time bounds the authoritative sweep so it reaches chats deleted below the recent window
      // without a wrong removal of a virtualised row (a2884). A pin sits out of recency order -> excluded there.
      out.push({ cid: cid, unread: unread, whenText: whenText(scope), pinned: rowPinned(row, links[i]) });
    }
    return out;
  }

  // Enumerate every conversation by scrolling the virtualized list, driving bentoMsgrListWalk with the
  // live list, resolving the ordered [{cid, unread}]. Re-scrolling the whole list every tick (~40s)
  // starved the sweep, so this enumerates only on the first tick and every BACKFILL_RESCAN_EVERY ticks
  // thereafter (to catch new or newly-read chats); otherwise it reuses the cached catalog so a tick spends
  // its time OPENING chats, not re-scrolling. Restores the list's scroll position whenever it does scroll.
  // The chat list's scroller ([role=grid][aria-label=Chats]), falling back to the first grid, or null.
  function chatListScroller() {
    var grid = q(document, '[role="grid"][aria-label="Chats"]') || q(document, '[role="grid"]');
    return nearestScroller(grid);
  }

  function enumerateForBackfill(superseded) {
    backfillSweeps++;
    if (backfillCatalog && backfillSweeps % BACKFILL_RESCAN_EVERY !== 0) {
      return Promise.resolve(backfillCatalog);
    }
    var env = chatListEnv();
    if (superseded) env.superseded = superseded; // stop enumerating if a newer pass has started (M22)
    // observed_at: the START of this scrolling list walk, before its first row read, not when it posts at the
    // end (a2985) -- the walk scrolls the virtualized list for many seconds, and the whole enumeration is one
    // read. view is "inbox": it scrolls the real Chats grid (chatListScroller).
    var observedAt = Bento.observedAt(Date.now());
    var view = listViewState();
    return bentoMsgrListWalk(env, LIST_WALK_MAX_STEPS).then(function (r) {
      backfillCatalog = r.convs;
      // Authoritative Messenger placement read (a2795 A01, a2884): the conversation ids this walk enumerated.
      // The server brings back any archived chat now back in Chats, then drops any inbox thread the walk did not
      // see (gone at the source), under its own guards. ``floor`` is the walk's deepest drawn instant (the oldest
      // drawn row, rounded up), so a PARTIAL walk sweeps only what it covered: a deep walk reaches a chat deleted
      // below the recent window, and removes nothing below where it reached. A COMPLETE walk reached the list's
      // bottom, so it is authoritative over the WHOLE list at any size -- a genuinely small inbox (Prime live: 7
      // chats) must still sweep what Scott deleted, so the INBOX_SWEEP_MIN size floor gates only the partial walk,
      // never a complete one. A complete walk sends complete=true and the server sweeps every unseen thread.
      var cids = r.convs.map(function (c) { return c.cid; }).filter(Boolean);
      var floor = bentoMsgrRemovalFloor(r.convs, new Date());
      if ((r.complete && cids.length) || (r.convs.length >= INBOX_SWEEP_MIN && floor !== null)) {
        var payload = {
          type: "BENTO_INBOX_TRUTH", account: MESSENGER_ACCOUNT, source: "messenger",
          authoritative_threads: cids, complete: r.complete, observed_at: observedAt, view: view
        };
        if (floor !== null) payload.floor = floor;
        chrome.runtime.sendMessage(payload, function () { void chrome.runtime.lastError; });
      }
      return r.convs;
    });
  }

  // The live chat list as a bentoMsgrListWalk env.
  function chatListEnv() {
    var el = chatListScroller();
    var env = scrollEnv(el);
    // Scroll the LAST rendered conversation row into view to load the next window -- setting scrollTop on a
    // guessed scrollable ancestor did not move the live list (the first scrollable ancestor is not the list's);
    // scrollIntoView on a real row element does (a2795 QE B05, Prime's live method).
    env.scrollDown = function () {
      var links = listLinks();
      var last = links.length ? links[links.length - 1] : null;
      if (last && last.scrollIntoView) last.scrollIntoView({ block: "end" });
      else if (el) el.scrollTop = el.scrollTop + (el.clientHeight || 400);
    };
    // A fixed settle: the virtualized list's scrollHeight barely moves, so the scrollHeight-stability wait
    // returned too early. Give the next window ~900ms to render (Prime's live timing). bgTick-paced so a
    // throttled background tab still waits ~900ms of real time, not a clamped minute (a2795 M22).
    env.settle = function () { return bgTick(LIST_WALK_SETTLE_MS); };
    env.visibleConvs = visibleConvs;
    // Jump to the newest row before the walk, so its drawn set is a top-contiguous prefix and its removal floor
    // can be trusted (a2884); scrollRowIntoView uses the same reset-to-top before a downward scan.
    env.toTop = function () { if (el) el.scrollTop = 0; };
    return env;
  }

  // Resolve true once ``cid`` is the open conversation and at least one article has rendered, or false after
  // the cap -- so a row that won't open is skipped rather than hanging the sweep. Paced by bgTick (worker, not
  // tab-throttled), so the cap is ~3s of real time even in a long-hidden background tab (a2795 M22).
  function settleOpen(cid) {
    return new Promise(function (resolve) {
      var ticks = 0;
      (function poll() {
        if (openConvId() === cid && q(document, '[role="main"] [role="article"]')) { resolve(true); return; }
        if (++ticks >= BACKFILL_OPEN_TICKS) { resolve(false); return; }
        bgTick(BACKFILL_SETTLE_MS).then(poll);
      })();
    });
  }

  // Scroll the virtualized Chats list (bounded) until conversation ``cid``'s row renders, resolving its
  // anchor or null. Only ~21 rows exist in the DOM at once, so a row deeper in the catalog must be scrolled
  // in before it can be acted on -- the row menu (archive/mute/delete), the open-to-react/reply path and the
  // sweep all need it (a2795 live-QE #16). Does NOT click: a row-menu action must not open the chat (that
  // would mark it read).
  function scrollRowIntoView(cid) {
    // A row already drawn is found in the CURRENT DOM with NO scroll: a row Scott has in view (near the top, or
    // wherever his list sits) must never be lost to the reset-to-top that follows -- that was reported live as a
    // drawn row coming back "messenger row not rendered" (a2884, Prime live). Try that first, both plain /t/ and
    // /e2ee/t/ (convAnchor matches either), and only hunt when it isn't drawn.
    // Resolves {row, complete}: ``row`` is the anchor or null; ``complete`` is true when the whole list was seen
    // (the row was found, or the walk reached the bottom without it), false only when the hop cap was hit first.
    // The caller uses ``complete`` to tell "already gone from a fully-walked list" from "not surfaced yet" (a2884).
    var here = convAnchor(cid);
    if (here) return Promise.resolve({ row: here, complete: true });
    var env = chatListEnv();
    // Start the hunt at the TOP, then page DOWN: the row may be ABOVE where the list sits (a2795 #16b). Page DOWN
    // by scrolling the LAST rendered row into view (env.scrollDown), NOT by writing scrollTop -- setting scrollTop
    // does NOT move Messenger's virtualized list, only scrollIntoView on a real row does (a2795 B05). The old hunt
    // wrote scrollTop, so a row below the window was never surfaced and every action on it held (a2884, Prime live).
    if (!env.hasContainer()) return Promise.resolve({ row: convAnchor(cid), complete: true });
    // The bottom is several scrolls in a row that draw NO conversation not seen before, as in bentoMsgrListWalk.
    // The number of drawn rows says nothing: Messenger keeps about 21 however far down it is, so "as many as last
    // time" ended the hunt after one page, called the chats below missing, and let their archives pass for done (a2899).
    env.toTop();
    var seen = Object.create(null);
    var hops = 0, stale = 0, started = Date.now();
    function unseen() {
      return listLinks().map(function (link) { return bentoMsgrConvIdFromHref(attr(link, "href")); })
        .filter(function (c) { return c && !seen[c]; });
    }
    function reach() {
      var a = convAnchor(cid);
      if (a) return { row: a, complete: true };
      var more = unseen();
      more.forEach(function (c) { seen[c] = true; });
      stale = more.length ? 0 : stale + 1;
      if (stale >= HUNT_END_STALE) return { row: null, complete: listLinks().length > 0 };
      if (++hops > LIST_WALK_MAX_STEPS || Date.now() - started > HUNT_MAX_MS) return { row: null, complete: false };
      env.scrollDown();
      // Go on as soon as the list draws a conversation not seen yet, LIST_WALK_SETTLE_MS at most.
      return pollFor(function () { return convAnchor(cid) || unseen().length; },
        Math.ceil(LIST_WALK_SETTLE_MS / APPLY_MENU_SETTLE_MS)).then(reach);
    }
    return env.settle().then(reach);
  }

  // Open a conversation by clicking its list row, scrolling the virtualized list to surface it first.
  // Resolves whether it opened, or null when it has no row; nudges an add-only scrape when it does open.
  // ``superseded`` is the backfill's guard: once its pass is over, the row is found but never clicked.
  function openConvRow(cid, superseded) {
    return scrollRowIntoView(cid).then(function (found) {
      var a = found.row;
      if (!a) return null;
      if (superseded && superseded()) return false;
      try { a.click(); } catch (e) { void e; return false; }
      return settleOpen(cid).then(function (ok) {
        if (ok) harvest();
        return ok;
      });
    });
  }

  // Second door for a LISTED chat whose row-click never proved the pane -- most often the URL leading the pane on
  // a switch, so the row opened (openConvId === cid) while the active-row/log identity hadn't caught up yet. Go
  // straight to the chat's own URL (the list anchor's href, so an /e2ee/t/ chat keeps its e2ee path), then wait
  // for the PANE to prove it (provenOpenConvId), NEVER the URL -- acting on the URL alone is the a2795 Sev1 bug.
  // Resolves whether the pane proved the chat. Waits longer than settleOpen so a slow pane switch still lands.
  function openByUrl(cid) {
    var a = convAnchor(cid);
    var href = a ? (attr(a, "href") || "") : "";
    if (openConvId() !== cid && href) navTo(href);
    return new Promise(function (resolve) {
      var ticks = 0;
      (function poll() {
        if (provenOpenConvId() === cid) { harvest(); resolve(true); return; }
        if (++ticks >= OPEN_BY_URL_TICKS) { resolve(false); return; }
        bgTick(BACKFILL_SETTLE_MS).then(poll);
      })();
    });
  }

  // --- Archived conversations: the /archived/ list and its row menu (a2795) --------------------------
  // An archived chat has NO row in the Chats list, and its /t/ or /e2ee/t/ URL renders "Selected chat deleted"
  // (Prime live-QE). The live door is the Archived list at /archived/, whose rows link "/archived/t/<id>/" and
  // whose row menu ("More options for <name>") offers exactly "Unarchive chat" and "Delete chat" -- so
  // unarchive is driven HERE, never from the Chats list or the open conversation, and never near "Delete chat".
  function navTo(path) {
    var a = document.createElement("a");
    a.href = path;
    a.style.display = "none";
    document.body.appendChild(a);
    try { a.click(); } catch (e) { void e; }
    if (a.remove) a.remove();
  }
  // /requests/ and /archived/ are FULL navigations on messenger.com, so the content script that navigated there
  // is destroyed -- a reload (Scott's, or the extension's self-reload), or the requests walk's own navigation,
  // can leave the fresh script sitting on one of those views, which has NO Chats list, so every backfill tick
  // gates on reason 4 for good: the tab is stranded (a2795 M22, Prime live). A walk persists where it started so
  // the fresh script can return there; rescueStrandedView is the fallback that puts any other stranded tab back
  // on the chat list.
  function persistReturnPath(p) {
    try { sessionStorage.setItem(MSGR_RETURN_PATH_KEY, p || "/"); } catch (e) { void e; }
  }
  function clearReturnPath() {
    try { sessionStorage.removeItem(MSGR_RETURN_PATH_KEY); } catch (e) { void e; }
  }
  function requestsWalkPending() {
    try { return sessionStorage.getItem(MSGR_WALK_PENDING_KEY) === "1"; } catch (e) { void e; return false; }
  }
  // A Bento action (unarchive, or a delete checking the archived copy) took this tab to /archived/ and hasn't
  // finished. The page load ended the script that asked, so the same action comes round again to this page. The
  // marker carries the conversation id so the apply listener and the worker can tell the continuation of THIS
  // check from a fresh action that merely happens to land on /archived/.
  function setArchivedNav(cid) {
    try { sessionStorage.setItem(MSGR_ARCHIVED_NAV_KEY, (cid || "") + "|" + Date.now()); } catch (e) { void e; }
  }
  function archivedNavPending() {
    try { return Date.now() - Number((sessionStorage.getItem(MSGR_ARCHIVED_NAV_KEY) || "").split("|")[1] || 0) < MSGR_ARCHIVED_NAV_MS; } catch (e) { void e; return false; }
  }
  function archivedNavCid() {
    try { return archivedNavPending() ? (sessionStorage.getItem(MSGR_ARCHIVED_NAV_KEY) || "").split("|")[0] : ""; } catch (e) { void e; return ""; }
  }
  // Return a tab stranded on /requests/ or /archived/ to the chat list -- the persisted start, else "/" -- but
  // only when it is safe: no Bento action is mid-flight, no requests walk or archived-nav is mid-resume (they return on their own),
  // and Scott isn't looking. Returns true if it navigated.
  function rescueStrandedView() {
    var stranded = location.pathname.indexOf("/requests") === 0 || location.pathname.indexOf("/archived") === 0;
    if (!stranded || actionBusy || requestsWalkPending() || archivedNavPending() || userViewing()) return false;
    var back = "";
    try { back = sessionStorage.getItem(MSGR_RETURN_PATH_KEY) || ""; } catch (e) { void e; }
    clearReturnPath();
    navTo(back && back.indexOf("/requests") !== 0 && back.indexOf("/archived") !== 0 ? back : "/");
    return true;
  }
  // The archived chats drawn: real rows only, since the left rail's Archive link carries a chat's id too. A row is
  // known by its list as well as its address, in case an end-to-end-encrypted one has another (a2916).
  function archivedRows() {
    return Array.prototype.filter.call(document.querySelectorAll('a[href*="/t/"]'), function (a) {
      var grid = a.closest('[role="row"]') && a.closest('[role="grid"]');
      return !!grid && (attr(a, "href").indexOf("/archived/") !== -1 || attr(grid, "aria-label") === "Archived chats");
    });
  }
  function archivedRowAnchor(cid) {
    return archivedRows().filter(function (a) { return bentoMsgrConvIdFromHref(attr(a, "href")) === cid; })[0] || null;
  }
  // The Archived list itself ([role=grid][aria-label="Archived chats"]), never the stale Chats grid.
  function archivedGrid() {
    return q(document, '[role="grid"][aria-label="Archived chats"]');
  }
  // The Archived view has actually ROUTED and rendered: the URL is /archived/ AND its grid (or a row link) is
  // present. navTo kicks an async SPA route, so we must wait for this before searching (a2795, Prime live-QE).
  function archivedViewReady() {
    return location.pathname.indexOf("/archived") === 0
      && !!(archivedGrid() || archivedRows().length);
  }
  // Go to /archived/ (if not already there) and scroll ITS list until this conversation's row appears. Resolves
  // {row}, or {missing: true} once the whole list has loaded without it, or {} when that can't be told yet: the
  // grid is drawn seconds before its rows, so an empty list is still a loading one unless it says it has none. One
  // that never says so, yet stays empty to the end with nothing loading, is {empty: true}: see emptyArchive (a2923).
  // Messenger's lists move only when a real row is scrolled into view (a2795 B05). The list may stand anywhere, so it
  // is taken to its top first: only a look from there to the end says a chat is missing (a2916).
  function waitArchivedRow(cid) {
    if (location.pathname.indexOf("/archived") !== 0) navTo("/archived/");
    return new Promise(function (resolve) {
      var ticks = 0, still = 0, empty = 0, seen = Object.create(null), climbing = true;
      (function reach() {
        empty = location.pathname.indexOf("/archived") === 0 && archivedGrid() && !archivedRows().length
          && !q(archivedGrid(), '[data-visualcompletion="loading-state"]') ? empty + 1 : 0;
        if (archivedViewReady()) {
          var a = archivedRowAnchor(cid);
          if (a) { resolve({ row: a }); return; }
          var grid = archivedGrid();
          var rows = archivedRows();
          var fresh = rows.filter(function (row) { return !seen[attr(row, "href")]; });
          fresh.forEach(function (row) { seen[attr(row, "href")] = true; });
          var loading = grid && q(grid, '[data-visualcompletion="loading-state"]');
          still = fresh.length || loading ? 0 : still + 1;
          var none = grid && /^\s*no archived chats/i.test(text(grid));
          if (climbing && (rows.length || none) && still >= ARCHIVED_TOP_TICKS) {
            climbing = false;
            still = 0;
            seen = Object.create(null);
          }
          if (!climbing && still >= ARCHIVED_STILL_TICKS) { resolve({ missing: true }); return; }
          var scroller = climbing && nearestScroller(grid);
          if (scroller) scroller.scrollTop = 0;
          var next = rows[climbing ? 0 : rows.length - 1];
          if (next && next.scrollIntoView) next.scrollIntoView({ block: climbing ? "start" : "end" });
        }
        if (++ticks >= ARCHIVED_FIND_TICKS) { resolve(empty >= ARCHIVED_EMPTY_TICKS ? { empty: true } : {}); return; }
        bgTick(BACKFILL_SETTLE_MS).then(reach);
      })();
    });
  }
  // One more look for ``cid`` found the archived list empty without a word. Whether that settles it: one such list may
  // only have been slow, so it takes ARCHIVED_EMPTY_LOOKS of them, and the tab leaves the list between two. Held for
  // good instead, the delete gave up after an hour and the chat came back (a2923).
  // Counted in the extension's storage, as the deletes are: the next look may be in another Messenger tab.
  function emptyArchive(cid) {
    return emptyLooks().then(function (all) {
      var looks = (all[cid] && Date.now() - all[cid].at < ARCHIVED_EMPTY_MS ? all[cid].looks : 0) + 1;
      if (looks < ARCHIVED_EMPTY_LOOKS) all[cid] = { looks: looks, at: Date.now() };
      else delete all[cid];
      return keepEmptyLooks(all).then(function () { return looks >= ARCHIVED_EMPTY_LOOKS; });
    }).catch(function (e) { void e; return false; }); // no storage: then it is never settled this way
  }
  function forgetEmptyArchive(cid) {
    return emptyLooks().then(function (all) {
      if (!(cid in all)) return undefined;
      delete all[cid];
      return keepEmptyLooks(all);
    }).catch(function (e) { void e; });
  }
  function emptyLooks() {
    return Promise.resolve().then(function () { return chrome.storage.local.get(ARCHIVED_EMPTY_KEY); })
      .then(function (kept) { return kept[ARCHIVED_EMPTY_KEY] || {}; });
  }
  function keepEmptyLooks(all) {
    var kept = {};
    kept[ARCHIVED_EMPTY_KEY] = all;
    return chrome.storage.local.set(kept);
  }
  // Resolve true once a conversation's row has left its list and stayed away long enough for Messenger to have
  // saved the move, null if that hasn't happened by the cap. ``listed`` says whether the row is there.
  function rowMoved(listed) {
    var gone = 0;
    return pollFor(function () {
      gone = listed() ? 0 : gone + 1;
      return gone >= MOVED_SAVED_TRIES;
    }, MOVED_GONE_TRIES);
  }
  // Take the tab back from /archived/ to where the action found it, once its answer has had time to reach the
  // worker: this is a page load too. A tab Scott had put on /archived/ himself stays there.
  function leaveArchived() {
    if (!archivedNavPending()) return;
    var back = "";
    try {
      back = sessionStorage.getItem(MSGR_RETURN_PATH_KEY) || "";
      sessionStorage.removeItem(MSGR_ARCHIVED_NAV_KEY);
    } catch (e) { void e; }
    bgTick(APPLY_MENU_SETTLE_MS * 3).then(function () {
      if (location.pathname.indexOf("/archived") !== 0 || actionBusy) return; // rescueStrandedView returns it later
      clearReturnPath();
      navTo(back || "/");
    });
  }
  // Drive the archived row's menu. ``control.label`` is the item to click ("Unarchive chat"); ``control.exclude``
  // guards it off "Delete chat". REAL pointer clicks -- these buttons ignore a synthetic .click(). Codes match
  // driveRowAction: 0 clicked, 1 dry-run found, 2 not found, 3 could-not-reach-list (hold/retry), 4 click-failed.
  // IDEMPOTENT: a chat with no row on a fully loaded archived list is already unarchived -> report done, never
  // retry, so a duplicate/stale unarchive can't loop forever re-navigating tabs (a2795, Prime live-QE).
  // Going to /archived/ is a page load, so the first call usually dies there and the next one finds the page ready.
  // Until it has an answer the tab stays on /archived/; then it goes back to where it was.
  function driveUnarchive(cid, control, dryRun) {
    if (location.pathname.indexOf("/archived") !== 0) {
      persistReturnPath(location.pathname + location.search);
      setArchivedNav(cid);
    }
    return waitArchivedRow(cid).then(function (found) {
      if (found.missing) return dryRun ? 1 : 0;
      var row = found.row && found.row.closest ? found.row.closest('[role="row"]') : null;
      if (!row) return 3;
      return openRowMenu(found.row, cid, control, realClick).then(function (menu) {
        if (menu.code) return menu.code;
        if (dryRun) { closeMenu(); return 1; } // found + label-checked, never click on dry-run
        if (!realClick(menu.item)) return 8;
        return rowMoved(function () { return archivedRowAnchor(cid); }).then(function (gone) { return gone ? 0 : 3; });
      });
    }).then(function (code) {
      if (code !== 3) leaveArchived();
      return code;
    });
  }

  // Return Scott to the conversation that was open when the sweep began. When none was open (he was on the chat
  // list), the sweep's conversation-opens have left the tab on the last one, so navigate back to "/" to put the
  // list back where he left it -- reported as restored (a2795 M22: restored=0 was this no-conversation case).
  function restoreConv(cid) {
    if (!cid) {
      if (openConvId()) navTo("/"); // a sweep opened chats off the list view -> return to the list
      return Promise.resolve(true);
    }
    var a = convAnchor(cid);
    if (!a) return Promise.resolve(false);
    try { a.click(); } catch (e) { void e; return Promise.resolve(false); }
    return settleOpen(cid);
  }

  // --- /requests/ both-tab walk (a2795 M22) ---------------------------------------------------------------
  // Messenger keeps message requests on /requests/ under a [role=tablist] whose two [role=tab]s, "You may know"
  // and "Spam", re-render the one [role=grid][aria-label="Requests"] in place. Reading only whichever tab Scott
  // last left open misses the other and never learns a request was accepted or declined, so a flag stuck
  // forever. This walk visits BOTH tabs, collects each row's conversation id and class, and posts the complete
  // set to the reconcile, which sets each class and clears any flag no longer present (Prime live-QE map).
  function requestsGrid() { return q(document, '[role="grid"][aria-label="Requests"]'); }
  function requestsTab(name) {
    var tabs = document.querySelectorAll('[role="tab"]');
    for (var i = 0; i < tabs.length; i++) {
      if ((text(tabs[i]) || "").trim().toLowerCase() === name) return tabs[i];
    }
    return null;
  }
  // Collect every conversation id currently rendered in the Requests grid under class ``cls`` into ``map``. A
  // "<name> left the group" row counts too: nearly all of the Spam tab is those, and leaving them out would clear the
  // flag of chats that are still there. The server only marks chats it already holds, so none is added by this. The
  // empty-state row links to settings, not /requests/t/, so it is naturally ignored.
  function collectRequestRows(cls, map) {
    var grid = requestsGrid();
    var anchors = grid ? grid.querySelectorAll('a[href*="/requests/t/"]') : [];
    for (var i = 0; i < anchors.length; i++) {
      var cid = bentoMsgrConvIdFromHref(attr(anchors[i], "href"));
      if (cid && !map[cid]) map[cid] = cls;
    }
    return anchors[anchors.length - 1];
  }
  // Select one Requests tab (synthetic .click switches it -- Prime live-QE) and read its list to the end. Messenger
  // adds a few rows every couple of seconds as the last one comes into view, and shows grey placeholder rows for as
  // long as more are to come; an empty tab still has one row saying so. So the end is rows with no placeholders.
  // Resolves true once that has held, false if it never came or ``stopped`` says to leave off.
  function walkRequestTab(name, cls, map, stopped) {
    var tab = requestsTab(name);
    if (!tab) return Promise.resolve(false);
    if (attr(tab, "aria-selected") !== "true") { try { tab.click(); } catch (e) { void e; } }
    return new Promise(function (resolve) {
      var ticks = 0;
      var still = 0;
      (function step() {
        if (stopped() || ++ticks > REQUESTS_TAB_TICKS) { resolve(false); return; }
        var cur = requestsTab(name);
        var grid = cur && attr(cur, "aria-selected") === "true" ? requestsGrid() : null;
        var last = grid ? collectRequestRows(cls, map) : null;
        var ended = grid && q(grid, '[role="row"]') && !q(grid, '[data-visualcompletion="loading-state"]');
        still = ended ? still + 1 : 0;
        if (still >= REQUESTS_STILL_TICKS) { resolve(true); return; }
        if (last && !ended && last.scrollIntoView) last.scrollIntoView({ block: "end" });
        bgTick(BACKFILL_SETTLE_MS).then(step);
      })();
    });
  }
  // Take the next /requests/ walk slot: resolves true, with the time recorded, when one is due. The walk reloads
  // this tab, so anything that can't be read or recorded counts as not due. Shared across tabs, but only the
  // backfill-lease holder ever walks, so there is no cross-tab race (a2795 M22).
  function claimRequestsWalk() {
    return Promise.resolve().then(function () {
      return chrome.storage.local.get(REQUESTS_WALK_TS_KEY);
    }).then(function (got) {
      if (Date.now() - (Number(got[REQUESTS_WALK_TS_KEY]) || 0) < REQUESTS_WALK_INTERVAL_MS) return false;
      var stamp = {};
      stamp[REQUESTS_WALK_TS_KEY] = Date.now();
      return chrome.storage.local.set(stamp).then(function () { return true; });
    }).catch(function (e) { void e; return false; });
  }
  // Counts-only diag: whether the walk ran (posted/complete/count) or WHY it was skipped (a numeric reason, so
  // a run that never fires is diagnosable): 3 Scott viewing, 6 a job of his is running, 7 not due yet.
  function requestsWalkDiag(fields) {
    fields.type = "messenger-requests-walk";
    fields.host = location.host;
    chrome.runtime.sendMessage({ type: "BENTO_DIAG", diag: fields }, function () { void chrome.runtime.lastError; });
  }
  function postMessengerRequestsReconcile(classMap, complete, observedAt) {
    chrome.runtime.sendMessage(
      {
        type: "BENTO_INBOX_TRUTH",
        account: MESSENGER_ACCOUNT,
        source: "messenger",
        request_classes: classMap,
        complete: complete,
        // observed_at: the START of the /requests/ both-tab walk (a2985), passed by the caller; view
        // "requests" -- this read is the Requests grid, never the inbox, so it must not look like inbox truth.
        observed_at: observedAt,
        view: "requests",
      },
      function () { void chrome.runtime.lastError; }
    );
  }
  // Start a requests walk. /requests/ is a FULL navigation on messenger.com, so THIS script dies the moment we
  // go there; the walk itself runs in the fresh script that loads on /requests/ (resumeRequestsWalk). So persist
  // the intent and where to return, beacon it, then navigate. Only ever called while Scott is away, with the
  // slot already claimed (a failed resume won't re-trigger for the interval) (a2795 M22, Prime live).
  function triggerRequestsWalk() {
    persistReturnPath(location.pathname + location.search);
    try { sessionStorage.setItem(MSGR_WALK_PENDING_KEY, "1"); } catch (e) { void e; }
    requestsWalkDiag({ started: 1 }); // a started with no later posted localises a walk that died mid-/requests/
    navTo("/requests/");
  }

  // Resume a pending requests walk in the fresh script the /requests/ navigation loaded. Waits for the grid (tab
  // switches within /requests/ are same-page, so this script survives them), walks both tabs, posts the
  // authoritative {cid: class} map (complete only when BOTH settled), then returns to the saved path. Every wait
  // is bgTick-bounded and it ALWAYS clears the intent, so the tab is never left stranded. No-op unless a walk is
  // pending, we are on /requests/, and Scott isn't looking. It takes half a minute, and no send or action can use the
  // tab meanwhile, so it leaves off as soon as the worker asks after one or he looks; what it read is still posted.
  function resumeRequestsWalk() {
    if (!requestsWalkPending() || location.pathname.indexOf("/requests") !== 0) return;
    var back = "";
    try { back = sessionStorage.getItem(MSGR_RETURN_PATH_KEY) || ""; } catch (e) { void e; }
    function finishWalk(fields, goBack) {
      try { sessionStorage.removeItem(MSGR_WALK_PENDING_KEY); } catch (e) { void e; }
      clearReturnPath();
      requestsWalkDiag(fields);
      if (goBack) navTo(back && back.indexOf("/requests") !== 0 ? back : "/");
    }
    // Scott is looking at /requests/ now: drop the intent and leave him be (don't yank his view). If he leaves
    // while the tab is still here, rescueStrandedView takes it home.
    if (userViewing()) { finishWalk({ skipped: 3 }, false); return; }
    var ready = 0;
    var began = Date.now();
    var stopped = function () { return userViewing() || actionBusy || probedAt >= began; };
    (function reach() {
      if (userViewing()) { finishWalk({ skipped: 3 }, false); return; }
      if (!requestsGrid() || !requestsTab("spam")) {
        if (++ready >= REQUESTS_READY_TICKS) { finishWalk({ posted: 0 }, true); return; } // never rendered -> go back
        bgTick(BACKFILL_SETTLE_MS).then(reach);
        return;
      }
      var map = Object.create(null);
      walkRequestTab("you may know", "request", map, stopped).then(function (ok1) {
        return walkRequestTab("spam", "spam", map, stopped).then(function (ok2) {
          var complete = !!(ok1 && ok2);
          // observed_at is the walk's start (began), taken before the grid was read, not now (a2985).
          postMessengerRequestsReconcile(map, complete, Bento.observedAt(began));
          finishWalk({ posted: 1, complete: complete ? 1 : 0, count: Object.keys(map).length },
            !userViewing() && !archivedNavPending()); // an archived-list action is taking the tab somewhere itself
        });
      });
    })();
  }

  // Counts-only gate diag: WHY a backfill tick did or didn't run, so a sweep that never fires is
  // diagnosable without reading any conversation. ``reason`` is a NUMBER (diag string values are redacted
  // to their length, so a code stays readable): 0 run, 1 busy, 2 walking, 3 viewing, 4 no-list, 5 no-lease.
  // ``links`` is how many list rows are rendered now.
  function backfillGate(reason, links) {
    chrome.runtime.sendMessage(
      { type: "BENTO_DIAG", diag: { type: "messenger-backfill-gate", reason: reason, links: links, host: location.host } },
      function () { void chrome.runtime.lastError; }
    );
  }

  // Ask the background worker for the single-tab backfill lease. Only the granted tab runs, so several
  // open Messenger tabs don't open the same chats at once; a stale tab (old code) never claims, so it can
  // neither hold nor block the lease. Resolves false on any messaging error (then this tab stands down).
  function claimBackfillLease() {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage({ type: "BENTO_MSGR_BACKFILL_CLAIM" }, function (resp) {
          void chrome.runtime.lastError;
          resolve(!!(resp && resp.granted));
        });
      } catch (e) { void e; resolve(false); }
    });
  }

  // One backfill sweep: only while Scott is away, never during a walk-back, only once the list has
  // rendered, and only in the tab that holds the lease. EVERY tick reports a counts-only gate diag
  // (reason it skipped, or "run"), then the sweep reports opened / unread-skipped / view-restored.
  function runBackfill() {
    // Watchdog: a sweep that set ``backfilling`` but never cleared it (a hung await in a walk/open, or a
    // throw that skipped the clear) would wedge the backfill forever. If one has been "busy" past the
    // watchdog, release it so the next tick runs -- a hung promise isn't making progress anyway.
    if (backfilling && Date.now() - backfillStartedAt > BACKFILL_WATCHDOG_MS) backfilling = false;
    // Numeric reason codes (see backfillGate): 1 busy, 2 walking, 3 viewing, 4 no-list, 6 action-in-flight,
    // -1 = proceed. An action running in this tab holds the backfill: a sweep that navigated away mid-action
    // would close the row menu / swap the open thread and break the write (a2795 live-QE #17).
    var reason = backfilling ? 1 : walkingBack ? 2 : userViewing() ? 3 : !listLinks().length ? 4 : actionBusy ? 6 : -1;
    // A tick that finds no list because the tab is stranded on /requests/ or /archived/ (a reload landed there)
    // navigates back to the chat list, so the next tick runs normally rather than gating on reason 4 forever.
    if (reason === 4 && rescueStrandedView()) { backfillGate(4, 0); return; }
    if (reason >= 0) { backfillGate(reason, listLinks().length); return; }
    backfilling = true; // reserve locally so overlapping ticks don't double-claim
    backfillStartedAt = Date.now();
    // Generation token: this pass's id. If the watchdog later frees ``backfilling`` and another tick starts a
    // newer pass, or Scott's own send or action begins (runTabJob), it bumps ``backfillGen``; every step of THIS
    // pass checks ``superseded`` and exits, so the two never open/scroll at once (a2795 M22). The predicate is
    // handed to every env the pass drives.
    var myGen = ++backfillGen;
    var superseded = function () { return myGen !== backfillGen; };
    var listEl = chatListScroller();
    var listTop = listEl ? listEl.scrollTop : 0; // return the list to where he left it, scroll and all
    // Whatever happens below -- lease denied, sweep resolved, or a rejection anywhere -- ``backfilling``
    // MUST clear, so the final then(clear, clear) is the single, unmissable release of the busy flag.
    claimBackfillLease().then(function (granted) {
      if (!granted) { backfillGate(5, listLinks().length); return; }
      if (superseded()) { backfillGate(6, listLinks().length); return; }
      backfillGate(0, listLinks().length);
      var env = {
        focused: userViewing,
        superseded: superseded, // generation guard: a newer pass stops this one at its next step (M22)
        currentCid: openConvId,
        enumerate: function () { return enumerateForBackfill(superseded); },
        done: function (cid) { return !!recentCids(BACKFILL_DONE_KEY, BACKFILL_DONE_MS)[cid]; },
        markDone: function (cid) { rememberCid(BACKFILL_DONE_KEY, BACKFILL_DONE_MS, cid); },
        openConv: function (cid) { return openConvRow(cid, superseded); },
        walkBack: function () { return walkBackPass(BACKFILL_WALK_STEPS, superseded); }, // shallow: breadth over depth
        restore: function (cid) {
          if (superseded()) return false; // whatever stopped this pass is using the view now
          return Promise.resolve(restoreConv(cid)).then(function (r) {
            if (listEl) listEl.scrollTop = listTop; // restore the list scroll the open-hunt moved
            return r;
          });
        },
        // Counts-only phase beacon so a backfill that wedges (a2795 M22 live hang) localises to a phase: the
        // last phase logged before the tab goes quiet is where it stuck. Codes: 1 enumerate, 2 enumerated,
        // 3 opening, 4 walking, 5 restore start, 6 restore resolved; ``n`` is the conv count / index.
        phase: function (code, n) {
          chrome.runtime.sendMessage(
            { type: "BENTO_DIAG", diag: { type: "messenger-backfill-phase", phase: code, n: n || 0, host: location.host } },
            function () { void chrome.runtime.lastError; }
          );
        }
      };
      return bentoMsgrBackfill(env, BACKFILL_MAX_CONVS).then(function (r) {
        chrome.runtime.sendMessage(
          { type: "BENTO_DIAG", diag: { type: "messenger-backfill", opened: r.opened, skippedUnread: r.skippedUnread, restored: r.restored ? 1 : 0, catalog: backfillCatalog ? backfillCatalog.length : 0, host: location.host } },
          function () { void chrome.runtime.lastError; }
        );
        // After a backfill, while Scott is still away and this tab holds the lease, reconcile message requests
        // if it has been at least REQUESTS_WALK_INTERVAL_MS since the last walk (timestamp survives navigation).
        // The walk navigates to /requests/ and back, so it is rate-limited and always logs why it skipped.
        if (userViewing()) { requestsWalkDiag({ skipped: 3 }); return undefined; }
        if (superseded()) { requestsWalkDiag({ skipped: 6 }); return undefined; }
        return claimRequestsWalk().then(function (due) {
          if (!due) { requestsWalkDiag({ skipped: 7 }); return; }
          if (superseded() || userViewing()) { requestsWalkDiag({ skipped: 6 }); return; }
          // Navigating to /requests/ reloads the content script (full navigation), so the walk can't run here; it
          // runs in the fresh script via resumeRequestsWalk. This only persists the intent and navigates -- THIS
          // script is about to be torn down (a2795 M22, Prime live).
          triggerRequestsWalk();
        });
      });
    }).then(function () { backfilling = false; }, function (err) {
      backfilling = false;
      // A swept-but-FAILED run (a rejection in enumerate/open/walk-back) is surfaced as a content-free diag
      // -- a numeric flag, never the error text -- so a broken sweep is observable instead of silently
      // dropped, while staying within the counts-only diagnostics contract.
      chrome.runtime.sendMessage(
        { type: "BENTO_DIAG", diag: { type: "messenger-backfill", failed: 1, host: location.host } },
        function () { void chrome.runtime.lastError; }
      );
      void err;
    });
  }
  setInterval(runBackfill, BACKFILL_INTERVAL_MS);
  setTimeout(runBackfill, 15000); // a first gate diag ~15s after load, not a minute and a half later
  // This fresh script may be the one the requests-walk navigation loaded onto /requests/: resume the walk (read
  // both tabs, post, return) if one is pending. Otherwise a reload may have stranded the tab on /requests/ or
  // /archived/ -- take it back to the chat list. A just-loaded tab isn't throttled yet, so this 3s timer fires on
  // time; resumeRequestsWalk's own waits are bgTick-bounded from there (a2795 M22, Prime live).
  setTimeout(function () { resumeRequestsWalk(); rescueStrandedView(); }, 3000);

  // --- Write channel: the conversation's own row menu (archive / mark-unread / mute) ---------------
  // The worker hands this tab a batch of queued Messenger actions via BENTO_APPLY_ACTIONS; each names a
  // messenger_thread_id and a dry_run flag. We open that conversation's "More options for <name>" menu and
  // actuate the labelled item -- but on dry_run we only FIND and label-check it, never click, so a write is
  // confirmed on the live page before it ever touches Scott's account. It never opens a chat (that would
  // mark it read) and never clicks by position. Not ready / row not rendered -> retry (the server holds).
  var APPLY_MENU_SETTLE_MS = 80;
  var APPLY_REACT_VERIFY_MS = 400; // give Messenger a beat before a message's menu is opened again
  var REACT_SHOWN_TRIES = 25;      // ~2s (x APPLY_MENU_SETTLE_MS) for a new reaction to show on its message
  var REACT_MENU_TRIES = 25;       // ~2s for a message's reaction menu to open, as for a row's: a hidden tab is slow (a2899)
  var SEND_PROOF_MS = 10000;       // how long a message has to show up in the chat after Enter
  var SEND_PROOF_POLL_MS = 250;
  var SEND_CLOCK_SLACK_S = 120;    // a bubble shows only the minute it was sent, on Messenger's clock
  var NEW_CHAT_POLL_MS = 150;      // M03: the "Start a new message" opener navigates to /new -- poll for the field
  var NEW_CHAT_FIELD_WAIT_MS = 4000; // give up on the New-message recipient field after this long
  var NEW_CHAT_QUIET_MS = 2000;      // the matches come in waves; read them once they have stopped changing this long
  var NEW_CHAT_RESULTS_WAIT_MS = 10000;
  var NEW_CHAT_OPEN_WAIT_MS = 6000;  // for the picked person's chat to be drawn
  var MENU_POLL_TRIES = 25;        // ~2s for a row's menu or its dialog; the live menu takes about 150ms
  var DELETE_VERIFY_TRIES = 100;   // ~8s for a deleted chat to leave the list
  var REPORT_TAKEN_TRIES = 100;    // ~8s for Messenger to say it has a spam report
  var DELETE_MARKS_KEY = "bentoMsgrDeletes"; // delete or report action id -> "clicked" or "gone", across reloads and tabs
  var DELETE_MARKS_MAX = 20;
  var DIALOG_STEP_TRIES = 6;       // M21: poll ~6 x APPLY_MENU_SETTLE_MS for a mute step's control to render

  function clickControl(el) {
    try { el.click(); return true; } catch (e) { void e; return false; }
  }

  // Some Messenger controls ignore a synthetic element.click() and only respond to a real pointer gesture --
  // the Mute dialog's radios and its Next/Mute buttons, and the archived row's "Unarchive chat" (a2795, Prime
  // live-QE). Dispatch the full pointer+mouse sequence, then click. Returns false only if dispatch throws.
  function realClick(el) {
    if (!el) return false;
    try {
      ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach(function (t) {
        var Ev = (t.indexOf("pointer") === 0 && typeof PointerEvent !== "undefined") ? PointerEvent : MouseEvent;
        el.dispatchEvent(new Ev(t, { bubbles: true, cancelable: true, view: window }));
      });
      return true;
    } catch (e) { void e; return false; }
  }

  function closeMenu() {
    try { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); } catch (e) { void e; }
  }

  // The LAST VISIBLE dialog control (button OR radio) matching `re`, resolving its label the way Messenger's
  // Mute dialog actually hangs it (a2795 M21, Prime live-QE):
  //  - radios are <input type=radio> with NO enclosing label and no aria-label; each names itself through
  //    aria-labelledby -> an element id whose textContent is the option text ("Until I turn it back on");
  //  - both mute steps live in the SAME [role=dialog] at once (step 1's controls stay, hidden, after Next),
  //    and every button renders twice (an aria-label-only copy and a text copy). Taking the LAST match that
  //    has layout boxes picks the step-2, on-screen control over a step-1 or hidden-twin shadow.
  function dialogStepTarget(container, re) {
    if (!container || !container.querySelectorAll) return null;
    var els = container.querySelectorAll(
      "button,[role='button'],[role='menuitem'],[role='menuitemcheckbox']," +
      "input[type='radio'],[role='radio'],[role='menuitemradio'],a"
    );
    var found = null;
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.disabled || attr(el, "aria-disabled") === "true") continue; // each button has a disabled twin
      var lbl = (attr(el, "aria-label") || attr(el, "title") || "").trim();
      if (!lbl) {
        var ref = attr(el, "aria-labelledby");
        var by = ref ? document.getElementById(ref) : null;
        if (by) lbl = (by.textContent || "").trim();
      }
      if (!lbl) lbl = (el.textContent || "").trim();
      var shown = false;
      try { shown = !!(el.getClientRects && el.getClientRects().length); } catch (e) { void e; }
      if (shown && re.test(lbl)) found = el; // keep the LAST visible match (step 2 appends after step 1)
    }
    return found;
  }

  // Close a dialog by its own Close/Cancel (synthetic Escape does NOT dismiss the Mute dialog -- a2795 M21), else fall
  // back to Escape for a plain menu.
  function dismissDialog(container) {
    var closeBtn = container ? dialogStepTarget(container, /^\s*(close|cancel)\s*$/i) : null;
    if (!(closeBtn && realClick(closeBtn))) closeMenu();
  }

  // Click a SEQUENCE of dialog buttons in order (the "Report spam" flow's Other -> Spam, before submitReport),
  // each in the current [role=dialog] after a settle, resolving 0 once all land or 6 the moment one is
  // missing (the flow changed shape -- stop rather than click a wrong button). Only ever reached with
  // dry_run off, so every click here is a real, Scott-initiated outbound report.
  function walkDialogSteps(steps, i, resolve) {
    if (i >= steps.length) { resolve(0); return; }
    // A step's control (Mute's "Until I turn it back on" radio, the Next/Mute buttons) can take a beat to render
    // -- step 2 only appends after Next -- so poll a few times before giving up rather than failing on the gap.
    var tries = 0;
    function tryStep() {
      // A follow-up step can live in a dialog (Report spam's reason/submit, Mute's two steps) OR a submenu;
      // prefer a dialog, else take the freshest open menu (a2795 M21).
      var container = q(document, '[role="dialog"]');
      if (!container) {
        var menus = document.querySelectorAll('[role="menu"]');
        container = menus.length ? menus[menus.length - 1] : null;
      }
      // REAL pointer clicks: the Mute dialog's radios and Next/Mute buttons ignore a synthetic .click().
      var btn = container ? dialogStepTarget(container, steps[i]) : null;
      if (btn && realClick(btn)) { walkDialogSteps(steps, i + 1, resolve); return; }
      if (++tries >= DIALOG_STEP_TRIES) {
        dismissDialog(container); // a failed walk doesn't strand it open
        resolve(6);
        return;
      }
      bgTick(APPLY_MENU_SETTLE_MS).then(tryStep);
    }
    bgTick(APPLY_MENU_SETTLE_MS).then(tryStep);
  }

  // Resolve ``find``'s first truthy answer, looking every APPLY_MENU_SETTLE_MS, or null after ``tries`` looks.
  function pollFor(find, tries) {
    return new Promise(function (resolve, reject) {
      var looks = 0;
      (function look() {
        var hit = find();
        if (hit || ++looks >= tries) { resolve(hit || null); return; }
        bgTick(APPLY_MENU_SETTLE_MS).then(look).catch(reject);
      })();
    });
  }

  // Open the menu of the row holding ``anchor`` and find ``control``'s item in it: {code: 0, item}, with no item
  // when the menu shows the chat is already in the wanted state, or {code} for the step that failed (see ACTION_ERRORS). ``press`` is the click the row's button answers to. The list
  // recycles its row elements, so the row must still be this conversation's before and after the menu opens.
  function openRowMenu(anchor, cid, control, press) {
    var row = anchor.closest('[role="row"]');
    function ours() { return bentoMsgrConvIdFromHref(attr(anchor, "href")) === cid && anchor.closest('[role="row"]') === row; }
    ["pointerenter", "mouseenter", "mouseover"].forEach(function (t) { // the button is hover-revealed
      row.dispatchEvent(new MouseEvent(t, { bubbles: true }));
    });
    return pollFor(function () { return controlMatching(row, /^\s*more options for /i); }, MENU_POLL_TRIES).then(function (more) {
      if (!more) return { code: 4 };
      if (!ours()) return { code: 3 };
      if (attr(more, "aria-expanded") !== "true" && !press(more)) return { code: 4 };
      var menu = null;
      return pollFor(function () {
        // Another row's menu left open is not this one: the row's own button says whether its menu is.
        menu = attr(more, "aria-expanded") === "false" ? null : q(document, '[role="menu"]');
        return menu && (controlMatching(menu, control.label, control.exclude)
          || (control.already && controlMatching(menu, control.already) && "already"));
      }, MENU_POLL_TRIES).then(function (item) {
        if (item && item !== "already" && ours()) return { code: 0, item: item };
        closeMenu();
        if (item && ours()) return { code: 0 };
        return { code: item ? 3 : menu ? 2 : 7 };
      });
    });
  }

  // What became of each delete and spam report, by action id: "clicked" once its last button was pressed, "gone" once
  // the chat was seen to have left the list, or Messenger said it had the report. The reply can be lost to a timeout or
  // a reload after Messenger has acted, and the same action then comes round again. Kept in the extension's storage:
  // Messenger clears its own page's on load. Both reject when that storage can't be reached, and then nothing may be
  // pressed.
  function deleteMarks() {
    return Promise.resolve().then(function () { return chrome.storage.local.get(DELETE_MARKS_KEY); })
      .then(function (kept) { return kept[DELETE_MARKS_KEY] || {}; });
  }
  function markDelete(id, what) {
    return deleteMarks().then(function (marks) {
      marks[id] = what;
      Object.keys(marks).slice(0, -DELETE_MARKS_MAX).forEach(function (old) { delete marks[old]; });
      var kept = {};
      kept[DELETE_MARKS_KEY] = marks;
      return chrome.storage.local.set(kept);
    });
  }
  // The chat is gone, so the delete is done (0) even if that can't be written down.
  function deleteDone(id) {
    return markDelete(id, "gone").catch(function (e) { void e; }).then(function () { return 0; });
  }

  // Wait for a chat whose delete was confirmed to leave its list: 0 once it has, else 9. On /archived/ that is the
  // archived list, and it has to stay away until Messenger has saved it: leaving that page sooner can undo it. A list
  // drawn with no rows at all says nothing, unless this chat was its only one.
  function awaitDeleted(cid, id) {
    var onArchived = location.pathname.indexOf("/archived") === 0;
    var alone = onArchived && archivedRows().length <= 1;
    var absent = 0, looks = 0;
    return pollFor(function () {
      var loaded = onArchived ? archivedViewReady() && (alone || archivedRows().length) : listLinks().length;
      var listed = onArchived ? archivedRowAnchor(cid) : convAnchor(cid);
      absent = !q(document, '[role="dialog"]') && loaded && !listed ? absent + 1 : 0;
      if (absent >= (onArchived ? MOVED_SAVED_TRIES : 3)) return "gone"; // held, not a list caught between redraws
      // One that has just gone gets its whole wait, however late it went: an early answer would leave the page.
      return ++looks >= (onArchived ? MOVED_GONE_TRIES : DELETE_VERIFY_TRIES) && !absent && "listed";
    }, MOVED_GONE_TRIES + MOVED_SAVED_TRIES).then(function (end) { return end === "gone" ? deleteDone(id) : 9; });
  }

  // Press a delete's confirm button and wait for the chat to leave the list. Messenger closing the dialog is not
  // proof, so 0 is only ever a chat that is gone. The caller made sure no dialog was open before its menu item.
  function confirmDelete(cid, control, id) {
    var dialog = null;
    return pollFor(function () {
      dialog = q(document, '[role="dialog"]');
      return dialog && dialogStepTarget(dialog, control.confirm);
    }, MENU_POLL_TRIES).then(function (btn) {
      function leave(code) {
        dismissDialog(dialog);
        return code;
      }
      if (!btn) return leave(6);
      // Marked first: a click whose outcome is never seen must not be repeated blind.
      return markDelete(id, "clicked").then(function () {
        if (q(document, '[role="dialog"]') !== dialog || !realClick(btn)) return 6;
        return awaitDeleted(cid, id);
      }, function () { return leave(11); });
    });
  }

  // Press a report's last button and wait for Messenger to say it has the report: 0 only then. The button or its dialog
  // going away is no proof: without a word it is 17, and the "clicked" mark keeps the next try from reporting twice. A
  // screen that hasn't changed at all ignored the press: 12, and the next try may press it again (a2923).
  function submitReport(control, id) {
    // What the page says now, piece by piece: dialogs and notices only, never the conversation.
    function notices() {
      var pieces = [];
      (function read(nodes) {
        Array.prototype.forEach.call(nodes, function (node) {
          if (node.childNodes && node.childNodes.length) read(node.childNodes);
          else if (node.textContent) pieces.push(node.textContent);
        });
      })(document.querySelectorAll('[role="dialog"],[role="alert"],[role="status"]'));
      return pieces;
    }
    function button() {
      var dialog = q(document, '[role="dialog"]');
      return dialog && dialogStepTarget(dialog, control.submit);
    }
    function leave(code) {
      var dialog = q(document, '[role="dialog"]');
      if (dialog) dismissDialog(dialog);
      return code;
    }
    // Nothing came of the press, so the next try may make it. Left marked if that can't be written: then it won't.
    function notPressed(code) {
      return markDelete(id, "").catch(function (e) { void e; }).then(function () { return leave(code); });
    }
    return bgTick(APPLY_MENU_SETTLE_MS).then(function () { return pollFor(button, DIALOG_STEP_TRIES); }).then(function (found) {
      if (!found) return leave(6);
      // Marked first, as a delete is: a press whose outcome is never seen must not be repeated blind.
      return markDelete(id, "clicked").then(function () {
        var before = notices();
        var press = button();
        if (!press || !realClick(press)) return notPressed(6);
        return pollFor(function () {
          // Only what wasn't there before the press: a line the dialog keeps on its next screen is no answer to it.
          return bentoMsgrReportTaken(notices().filter(function (said) { return before.indexOf(said) < 0; }).join(" "));
        }, REPORT_TAKEN_TRIES).then(function (taken) {
          if (taken) return deleteDone(id).then(leave);
          if (!button() || notices().join("\n") !== before.join("\n")) return leave(17);
          return notPressed(12);
        });
      }, function () { return leave(11); });
    });
  }

  // A delete whose chat has no Chats-list row: it may be archived, not gone. Settle it on /archived/ -- going there
  // is a page load, so the first call dies and the worker hands the delete back to the fresh script here (the
  // archived-nav marker, carrying this cid, lets the apply listener run it with no Chats list and routes it back).
  // Absent from the loaded archived list too => gone from both => done; still on it => delete it from its archived
  // row's menu ("Unarchive chat"/"Delete chat", realClick), keeping the "clicked"/"gone" mark so a confirm is never
  // pressed twice. waitArchivedRow {} (can't tell yet, its rows come seconds after its grid) holds (3), never settles;
  // {empty} holds too (15), and settles (16, saying what was seen) only once emptyArchive says so.
  function driveArchivedDelete(act, control, mark) {
    var cid = act.messenger_thread_id;
    if (location.pathname.indexOf("/archived") !== 0) {
      // A page load would take words he is typing with it, or the chat he is reading.
      if (userViewing() || composerWords(messengerComposer())) return Promise.resolve(13);
      persistReturnPath(location.pathname + location.search);
      setArchivedNav(cid);
    }
    return waitArchivedRow(cid).then(function (found) {
      if (found.empty) {
        return emptyArchive(cid).then(function (settled) {
          if (!settled) return 15;
          return act.dry_run ? 0 : deleteDone(act.id).then(function () { return mark ? 0 : 16; }); // ``mark``: it was deleted
        });
      }
      forgetEmptyArchive(cid);
      if (found.missing) return act.dry_run ? 0 : deleteDone(act.id);
      var row = found.row && found.row.closest ? found.row.closest('[role="row"]') : null;
      if (!row) return 3;
      if (mark) return awaitDeleted(cid, act.id); // confirmed before: slow to go, and never pressed again
      return openRowMenu(found.row, cid, control, realClick).then(function (menu) {
        if (menu.code) return menu.code;
        if (act.dry_run) { closeMenu(); return 1; } // found + label-checked, never click on dry-run
        if (q(document, '[role="dialog"]')) { closeMenu(); return 10; } // a dialog of Scott's is in the way
        if (!realClick(menu.item)) { closeMenu(); return 8; }
        return confirmDelete(cid, control, act.id);
      });
    }).then(function (code) {
      if (code !== 3) leaveArchived();
      return code;
    });
  }

  // A row that will not surface. For an ARCHIVE: a row absent from a FULLY-walked Chats list (``complete``) is
  // already archived -- archiving moves a chat out of Chats, so a complete-list absence is the done state, reported
  // idempotently with NO navigation (a2884, Prime live: re-sent archives of already-archived chats held forever). A
  // row absent from a PARTIAL walk (the hop cap hit before the bottom) is only one we failed to surface -> hold and
  // retry. For a DELETE the chat may be archived rather than gone -- absent from Chats but still on /archived/ -- so
  // its done state is an absence from BOTH lists; driveArchivedDelete checks (and deletes) there (a2916).
  function missingRow(act, mark, complete, control) {
    if (act.action === "archive") return Promise.resolve(complete ? 0 : 3);
    if (!complete || !listLinks().length) return Promise.resolve(3);
    if (act.action === "read") return Promise.resolve(14); // archived or gone: no read mark to clear
    if (act.action !== "delete") return Promise.resolve(3);
    return driveArchivedDelete(act, control, mark);
  }

  // The row's own archive word: an archived chat's menu offers "Unarchive chat" where a live one offers "Archive
  // chat". Probe for "Unarchive chat" with "Archive chat" as the ``already`` word, so one menu read decides either
  // way at once: true archived, false not, null when the menu could not be read for this row. Never clicks an item.
  function readArchivedWord(cid) {
    var word = { label: /^\s*unarchive chat\s*$/i, exclude: /^\s*delete chat\s*$/i, already: /^\s*archive chat\s*$/i };
    var a = convAnchor(cid);
    if (!a || !a.closest('[role="row"]')) return Promise.resolve(null);
    return openRowMenu(a, cid, word, clickControl).then(function (menu) {
      closeMenu();
      return menu.code === 0 ? !!menu.item : null;
    });
  }
  // The menu had no item for ``act``. Messenger keeps an archived chat in the Chats list until a reload, with only
  // "Unarchive chat" and "Delete chat" in its menu: an archive of it is done already, and a read has no mark to clear
  // (14). One read could be another row's menu (a2884), so that is believed only from this row's menu opened anew,
  // once every menu is closed. Else 2, the plain failure (a2899), as for a mark-unread: nothing was marked (a2916).
  function withoutItem(act) {
    if (["archive", "read"].indexOf(act.action) === -1) return Promise.resolve(2);
    return pollFor(function () { return !q(document, '[role="menu"]'); }, MENU_POLL_TRIES).then(function (closed) {
      return closed ? readArchivedWord(act.messenger_thread_id) : null;
    }).then(function (archived) { return !archived ? 2 : act.action === "read" ? 14 : 0; });
  }

  // Archive was clicked: 0 once the row's OWN menu shows "Unarchive chat" -- Messenger's own word that the archive
  // landed, the one signal true both ways (a row leaving the rendered window is not proof, and Messenger keeps an
  // archived row in the Chats list until a reload, so "row gone" lies both ways; a2884, Prime live-QE). Else 9 once
  // the menu, read, still offers "Archive chat"; a row whose menu can never be read is a hold (3), never a false
  // done. A chat that is back UNREAD was archived and then written in: also 0, since re-archiving would hide it.
  function awaitArchived(cid, wasUnread) {
    return awaitWord(function () { return readArchivedWord(cid); }, 9, function () {
      var back = convAnchor(cid);
      return back && !wasUnread && rowUnread(rowOf(back), back);
    });
  }

  // Read marks and mutes were clicked: 0 once the row's own menu offers the opposite item, 12 while it still offers the
  // same one, so a click Messenger ignored is never called done (a2916).
  function awaitFlipped(cid, control) {
    return awaitWord(function () {
      var a = convAnchor(cid);
      if (!a || !a.closest('[role="row"]')) return Promise.resolve(null);
      return openRowMenu(a, cid, control, clickControl).then(function (menu) {
        closeMenu();
        return menu.code === 0 ? !menu.item : null;
      });
    }, 12, function () { return false; });
  }

  // Ask ``read`` what the row's menu says until it says yes (0) or the tries run out: ``failure`` when it was read and
  // said no, 3 when it never could be. ``settled`` is another way to know it is done.
  function awaitWord(read, failure, settled) {
    return new Promise(function (resolve) {
      var tries = 0, readOnce = false;
      (function check() {
        read().then(function (word) {
          if (word === true || settled()) { resolve(0); return; }
          if (word === false) readOnce = true;
          if (++tries >= ARCHIVE_CONFIRM_TRIES) { resolve(readOnce ? failure : 3); return; }
          bgTick(APPLY_MENU_SETTLE_MS).then(check);
        });
      })();
    });
  }

  // Drive one conversation's row-menu action, resolving a result CODE: 0 done, 1 found-not-clicked (dry-run), else
  // one of ACTION_ERRORS. Opens the row's menu, label-checks the item, then clicks it (and, for a gated control,
  // its dialog) -- or, on dry_run, finds and verifies it but never clicks. Never opens the chat.
  function driveRowAction(act, control) {
    if (!control.confirm && !control.submit) return driveRow(act, control, "");
    return deleteMarks().then(function (marks) {
      if (marks[act.id] === "gone") return 0; // its reply was lost, not its work
      if (control.submit) return marks[act.id] ? 17 : driveRow(act, control, ""); // submitted before: never twice
      // This tab is on /archived/ for THIS chat (the marker): carry on the archived-copy check/delete the fresh
      // script here was handed. A fresh delete (no matching marker) still goes through the Chats list first.
      if (location.pathname.indexOf("/archived") === 0 && archivedNavPending() && archivedNavCid() === act.messenger_thread_id) {
        return driveArchivedDelete(act, control, marks[act.id]);
      }
      return driveRow(act, control, marks[act.id]);
    }, function () { return 11; });
  }
  function driveRow(act, control, mark) {
    var cid = act.messenger_thread_id;
    // Scroll the virtualized list to surface the row before acting (it may be below the ~21-row window), and
    // put the list back where Scott had it once we're done so a row action doesn't scroll his sidebar away.
    var scroller = chatListScroller();
    var startTop = scroller ? scroller.scrollTop : 0;
    return scrollRowIntoView(cid).then(function (found) {
      var a = found.row;
      if (!a || !a.closest('[role="row"]')) return missingRow(act, mark, found.complete, control);
      // Confirmed before and still listed: slow to go, or back with a new message. Pressing again could lose that.
      if (mark) return awaitDeleted(cid, act.id);
      var wasUnread = rowUnread(rowOf(a), a);
      return openRowMenu(a, cid, control, clickControl).then(function (menu) {
        if (menu.code === 2) return withoutItem(act);
        if (menu.code || !menu.item) return menu.code;
        if (act.dry_run) { closeMenu(); return 1; } // found + label-checked, but DON'T click
        if (control.confirm && q(document, '[role="dialog"]')) { closeMenu(); return 10; } // not ours to confirm in
        if (!clickControl(menu.item)) { closeMenu(); return 8; }
        if (control.steps) {
          return new Promise(function (resolve) { walkDialogSteps(control.steps, 0, resolve); }).then(function (code) {
            return code || (control.submit ? submitReport(control, act.id) : awaitFlipped(cid, control));
          });
        }
        if (act.action === "archive") return awaitArchived(cid, wasUnread);
        return control.confirm ? confirmDelete(cid, control, act.id) : awaitFlipped(cid, control);
      });
    }).then(function (code) {
      if (scroller) scroller.scrollTop = startTop;
      return code;
    });
  }

  // Why an action did not go through, by result code: what the server stores and the diagnostics name.
  var ACTION_ERRORS = {
    2: "the menu has no such item",
    3: "messenger row not rendered",
    4: "the chat's More options button was not found",
    6: "Messenger's confirmation did not appear",
    7: "the chat's menu did not open",
    8: "the menu item could not be clicked",
    9: "clicked, but the chat is still in Messenger's list",
    10: "another Messenger dialog is open",
    11: "not pressed: Bento's record of earlier deletes and reports could not be reached",
    12: "clicked, but Messenger didn't make the change",
    14: "not applied at source: the chat is archived or gone there, with no read mark to clear",
    13: "waiting until you're not using the Messenger tab, to check its archived chats",
    15: "waiting: Messenger's archived list came up empty, and Bento looks again to be sure",
    16: "not applied at source: the chat is not in Messenger's list, and its archived list came up empty " + ARCHIVED_EMPTY_LOOKS + " times",
    17: "submitted, but Messenger didn't say it has the report; check the chat in Messenger",
  };

  // The worker hands this tab a batch of queued Messenger actions via BENTO_APPLY_ACTIONS; each names a
  // messenger_thread_id, a verb and a dry_run flag. Serialise them (each opens the one row menu, so parallel
  // would fight over it); not ready (no list) -> hold everything (retry). Exceptions, which drive /archived/ and
  // so need no Chats list: an unarchive, and a delete CONTINUING its archived-copy check here (the archived-nav
  // marker names this chat). A fresh delete that merely lands on /archived/ has no matching marker -> held (a2916).
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_APPLY_ACTIONS") return undefined;
    var list = Array.isArray(message.actions) ? message.actions : [];
    var onArchived = location.pathname.indexOf("/archived") === 0;
    var allNavigate = list.length && list.every(function (a) {
      return a.action === "unarchive"
        || (a.action === "delete" && onArchived && archivedNavPending() && archivedNavCid() === a.messenger_thread_id);
    });
    if (!listLinks().length && !allNavigate) {
      try {
        sendResponse({ results: list.map(function (a) { return { id: a.id, ok: false, retry: true, error: "messenger tab not ready" }; }) });
      } catch (e) { void e; }
      return true;
    }
    var out = [];
    runTabJob(function () { return list.reduce(function (chain, act) {
      return chain.then(function () {
        var control = bentoMsgrActionControl(act.action);
        var code = control ? control.code : -1;
        function report(result, ok, retry, error) { // an ``ok`` with an error is settled, and nothing changed there
          chrome.runtime.sendMessage(
            { type: "BENTO_DIAG", diag: { type: "messenger-action", action: code, result: result, dry: act.dry_run ? 1 : 0, host: location.host } },
            function () { void chrome.runtime.lastError; }
          );
          out.push(Object.assign({ id: act.id, ok: ok, retry: retry, error: error }, ok && error ? { not_applied: true } : {}));
        }
        if (!act.messenger_thread_id || !control) { report(5, false, false, "unsupported messenger action"); return undefined; }
        // Unarchive drives the /archived/ list's row menu (archived chats have no Chats-list row); every other
        // verb drives the Chats-list row menu.
        var drive = act.action === "unarchive"
          ? driveUnarchive(act.messenger_thread_id, control, !!act.dry_run)
          : driveRowAction(act, control);
        return drive.then(function (result) {
          var settled = result === 14 || result === 16; // over, with nothing changed there, and it says so
          var ok = result === 0 || result === 1 || settled; // a dry-run that FOUND the control counts as handled
          // Hold+retry ONLY for a target that is not there to act on yet (3: the virtualized row, or the archived
          // list still loading; 10: a dialog of Scott's in the way; 13: he is using the tab; 15: an archived list that
          // came up empty). Anything else is a real actuation failure --
          // let it take the 3-strike complete path and fail fast with a clear reason, even on a dry-run, rather
          // than holding ~20x behind a false "tab wasn't ready" (a2795, Prime QA).
          var retry = result === 3 || result === 10 || result === 13 || result === 15;
          var err = result === 3 && act.action === "unarchive" ? "couldn't reach the archived list"
            : (ACTION_ERRORS[result] || "messenger control not actuated") + ": " + act.action;
          report(result, ok, retry, settled ? ACTION_ERRORS[result] : ok ? "" : err);
        });
      });
    }, Promise.resolve()); }).then(function () {
      try { sendResponse({ results: out }); } catch (e) { void e; }
    }, function () {
      // The apply chain rejected: emit a content-free failure flag, and still answer the caller with whatever
      // was handled so the request has an explicit outcome rather than a dropped error (gatehouse).
      chrome.runtime.sendMessage(
        { type: "BENTO_DIAG", diag: { type: "messenger-apply", failed: 1, host: location.host } },
        function () { void chrome.runtime.lastError; }
      );
      try { sendResponse({ results: out }); } catch (e) { void e; }
    });
    return true; // keep the channel open for the async reply
  });

  // --- Reply via the Lexical composer (the sends channel) ------------------------------------------
  // A Bento reply rides the normal sends channel: Scott arms it with Send, so nothing auto-sends -- a
  // reply is his to try. We open the target conversation, type the body into its Lexical composer as
  // typing would (never by setting innerText), press Enter, and confirm the composer CLEARED
  // (Messenger clears it only on a real send) -- failing safe otherwise, so a reply never lands in the
  // wrong place or reports a false send. Never clicks "Send a like"/voice by position.
  function messengerComposer() {
    return q(document, '[role="main"] [role="textbox"][contenteditable="true"][data-lexical-editor]')
      || q(document, '[role="main"] [role="textbox"][contenteditable="true"]');
  }

  // The words in the message box, in the form they are compared in.
  function composerWords(box) { return bentoMsgrWords(box ? drawnText(box) : ""); }

  // Select the composer's whole contents, for an insert into an empty box or to take Bento's own words back out;
  // never call it on words of Scott's, which an insert would replace. focus()+selectAll put the
  // caret nowhere inside the Lexical box (selectAll then selected the whole page), so insertText reported
  // success but landed nothing; a Range over the box's own nodes places the selection inside it, which
  // gives insertText/beforeinput a caret to write at (a2795 C01).
  function selectComposerContents(box) {
    var sel = window.getSelection();
    var range = document.createRange();
    range.selectNodeContents(box);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // Ask Messenger's editor for one change, by the event real typing sends it. It makes the change itself.
  function askEditor(box, inputType, words) {
    box.dispatchEvent(new InputEvent("beforeinput", { inputType: inputType, data: words, bubbles: true, cancelable: true }));
  }

  // Put a message in the box line by line, over whatever is selected there. Given whole, its line breaks are lost (a2933).
  function typeLines(box, lines) {
    lines.forEach(function (line, i) {
      if (i) askEditor(box, "insertLineBreak", null);
      if (line) askEditor(box, "insertText", line);
    });
  }

  // Take ``words``, Bento's own, out of the box. The editor puts back what execCommand deletes, so it is asked first,
  // and execCommand used only if that changed nothing: the two at once leave half the message there.
  function clearComposer(box, words) {
    selectComposerContents(box);
    askEditor(box, "deleteContentBackward", null);
    return Promise.resolve().then(function () {
      if (composerWords(box) !== words) return;
      selectComposerContents(box);
      document.execCommand("delete", false);
    });
  }

  // Words for each hard open STAGE (a2879), so a failure names where it stalled: "noopen" the row and its URL never
  // opened, "unproven" it opened but the pane never PROVED it (a2795 fail-safe), "unarchive" its Archived-row menu
  // would not unarchive it, "unlisted" it is gone from Messenger. The soft retry whys ("later"/"loading") are the
  // callers' to word.
  function openStageWords(why) {
    return {
      noopen: "its row wouldn't open",
      unproven: "it opened but Messenger hadn't switched the pane to it",
      unarchive: "it couldn't be brought back from the Archived list",
      unlisted: "it is no longer in Messenger",
    }[why] || "the open stalled";
  }

  // Run ``act(cid)`` with conversation ``cid`` open: now if the DOM PROVES it is, else click its row (then try its
  // own URL) and re-prove. ``onNoOpen(why)`` supplies the result when it won't open, with a named stage (see
  // openStageWords) -- never a bare failure (a2879) -- and each why also fires a content-free diag. Shared by reply
  // and react. Identity is proven from the rendered pane, NEVER the URL (a2795 Sev1 CRITICAL, finding r5090524145):
  // the URL can name ``cid`` while the pane still shows the previous chat, so acting then would hit the WRONG
  // conversation -- a reply could go to the wrong recipient. Fail safe instead.
  function withOpenConversation(cid, act, onNoOpen) {
    // Name the stage AND emit a content-free diag (the stage and host only -- never a name or message text) so the
    // caller never reports a generic failure, and Prime can see which why fires (a2879).
    function noOpen(why) {
      chrome.runtime.sendMessage(
        { type: "BENTO_DIAG", diag: { type: "messenger-open", stage: why, host: location.host } },
        function () { void chrome.runtime.lastError; }
      );
      return onNoOpen(why);
    }
    if (provenOpenConvId() === cid) return Promise.resolve(act(cid));
    return openConvRow(cid).then(function (ok) {
      if (ok !== null) rememberCid(UNLISTED_KEY, UNLISTED_MS, cid, true); // it has a row after all
      if (ok && provenOpenConvId() === cid) return act(cid);
      // The row is listed but the click didn't prove the chat open. Try its own URL as a second door, re-proving
      // from the pane (a2795). "unproven" when it opened but the pane never matched; "noopen" when it never opened.
      if (ok !== null) {
        return openByUrl(cid).then(function (proved) {
          return proved ? act(cid) : noOpen(ok ? "unproven" : "noopen");
        });
      }
      if (location.pathname.indexOf("/archived") !== 0 && !listLinks().length) return noOpen("later");
      if (recentCids(UNLISTED_KEY, UNLISTED_MS)[cid]) return noOpen("unlisted");
      // The row isn't in the Chats list -- it may be archived. Unarchive it via the Archived list (which
      // returns it to the Chats list, and is what Messenger does when you message an archived chat); the next
      // try opens it there and acts -- so replying to, and composing into, an archived conversation works (a2795 bug 1).
      var unarchive = { label: /^\s*unarchive chat\s*$/i, exclude: /delete/i };
      return driveUnarchive(cid, unarchive, false).then(function (code) {
        if (code !== 0) return noOpen(code === 3 ? "loading" : "unarchive");
        rememberCid(UNLISTED_KEY, UNLISTED_MS, cid);
        // Just unarchived, or gone: the Chats list, freshly loaded, settles which on the next try.
        if (location.pathname.indexOf("/archived") === 0) navTo("/");
        return noOpen("later");
      });
    });
  }

  function sendMessengerReply(draft) {
    var tid = (draft && typeof draft.thread_id === "string") ? draft.thread_id : "";
    var cid = tid.indexOf("messenger:") === 0 ? tid.slice("messenger:".length) : "";
    var body = (draft && draft.body) || "";
    var replyToSmid = (draft && draft.reply_to_message_id) || "";
    var recipient = ((draft && draft.to) || "").replace(/\s*\(you\)\s*$/i, "").trim(); // his own name, as Bento lists it
    if (!cid && !recipient) return Promise.resolve({ ok: false, error: "no messenger conversation id" });
    var words = bentoMsgrWords(body);
    if (!words) return Promise.resolve({ ok: false, error: "empty reply" });
    function held(why) { return { ok: false, retry: true, error: "waiting for " + why }; }
    var HIS_WORDS = "the words you have typed in Messenger to be sent or cleared";
    // Words in the box that Bento didn't put there. Its own, left by a try that was cut short, read as the message.
    function hisWords() {
      var there = composerWords(messengerComposer());
      return !!there && there !== words;
    }
    // M04 direct reply: drive Messenger's OWN Reply on the exact bubble so the sent message quotes it. The
    // conversation is already proven open (withOpenConversation); prove the bubble too by finding the article
    // whose data-message-id hashes to the target id, hover it, click its Reply action, then type+send through
    // the caret-safe insert. Fail safe (never type into a plain composer) when the bubble can't be found.
    function openReplyThenSend() {
      if (hisWords()) return Promise.resolve(held(HIS_WORDS)); // Reply would turn his line into an answer to this bubble
      var art = findArticleByMid(cid, replyToSmid);
      if (!art) return Promise.resolve({ ok: false, error: "the message to reply to is not rendered" });
      return new Promise(function (resolve) {
        ["pointerenter", "mouseenter", "mouseover"].forEach(function (t) {
          try { art.dispatchEvent(new MouseEvent(t, { bubbles: true })); } catch (e) { void e; }
        });
        bgTick(APPLY_MENU_SETTLE_MS).then(function () {
          var btn = controlMatching(art, /^\s*reply\b/i); // "Reply" or "Reply to <name>", not "Replying"
          if (!btn || !clickControl(btn)) { resolve({ ok: false, error: "Messenger reply control not found" }); return; }
          bgTick(APPLY_MENU_SETTLE_MS).then(function () { typeAndSend(cid).then(resolve); });
        });
      });
    }
    // ``openCid`` is the chat that must still be the open one. A new message has none, and passes ``stillOpen``, and
    // ``showsChat``: whether the page shows the chat with that person, which is all that is left to go by once it is sent.
    function typeAndSend(openCid, stillOpen, showsChat) {
      function onChat() { return openCid ? provenOpenConvId() === openCid : stillOpen(); }
      // Tell the worker the words are about to go in the box. If this page is then lost before it can answer, the
      // worker knows the message may have been sent and doesn't hand it over again. Unless it confirms, nothing
      // may be typed.
      return new Promise(function (resolve) {
        try {
          chrome.runtime.sendMessage({ type: "BENTO_MSGR_TYPING", id: draft.id }, function (resp) {
            void chrome.runtime.lastError;
            resolve(!!(resp && resp.ok));
          });
        } catch (e) { void e; resolve(false); }
      }).then(function (heard) {
        if (!heard) return { ok: false, retry: true, error: "waiting for the Bento extension" };
        if (!onChat()) return openCid ? held("the conversation to open") : { ok: false, error: "Messenger didn't open a chat with this person" };
        return typeWords(onChat, showsChat || onChat);
      });
    }
    // His outgoing bubbles that say this message, below everything in ``known``: how many are ``settled`` (Messenger
    // has them) and how many are still ``sending``. One older than ``since`` is history drawn late, not this message.
    function sentBubbles(known, since) {
      var log = q(document, '[role="main"] [role="log"]');
      var arts = log && log.querySelectorAll ? [].slice.call(log.querySelectorAll('[role="article"]')) : [];
      var from = 0;
      arts.forEach(function (art, i) { if (known[articleMid(art)]) from = i + 1; });
      var found = { settled: 0, sending: 0 };
      arts.slice(from).forEach(function (art) {
        var info = bentoMsgrParseAriaLabel(articleLabel(art));
        if (!info || info.sender !== "You" || !bentoMsgrSameMessage(info.text, body)) return;
        var ts = bentoMsgrParseAriaTime(info.timeText);
        if (ts !== null && ts < since) return;
        found[articlePending(art, true, articleMid(art)) ? "sending" : "settled"]++;
      });
      return found;
    }
    // Type the message and press Enter. ``onChat`` proves the right chat is open to type in, ``showsChat`` that it is
    // the one on screen afterwards. "Sent" is only ever a new bubble of his with these words.
    function typeWords(onChat, showsChat) {
      var box = messengerComposer();
      if (!box) return Promise.resolve({ ok: false, error: "Messenger composer not found" });
      if (hisWords()) return Promise.resolve(held(HIS_WORDS));
      function sameBox() { return onChat() && box.isConnected && messengerComposer() === box; }
      var lines = Bento.linesOf(body);
      function asWritten() { return Bento.keepsLines(box, lines, bentoMsgrWords); }
      function insert(how) {
        if (!sameBox()) return;
        var there = composerWords(box);
        if (there && (there !== words || asWritten())) return; // his, or already in
        selectComposerContents(box);
        how();
      }
      function pressEnter() {
        var known = Object.create(null);
        [].forEach.call(document.querySelectorAll('[role="main"] [role="log"] [role="article"]'), function (art) {
          var mid = articleMid(art);
          if (mid && !/^\d+$/.test(mid)) known[mid] = true; // a bare number is a passing id
        });
        var since = Math.floor(Date.now() / 1000) - SEND_CLOCK_SLACK_S;
        var already = sentBubbles(known, since).sending; // the same words, sent by him just now
        ["keydown", "keypress", "keyup"].forEach(function (t) {
          box.dispatchEvent(new KeyboardEvent(t, { bubbles: true, cancelable: true, key: "Enter", code: "Enter", keyCode: 13, which: 13 }));
        });
        var unsure = { ok: false, maybe_sent: true, error: "it may have gone out; check Messenger before retrying" };
        var looks = 0;
        function look() {
          var found = showsChat() ? sentBubbles(known, since) : null;
          if (found && found.settled > already) return { ok: true, error: "" };
          if (++looks <= SEND_PROOF_MS / SEND_PROOF_POLL_MS) return bgTick(SEND_PROOF_POLL_MS).then(look);
          // Enter did nothing: every word is still in the box and the chat shows no such message, not even one on its way.
          if (found && !found.settled && !found.sending && sameBox() && composerWords(box) === words) {
            return clearComposer(box, words).then(function () { return { ok: false, error: "Messenger did not accept the send" }; });
          }
          return unsure;
        }
        return Promise.resolve().then(look).catch(function (err) {
          console.warn("Bento: couldn't check whether a Messenger message was sent", err);
          return unsure; // Enter was pressed
        });
      }
      box.focus();
      try {
        insert(function () {
          if (lines.length > 1) typeLines(box, lines);
          else document.execCommand("insertText", false, body);
        });
      } catch (e) { void e; return Promise.resolve({ ok: false, error: "could not type into Messenger" }); }
      var landed = false;
      return Promise.resolve().then(function () { // the editor draws what it was asked for just after
        landed = composerWords(box) === words;
        return bgTick(400);
      }).then(function () {
        if (composerWords(box)) return undefined;
        // Nothing landed: ask the editor itself, which it also honours (a2795 C01).
        try { insert(function () { typeLines(box, lines); }); } catch (e) { void e; }
        return bgTick(300);
      }).then(function () {
        // Everything Enter depends on is looked at here, with nothing waited for in between: the same chat, the same
        // box, and these words alone in it, on the lines he put them.
        if (!sameBox()) return held("the conversation to stay open");
        var there = composerWords(box);
        if (there === words && !asWritten()) {
          return clearComposer(box, words).then(function () {
            return { ok: false, error: "Messenger's box lost the message's line breaks, so Bento sent nothing" };
          });
        }
        if (there === words) return pressEnter();
        if (!there) return { ok: false, error: "text did not land in the Messenger composer" };
        // His typing. Mixed with Bento's it can't wait for another try: he may send the two together by hand.
        return landed || there.indexOf(words) !== -1
          ? { ok: false, error: "you were typing in Messenger at the same time, so Bento sent nothing and left its words in the box with yours" }
          : held(HIS_WORDS);
      });
    }
    // M03 new message: no existing conversation, only a recipient NAME. Live New-message DOM (confirmed in
    // a2795 QA): the opener is a div[role=button] "Start a new message" that navigates to /new; the recipient
    // field is input[role=combobox][type=search] aria-label "Send message to"; results are a [role=listbox]
    // ("N suggested searches") of [role=option]s, each aria-labelled with the person's own name. Require
    // EXACTLY ONE option whose aria-label matches the recipient; refuse on 0 or 2+ (never message a near or
    // wrong match). Strangers can share his own name, so among several the one wearing his account's photo is him.
    // Nothing is typed until the page shows that one person picked and a chat named for them. On any failure
    // after the composer opens, abort via the "Delete message draft" button so no draft is left behind.
    function composeNewChat() {
      var want = recipient.replace(/\s+/g, " ").trim().toLowerCase();
      if (!want) return Promise.resolve({ ok: false, error: "no recipient name to start a new Messenger chat" });
      if (newChatField() && hisWords()) return Promise.resolve(held(HIS_WORDS)); // a new message of his own
      var opener = controlMatching(document, /^\s*start a new message\s*$/i);
      if (!opener || !clickControl(opener)) {
        return Promise.resolve({ ok: false, error: "could not open Messenger New message" });
      }
      function abortDraft() {
        if (hisWords()) return;
        var del = controlMatching(document, /^\s*delete message draft\s*$/i);
        if (del) clickControl(del);
      }
      function fail(resolve, error) { abortDraft(); resolve({ ok: false, error: error }); }
      function newChatField() {
        return q(document, 'input[role="combobox"][type="search"][aria-label="Send message to"]')
          || q(document, 'input[role="combobox"][aria-label="Send message to"]');
      }
      function norm(label) { return (label || "").replace(/\s+/g, " ").trim().toLowerCase(); }
      function photoFile(el) {
        var img = el && (q(el, "image") || q(el, "img"));
        var src = img ? attr(img, "xlink:href") || attr(img, "href") || attr(img, "src") || "" : "";
        return src.split("?")[0].split("/").pop();
      }
      function isOwnAccount(option) {
        var photo = photoFile(option);
        return !!photo && photo === photoFile(controlMatching(document, /settings, help/i));
      }
      // The drawn recipient options whose name matches ``want`` exactly, once the list has settled.
      function settledMatches() {
        return bentoMsgrSettle(function () {
          var options = document.querySelectorAll('[role="listbox"] [role="option"]');
          return [].map.call(options, function (option) { return attr(option, "aria-label") || ""; }).join("\n");
        }, NEW_CHAT_POLL_MS, NEW_CHAT_QUIET_MS, NEW_CHAT_RESULTS_WAIT_MS).then(function (settled) {
          if (!settled) return [];
          return [].filter.call(document.querySelectorAll('[role="listbox"] [role="option"]'), function (option) {
            return norm(attr(option, "aria-label")) === want;
          });
        });
      }
      function chatIsOpen() {
        var picked = [].filter.call(document.querySelectorAll('[role="main"] [role="button"][aria-label]'), function (b) {
          return /^\s*remove\s/i.test(attr(b, "aria-label") || "");
        });
        return picked.length === 1 && norm(attr(picked[0], "aria-label")) === "remove " + want
          && showsPerson() && !!messengerComposer();
      }
      function showsPerson() {
        var log = q(document, '[role="main"] [aria-label^="Messages in conversation "]');
        return norm(bentoMsgrLogName(log ? attr(log, "aria-label") : "")) === want;
      }
      return new Promise(function (resolve) {
        var waited = 0;
        (function awaitField() {
          var field = newChatField();
          if (!field) {
            waited += NEW_CHAT_POLL_MS;
            if (waited >= NEW_CHAT_FIELD_WAIT_MS) { fail(resolve, "Messenger recipient search not found"); return; }
            bgTick(NEW_CHAT_POLL_MS).then(awaitField);
            return;
          }
          field.focus();
          field.value = recipient;
          field.dispatchEvent(new Event("input", { bubbles: true }));
          settledMatches().then(function (matches) {
            var mine = matches.length > 1 ? matches.filter(isOwnAccount) : matches;
            if (mine.length !== 1) {
              fail(resolve, matches.length > 1
                ? "more than one person on Messenger has this name; send this one from Messenger"
                : "no single exact Messenger match for the recipient");
              return;
            }
            // The option itself ignores a click; the link inside it is what picks the person.
            if (!clickControl(q(mine[0], "a") || mine[0])) { fail(resolve, "could not pick the recipient"); return; }
            pollFor(chatIsOpen, NEW_CHAT_OPEN_WAIT_MS / APPLY_MENU_SETTLE_MS).then(function (open) {
              if (!open) { fail(resolve, "Messenger didn't open a chat with this person"); return; }
              typeAndSend("", chatIsOpen, showsPerson).then(function (r) {
                if (!r || !(r.ok || r.maybe_sent)) abortDraft();
                resolve(r);
              }, function () { fail(resolve, "could not send the new Messenger chat"); });
            });
          });
        })();
      });
    }
    if (!cid) return composeNewChat();
    return withOpenConversation(cid, replyToSmid ? openReplyThenSend : function () { return typeAndSend(cid); }, function (why) {
      if (why === "loading") return { ok: false, retry: true, error: "waiting for Messenger's archived list" };
      if (why === "later") return { ok: false, retry: true, error: "waiting for Messenger's chat list" };
      if (why === "unlisted") {
        // The chat is gone from Messenger. A new message was addressed to a person, so it starts a new chat with them.
        if (draft.kind === "compose" && recipient) return composeNewChat();
        return { ok: false, error: "Bento can't find this chat in Messenger, it may have been deleted there; start a new message instead" };
      }
      // Listed but it wouldn't open: name WHICH stage stalled (a2879), never a bare "could not open".
      return { ok: false, error: "could not open the conversation to reply -- " + openStageWords(why) };
    });
  }

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_SEND_MESSENGER") return undefined;
    runTabJob(function (still) {
      if (!still) return { ok: false, retry: true, error: "waiting for the Messenger tab" };
      return sendMessengerReply(message.draft || {});
    }).then(function (r) {
      try { sendResponse(r); } catch (e) { void e; }
    }, function () {
      chrome.runtime.sendMessage(
        { type: "BENTO_DIAG", diag: { type: "messenger-send", failed: 1, host: location.host } },
        function () { void chrome.runtime.lastError; }
      );
      try { sendResponse({ ok: false, error: "messenger reply failed" }); } catch (e) { void e; }
    });
    return true; // async response
  });

  // --- React with an emoji (a message-level write, his to try) --------------------------------------
  // Scott picks one of the six quick reactions in Bento; we hover the message bubble, open its "Messages
  // reactions" menu and click the matching emoji -- or, on dry_run, find it and stop. The bubble's own
  // data-message-id is hashed into the stored source_message_id, so we re-scan the open log and match by
  // recomputing that hash. An ADD never clicks an already-checked item (that would unreact); a REMOVE
  // (req.remove) clicks the checked item on purpose -- Messenger toggles a reaction off -- and confirms the
  // pill is gone. Every exit closes the picker (Escape, then verify gone), a left-open menu being a QE bug
  // (batch 10). We NEVER react by position. A synthetic Escape hides the menu but can leave the node behind.
  function reactionsMenus() {
    return [].filter.call(document.querySelectorAll('[role="menu"][aria-label="Messages reactions"]'), function (menu) {
      return menu.getClientRects().length > 0;
    });
  }

  // Messenger draws the menu at the end of the page, not in the message. The one ``btn`` opened is the one its
  // button names, or else the only one that wasn't there ``before`` it was pressed. Null when neither says.
  function menuOpenedBy(btn, before) {
    var named = attr(btn, "aria-controls");
    var menus = reactionsMenus();
    var mine = menus.filter(function (menu) { return named && attr(menu, "id") === named; });
    if (!mine.length) mine = menus.filter(function (menu) { return before.indexOf(menu) === -1; });
    return mine.length === 1 && attr(btn, "aria-expanded") !== "false" ? mine[0] : null;
  }

  // The open conversation's [role=article] whose data-message-id hashes to ``sourceMessageId``, or null.
  function findArticleByMid(cid, sourceMessageId) {
    var log = q(document, '[role="main"] [role="log"]');
    var arts = log && log.querySelectorAll ? log.querySelectorAll('[role="article"]') : [];
    for (var i = 0; i < arts.length; i++) {
      var mid = articleMid(arts[i]);
      if (mid && "M" + cid + "_" + bentoMsgrHash(mid) === sourceMessageId) return arts[i];
    }
    return null;
  }

  // Result codes (counts-only diag): 0 reacted, 1 dry-run found, 2 already-reacted (add no-op), 3 not-in-menu,
  // 4 react-control-not-found, 5 message-not-rendered, 6 could-not-open-conversation, 7 unsupported-emoji,
  // 8 reaction removed (pill confirmed gone), 9 nothing-to-remove (remove no-op), 10 removal-not-confirmed
  // (clicked but the pill still shows -> the web pill rolls back), 11 add-not-confirmed (clicked but the message
  // never showed it). Codes 8-10 are the remove path (batch 10): 2 is never reused as success for a removal.
  function reactToMessage(req) {
    var tid = (req && req.thread_id) || "";
    var cid = tid.indexOf("messenger:") === 0 ? tid.slice("messenger:".length) : "";
    var smid = (req && req.source_message_id) || "";
    var emoji = (req && req.emoji) || "";
    var dry = !!(req && req.dry_run);
    var remove = !!(req && req.remove);
    if (!cid || !smid) return Promise.resolve({ ok: false, result: 6, error: "no messenger message target" });
    if (MESSENGER_REACTIONS.indexOf(emoji) === -1) return Promise.resolve({ ok: false, result: 7, error: "unsupported reaction emoji" });
    // Every resolve goes through here so the picker is always closed on the way out: Escape, settle, and a
    // second Escape if the menu is still visible (the stuck-picker bug). Resolves with the computed result.
    function settle(resolve, result, ok, error) {
      closeMenu();
      bgTick(APPLY_MENU_SETTLE_MS).then(function () {
        if (reactionsMenus().length) closeMenu();
        resolve({ ok: ok, result: result, error: error || "" });
      });
    }
    function bubble() { return provenOpenConvId() === cid ? findArticleByMid(cid, smid) : null; }
    function shown() { var art = bubble(); return !!art && articleReactions(art).indexOf(emoji) !== -1; }
    // Open this message's own reaction menu and find the emoji in it: {art, item, checked}, or {code, error}.
    function openPicker() {
      var art = bubble();
      if (!art) return Promise.resolve({ code: 5, error: "message not rendered" });
      ["pointerenter", "mouseenter", "mouseover"].forEach(function (t) {
        try { art.dispatchEvent(new MouseEvent(t, { bubbles: true })); } catch (e) { void e; }
      });
      return bgTick(APPLY_MENU_SETTLE_MS).then(function () {
        var btn = controlMatching(art, /^\s*react with an emoji\s*$/i);
        var before = reactionsMenus();
        if (!btn || !clickControl(btn)) return { code: 4, error: "react control not found" };
        return pollFor(function () { return bentoMsgrReactionItem(menuOpenedBy(btn, before), emoji); }, REACT_MENU_TRIES).then(function (found) {
          if (!found) return { code: 3, error: "reaction not offered" };
          if (bubble() !== art) return { code: 5, error: "message not rendered" };
          return { art: art, item: found.item, checked: found.checked };
        });
      });
    }
    // Whether the reaction just added is on the message. One that was there already may be someone else's, and then
    // only the menu's own tick says his is too.
    function confirmAdded(hadIt) {
      if (!hadIt) return pollFor(shown, REACT_SHOWN_TRIES).then(function (ok) { return !!ok; });
      closeMenu();
      return bgTick(APPLY_REACT_VERIFY_MS).then(openPicker).then(function (found) { return !!found.checked; });
    }
    // Whether the reaction just taken back is off the message. The same emoji from someone else stays on it, and then
    // only the menu's own tick says his is gone (a2899).
    function confirmRemoved() {
      return pollFor(function () { return bubble() && !shown(); }, REACT_SHOWN_TRIES).then(function (gone) {
        if (gone) return true;
        closeMenu();
        return bgTick(APPLY_REACT_VERIFY_MS).then(openPicker).then(function (found) { return !found.code && !found.checked; });
      });
    }
    function doReact() {
      return openPicker().then(function (found) {
        return new Promise(function (resolve) {
          if (found.code) { settle(resolve, found.code, false, found.error); return; }
          if (remove && !found.checked) { settle(resolve, 9, true, ""); return; } // the emoji isn't ours -> nothing to remove
          if (!remove && found.checked) { settle(resolve, 2, true, ""); return; } // already reacted -> never unreact
          if (dry) { settle(resolve, 1, true, ""); return; } // found + verified, no click
          var hadIt = shown();
          if (!clickControl(found.item)) { settle(resolve, 3, false, "could not click the reaction"); return; }
          if (!remove) {
            confirmAdded(hadIt).catch(function (err) {
              console.warn("Bento: couldn't check a Messenger reaction", err);
              return false;
            }).then(function (ok) { settle(resolve, ok ? 0 : 11, ok, ok ? "" : "the reaction didn't show on the message"); });
            return;
          }
          confirmRemoved().catch(function (err) {
            console.warn("Bento: couldn't check a Messenger reaction", err);
            return false;
          }).then(function (gone) { settle(resolve, gone ? 8 : 10, gone, gone ? "" : "reaction still shown after removal"); });
        });
      });
    }
    return withOpenConversation(cid, doReact, function (why) {
      if (why === "later" || why === "loading") return { ok: false, retry: true, result: 6, error: "waiting for Messenger's chat list" };
      // Listed but it wouldn't open: name WHICH stage stalled (a2879), never a bare "could not open".
      return { ok: false, result: 6, error: "could not open the conversation to react -- " + openStageWords(why) };
    });
  }

  // The worker asks each open messenger.com tab what it can see, so it can route a queued action to a tab
  // that holds the target conversation rather than the first tab found (which might be on /requests/). Reply
  // with the open conversation id, the conversation ids in the Chats grid, whether a grid is present at all, and
  // (navCid) which archived chat a Bento action drove this tab to /archived/ for -- ids and counts only, never a
  // name or any message text (a2795 live-QE #12).
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_MSGR_PROBE") return undefined;
    probedAt = Date.now();
    var links = listLinks();
    var rowCids = [];
    var seen = Object.create(null);
    for (var i = 0; i < links.length; i++) {
      var c = bentoMsgrConvIdFromHref(attr(links[i], "href"));
      if (c && !seen[c]) { seen[c] = true; rowCids.push(c); }
    }
    // Signed in (S8): a Messenger login form means signed-out; a drawn conversation grid means signed-in;
    // anything else (a still-loading shell) is unknown. GUESS (a2850): the login-form selector is Facebook's
    // classic password field -- the manual-QA run confirms it against a signed-out messenger.com.
    var loggedOut = !!document.querySelector('input[name="pass"], input[type="password"]');
    var signedIn = loggedOut ? false : (links.length > 0 ? true : null);
    try {
      sendResponse({ ok: true, openCid: openConvId(), rowCids: rowCids, hasGrid: links.length > 0,
        archived: location.pathname.indexOf("/archived") === 0, navCid: archivedNavCid(), signedIn: signedIn });
    } catch (e) { void e; }
    return true;
  });

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_REACT_MESSENGER") return undefined;
    runTabJob(function () { return reactToMessage(message.react || {}); }).then(function (r) {
      chrome.runtime.sendMessage(
        { type: "BENTO_DIAG", diag: { type: "messenger-react", result: r.result, dry: (message.react && message.react.dry_run) ? 1 : 0, remove: (message.react && message.react.remove) ? 1 : 0, host: location.host } },
        function () { void chrome.runtime.lastError; }
      );
      try { sendResponse(r); } catch (e) { void e; }
    }, function () {
      chrome.runtime.sendMessage(
        { type: "BENTO_DIAG", diag: { type: "messenger-react", failed: 1, host: location.host } },
        function () { void chrome.runtime.lastError; }
      );
      try { sendResponse({ ok: false, result: -1, error: "messenger react failed" }); } catch (e) { void e; }
    });
    return true; // async response
  });

  // --- Platform phrase search: drive Messenger's OWN search box, READ-ONLY (a2865 S19, a2979) --------
  // The worker sends BENTO_SEARCH for Scott's EXACT phrase. As seen on the live page: typing it draws suggestions, the
  // last of them "Search messages for <phrase>", about a second later; Enter does nothing, and neither does a click on
  // that suggestion. Only a click on the link INSIDE it searches the message history. The results then replace both the
  // chat list and the search box, and "Back" brings those two back. No conversation is ever opened, as that would mark
  // it read. A failure answers with a short error, never the phrase. Messenger opens the results in an animation frame,
  // which a tab nobody is looking at never gets, so the page is in search mode meanwhile (Bento.searchMode).
  var MSGR_SEARCH_MAX = 50;              // cap the conversations one phrase returns (mirror GMAIL_SEARCH_MAX)
  var MSGR_SEARCH_POLL_MS = 150;         // poll interval while the page draws something
  var MSGR_SEARCH_FIELD_WAIT_MS = 4000;  // give up on the search box after this long
  var MSGR_SEARCH_ENTRY_WAIT_MS = 8000;  // give up on the "Search messages for" suggestion after this long
  var MSGR_SEARCH_QUIET_MS = 1200;       // read the results once they have stopped changing this long
  var MSGR_SEARCH_RESULTS_WAIT_MS = 8000; // give up waiting for results to settle after this long
  var MSGR_SEARCH_MODE_MS = 60 * 1000;   // longer than all of the waits together

  function searchField() {
    return q(document, 'input[aria-label="Search Messenger"]')
      || q(document, '[role="combobox"][aria-label="Search Messenger"]')
      || q(document, '[role="textbox"][aria-label="Search Messenger"]');
  }
  // Whether the page shows its message-search results, Bento's search or Scott's own. They have no search box: a
  // search inside one chat leaves it, and the chat list, in place.
  function searchResultsShown() {
    if (searchField()) return false;
    return !!q(document, '[role="button"][aria-label="Clear search"]') || chatRowLinks().some(function (link) {
      return spanTextsOf(rowOf(link)).some(bentoMsgrIsSearchSummary);
    });
  }
  // Poll ``look`` until it gives something, and resolve that, or null after ``waitMs``. bgTick-paced, so the wait is
  // real time in a hidden tab too (a2795 M22).
  function awaitDrawn(look, waitMs) {
    var waited = 0;
    return (function poll() {
      var found = look();
      if (found) return Promise.resolve(found);
      waited += MSGR_SEARCH_POLL_MS;
      if (waited >= waitMs) return Promise.resolve(null);
      return bgTick(MSGR_SEARCH_POLL_MS).then(poll);
    })();
  }
  function typeInSearch(field, phrase) {
    field.focus();
    field.value = phrase;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }
  // The link inside the "Search messages for <phrase>" suggestion, once it is drawn for THIS phrase.
  function searchEntryLink(phrase) {
    var plain = function (s) { return (s || "").replace(/["\u201c\u201d]/g, "").replace(/\s+/g, " ").trim().toLowerCase(); };
    var want = "search messages for " + plain(phrase);
    var options = document.querySelectorAll('[role="option"]');
    for (var i = 0; i < options.length; i++) {
      if (plain(text(options[i])) === want) return q(options[i], "a");
    }
    return null;
  }
  // Whether the results page says in words that nothing matched. Without it an empty page may just be slow, and must
  // not pass for "no older matches" (a2965).
  function saysNoResults() {
    return Array.prototype.some.call(document.querySelectorAll('[dir="auto"], [role="status"], [role="alert"]'), function (el) {
      return /^\s*(no (results|messages|matches)\b|nothing to show\b|(we )?(couldn|didn)['\u2019]t find\b)/i.test(text(el) || "");
    });
  }
  // Messenger draws matches in waves, so a read waits for them to settle before reading. Resolve true once the
  // set ``sigOf`` describes has been non-empty and unchanged for ``quietMs``, or false once ``waitMs`` is spent
  // without that (empty never counts as settled -- an all-empty wait runs the full ``waitMs`` and resolves
  // false). bgTick-paced so the waits are real in a hidden tab (a2795 M22). Shared by the New-message recipient
  // search and the phrase search. Never rejects.
  function bentoMsgrSettle(sigOf, pollMs, quietMs, waitMs) {
    var last = "";
    var quiet = 0;
    var waited = 0;
    return (function look() {
      return bgTick(pollMs).then(function () {
        var now = sigOf();
        quiet = now && now === last ? quiet + pollMs : 0;
        last = now;
        waited += pollMs;
        if (quiet >= quietMs) return true;
        if (waited >= waitMs) return false;
        return look();
      });
    })();
  }

  // Resolve once the results have stopped changing for MSGR_SEARCH_QUIET_MS, or the overall wait is spent. Only the
  // first MSGR_SEARCH_MAX rows can affect the capped read, so the signature stops there (gatehouse r5111895249).
  function settleSearchResults() {
    return bentoMsgrSettle(function () {
      return chatRowLinks().slice(0, MSGR_SEARCH_MAX).map(function (link) {
        return (attr(link, "href") || "") + "\x1f" + spanTextsOf(rowOf(link)).join("\x1f");
      }).join("\n");
    }, MSGR_SEARCH_POLL_MS, MSGR_SEARCH_QUIET_MS, MSGR_SEARCH_RESULTS_WAIT_MS);
  }
  // The results, one per conversation: a single match shows the old message itself, which becomes a row; several show
  // only "N matched messages", so that conversation is named in ``unchecked`` with its link, for Scott to follow.
  function collectSearchRows() {
    var links = chatRowLinks();
    var now = new Date();
    var out = { rows: [], unchecked: [], truncated: links.length > MSGR_SEARCH_MAX };
    links.slice(0, MSGR_SEARCH_MAX).forEach(function (link) {
      var row = rowOf(link);
      var spans = spanTextsOf(row);
      var wt = whenText(row, spans);
      var name = rowName(row, link, wt);
      var href = attr(link, "href") || "";
      var hit = bentoMsgrHitRow({
        cid: bentoMsgrConvIdFromHref(href),
        name: name,
        snippet: bentoMsgrPickText(spans, name, wt),
        group: rowGroup(row),
        whenText: wt,
        e2ee: bentoMsgrHrefIsE2ee(href)
      }, now);
      if (hit) out.rows.push(hit);
      else if (name) out.unchecked.push({ name: name, url: new URL(href, "https://www.messenger.com").href, unread: rowUnread(row, link) });
    });
    return out;
  }
  // Put the chat list back, and resolve whether it is there: "Back" from the results, or an emptied search box.
  function leaveSearch() {
    return Promise.resolve().then(function () {
      var field = searchField();
      if (field) {
        typeInSearch(field, "");
        if (typeof field.blur === "function") field.blur();
        return true;
      }
      // The Back beside "Clear search", not one that belongs to an open conversation.
      var at = q(document, '[role="button"][aria-label="Clear search"]');
      var back = null;
      while (at && !back) { at = at.parentElement; back = q(at, '[role="button"][aria-label="Back"]'); }
      if (!back || !clickControl(back)) return false;
      return awaitDrawn(searchField, MSGR_SEARCH_FIELD_WAIT_MS).then(Boolean);
    }).catch(function (err) {
      console.warn("Bento: could not leave Messenger's search", err && err.name);
      return false;
    });
  }
  // Drive one phrase search end to end and resolve {rows, unchecked, truncated, error, home}; it NEVER rejects, and
  // always tries to leave the tab on its chat list. Results someone is looking at stay: the worker asks again.
  function searchMessenger(phrase) {
    var step = 0; // how far it got, for the log: 1 the box, 2 the suggestion, 3 the results page, 4 what it says
    var none = function (error, errName) { return { rows: [], unchecked: [], truncated: false, error: error, errName: errName }; };
    if (searchResultsShown() && userViewing()) return Promise.resolve(none("busy"));
    Bento.searchMode(MSGR_SEARCH_MODE_MS);
    return (searchResultsShown() ? leaveSearch() : Promise.resolve(true)).then(function () {
      return awaitDrawn(searchField, MSGR_SEARCH_FIELD_WAIT_MS);
    }).then(function (field) {
      if (!field) return none("messenger search field not found");
      step = 1;
      typeInSearch(field, phrase);
      return awaitDrawn(function () { return searchEntryLink(phrase); }, MSGR_SEARCH_ENTRY_WAIT_MS).then(function (link) {
        if (!link || !realClick(link)) return none("messenger offered no message search");
        step = 2;
        return awaitDrawn(searchResultsShown, MSGR_SEARCH_RESULTS_WAIT_MS).then(function (shown) {
          if (!shown) return none("messenger didn't answer the search");
          step = 3;
          return awaitDrawn(function () { return chatRowLinks().length || saysNoResults(); }, MSGR_SEARCH_RESULTS_WAIT_MS)
            .then(function () { return chatRowLinks().length ? settleSearchResults() : false; }).then(function () {
              var found = collectSearchRows();
              if (!found.rows.length && !found.unchecked.length && !saysNoResults()) return none("messenger didn't answer the search");
              step = 4;
              return { rows: found.rows, unchecked: found.unchecked, truncated: found.truncated, error: "" };
            });
        });
      });
    }).catch(function (err) {
      return none("messenger search failed", err && err.name); // the error CLASS only, never its message (r5111895260)
    }).then(function (result) {
      return leaveSearch().then(function (home) {
        Bento.searchMode(0);
        return Object.assign(result, { home: home, step: step });
      });
    });
  }

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_SEARCH") return undefined;
    // Scott's EXACT phrase, readied for Messenger's own search box: embedded quotes stripped (the field matches
    // text literally, so a stray quote would only narrow or break the match) and trimmed. Mirrors the Gmail
    // search handler's phrase handling. Empty -> a synchronous empty answer that never touches the page.
    var phrase = String(message.query == null ? "" : message.query).replace(/"/g, "").trim();
    if (!phrase) { try { sendResponse({ rows: [], truncated: false }); } catch (e) { void e; } return; } // sync: nothing to search
    runTabJob(function () { return searchMessenger(phrase); }).then(function (r) {
      chrome.runtime.sendMessage(
        { type: "BENTO_DIAG", diag: { type: "messenger-search", rows: r.rows.length, unchecked: r.unchecked.length, truncated: r.truncated ? 1 : 0, failed: r.error ? 1 : 0, home: r.home ? 1 : 0, step: r.step, hidden: document.hidden ? 1 : 0, err: r.errName, host: location.host } },
        function () { void chrome.runtime.lastError; }
      );
      try { sendResponse({ rows: r.rows, unchecked: r.unchecked, truncated: r.truncated, error: r.error || "" }); } catch (e) { void e; }
    }, function (err) {
      // Record the error CLASS (err.name, e.g. "TypeError") in the diag so operational failures can be told
      // apart -- never the message or the phrase (gatehouse r5111687223).
      chrome.runtime.sendMessage(
        { type: "BENTO_DIAG", diag: { type: "messenger-search", failed: 1, err: err && err.name, host: location.host } },
        function () { void chrome.runtime.lastError; }
      );
      // Always answer, or the worker waits out its timeout (gatehouse #142).
      try { sendResponse({ rows: [], truncated: false, error: "messenger search failed" }); } catch (e) { void e; }
    });
    return true; // async response
  });

  Bento.start("messenger", scrapeMessenger, enrichMessengerPhotos);
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    hash: bentoMsgrHash,
    mediaId: bentoMsgrMediaId,
    convIdFromHref: bentoMsgrConvIdFromHref,
    hrefIsE2ee: bentoMsgrHrefIsE2ee,
    parseWhen: bentoMsgrParseWhen,
    parseAge: bentoMsgrParseAge,
    tsOf: bentoMsgrTs,
    parseAriaLabel: bentoMsgrParseAriaLabel,
    parseConvHeader: bentoMsgrParseConvHeader,
    proveOpenThread: bentoMsgrProveOpenThread,
    hrefIsNavTrap: bentoMsgrHrefIsNavTrap,
    isChatListAnchor: bentoMsgrIsChatListAnchor,
    logName: bentoMsgrLogName,
    isUnreadLabel: bentoMsgrIsUnreadLabel,
    words: bentoMsgrWords,
    sameMessage: bentoMsgrSameMessage,
    isPlaceholderName: bentoMsgrIsPlaceholderName,
    sanitizeNameList: bentoMsgrSanitizeNameList,
    parseDay: bentoMsgrParseDay,
    parseAriaTime: bentoMsgrParseAriaTime,
    isTimeLabel: bentoMsgrIsTimeLabel,
    pickText: bentoMsgrPickText,
    cleanName: bentoMsgrCleanName,
    subjectOf: bentoMsgrSubjectOf,
    removalFloor: bentoMsgrRemovalFloor,
    removalPass: bentoMsgrRemovalPass,
    scrapeDiag: bentoMsgrScrapeDiag,
    toSnippet: bentoMsgrToSnippet,
    isSearchSummary: bentoMsgrIsSearchSummary,
    hitRow: bentoMsgrHitRow,
    listRow: bentoMsgrListRow,
    messageRow: bentoMsgrMessageRow,
    collect: bentoMsgrCollect,
    walkBack: bentoMsgrWalkBack,
    listWalk: bentoMsgrListWalk,
    backfill: bentoMsgrBackfill,
    actionControl: bentoMsgrActionControl,
    reportTaken: bentoMsgrReportTaken,
    reactionItem: bentoMsgrReactionItem,
    parseReactions: bentoMsgrParseReactions,
    reactionSig: bentoMsgrReactionSig,
    readReactorDialog: bentoMsgrReadReactorDialog,
    attachReactors: bentoMsgrAttachReactors,
    isPending: bentoMsgrIsPending,
    supersededId: bentoMsgrSupersededId,
    shareUrl: bentoMsgrShareUrl,
    readMedia: bentoMsgrReadMedia,
    REACTIONS: MESSENGER_REACTIONS,
    requestClass: bentoMsgrRequestClass,
    isLeftGroupRow: bentoMsgrIsLeftGroupRow,
    MESSENGER_ACCOUNT: MESSENGER_ACCOUNT
  };
}
