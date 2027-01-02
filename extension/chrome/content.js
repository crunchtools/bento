// content.js — Bento Gmail scraper (https://mail.google.com/*).
//
// Loads after common.js in the same world and registers a "gmail" source.
// Reads the currently-rendered thread list from the DOM; sends nothing but
// message fields, never cookies or tokens.

// The reply for an apply-batch that found the Gmail tab not ready: NOTHING in the batch was tried,
// so each action is reported retry:true. That tells the server to HOLD it pending (with a backoff)
// rather than fail it -- see hold_action_not_ready server-side -- so the action applies once the tab
// is ready instead of bouncing the mail back into the inbox. Pure and exported for node:test.
function bentoNotReadyResults(actions) {
  return (Array.isArray(actions) ? actions : []).map(function (a) {
    return { id: a.id, ok: false, retry: true, error: "Gmail session not ready" };
  });
}

// Actions that change Gmail through one label mutate (content.js applyGroup) and so can be folded
// with others on the SAME thread into a single atomic mutate. ``snooze`` is excluded (it is a
// different two-op request, snoozeThread); an unknown action is excluded so applyGroup reports it
// unsupported rather than silently dropping it into a merge.
var BENTO_MERGEABLE_ACTIONS = {
  relabel: true, delabel: true, archive: true, trash: true,
  read: true, unread: true, star: true, unstar: true, unsnooze: true, unarchive: true
};

// Group an apply batch so every mergeable action on the SAME single Gmail thread applies as ONE
// atomic mutate. Filing queues a ``relabel`` and an ``archive`` as two rows handed out together
// (store.pending_actions); as two separate mutates the second can lose Gmail's per-thread revision
// race and come back 200 without applying -- the archive reported done that never leaves the inbox.
// One mutate removes the second, so label and inbox-removal land together or not at all. A
// multi-thread action, a snooze, or an unknown verb is never merged (its own group of one), so a
// single action behaves exactly as before. Pure and exported for node:test.
function bentoGroupActions(actions) {
  var list = Array.isArray(actions) ? actions : [];
  var groups = [];
  var byThread = {};
  list.forEach(function (a) {
    var ids = a && Array.isArray(a.gmail_thread_ids) ? a.gmail_thread_ids : [];
    var key = BENTO_MERGEABLE_ACTIONS[a && a.action] && ids.length === 1 ? ids[0] : null;
    if (key === null) {
      groups.push([a]); // its own group: multi-thread, snooze, or unknown verb
      return;
    }
    if (byThread[key]) {
      byThread[key].push(a);
    } else {
      var group = [a];
      byThread[key] = group;
      groups.push(group);
    }
  });
  return groups;
}

// Decide whether Gmail actually applied a label change, from the content-free {decimalThreadId:
// [label,...]} map the mutate response echoed back (gmail-sync.js confirmLabels). ``spec`` is the
// change asked for: {add, remove, threads} (threads are decimal ids). A target thread is confirmed
// when every ``add`` label is present on it and every ``remove`` label is gone. Returns {ok, error}:
// ok:false (so the server retries, then rolls Bento back to match Gmail) only when a target thread
// IS in the response and plainly still carries a removed label or lacks an added one. When there is
// no response map, or it names none of the target threads, this trusts the HTTP 200 (ok:true) -- a
// belt-and-braces check that never makes a working mutate look failed. Pure and exported for node:test.
function bentoConfirmChange(spec, confirm) {
  if (!confirm || typeof confirm !== "object") return { ok: true, error: "" };
  var add = spec && Array.isArray(spec.add) ? spec.add : [];
  var remove = spec && Array.isArray(spec.remove) ? spec.remove : [];
  var threads = spec && Array.isArray(spec.threads) ? spec.threads : [];
  for (var i = 0; i < threads.length; i++) {
    var labels = confirm[threads[i]];
    if (!Array.isArray(labels)) continue; // response did not carry this thread: no evidence either way
    var present = {};
    labels.forEach(function (l) { present[l] = true; });
    for (var r = 0; r < remove.length; r++) {
      if (present[remove[r]]) {
        return { ok: false, error: "Gmail accepted the change but did not apply it (still " + remove[r] + ")" };
      }
    }
    for (var d = 0; d < add.length; d++) {
      if (!present[add[d]]) {
        return { ok: false, error: "Gmail accepted the change but did not apply it (missing " + add[d] + ")" };
      }
    }
  }
  return { ok: true, error: "" };
}

// The account URL this Gmail tab reduces to -- the mailbox (and a popped-out window), carrying no
// conversation, thread or #view path (constitution P1, P2). Mirrors drivers.js bentoGmailAccountUrl for
// the page context, since drivers.js runs only in the worker. "" when the href is not a mailbox URL.
// Pure and exported for node:test.
function bentoGmailUrlKey(href) {
  var origin = /^https?:\/\/[^/]+/.exec(href || "");
  var path = /\/mail\/u\/\d+(?:\/d\/[^/?#]+)?/.exec(href || "");
  return origin && path ? origin[0] + path[0] + "/" : "";
}

// The BENTO_WHOAMI reply: the tab's account, the account URL it reduces to (url_key, which the worker
// matches a tab to an account by, spec 003 §3.5), and whether its page script has seen a Gmail session.
// A probe that timed out or failed (the page script never loaded) counts as no session, so the
// worker prefers another tab on the account. Pure and exported for node:test.
function bentoWhoamiReply(account, state, urlKey) {
  return { account: account, url_key: urlKey || "", session: !!(state && state.session === true) };
}

// Whether the given DOM scope offers a Gmail reaction: Gmail draws a "button[aria-label='Add reaction']"
// on each message a reader may react to, and greys (removes) it on the messages it won't take -- group
// mail most of all (spec 003 §4, S21). The react dry-run reports this so the webapp greys B7's react
// chip per message. Pure and exported for node:test. GUESS (a2850): the exact aria-label is from a live
// capture; the manual-QA B7 run confirms it against grouped and ungrouped mail.
function bentoGmailCanReact(scope) {
  return !!(scope && scope.querySelector && scope.querySelector('button[aria-label="Add reaction"]'));
}

// Gmail's internal web-sync label ids (the ^-prefixed strings in a message's label list, m[10]) that
// mark an inbox category, mapped to the #category token the server knows (store.py CATEGORY_LABEL_PATHS).
// Both families are matched -- the current ^smartlabel_* and the older ^sq_ig_i_* -- so a vocabulary
// shift can't silently drop the tabs. Primary (^..._personal) is mapped and swept like the rest now: a
// message can carry a personal marker AND another category, and Gmail lists it under every matching tab,
// so Primary isn't the "no other category" remainder. The categoryShapes diag confirms the live strings
// (the ^..._purchases ids are a best guess until it does; an unmapped id just never lands a category).
var BENTO_CATEGORY_SYNC_LABELS = {
  "^smartlabel_personal": "primary",
  "^sq_ig_i_personal": "primary",
  "^smartlabel_promo": "promotions",
  "^sq_ig_i_promo": "promotions",
  "^smartlabel_social": "social",
  "^sq_ig_i_social": "social",
  "^smartlabel_notification": "updates",
  "^sq_ig_i_notification": "updates",
  "^smartlabel_group": "forums",
  "^sq_ig_i_group": "forums",
  "^smartlabel_purchases": "purchases",
  "^sq_ig_i_purchases": "purchases"
};

// Label strings that look like a category marker, for the content-free categoryShapes confirmation
// tally (not the mapping): the two known families plus any id carrying a category word, so an
// unrecognised scheme still shows up in the diag log rather than vanishing. Label ids only.
var BENTO_CATEGORY_HINT_RE = /^\^(smartlabel|sq_ig)|promo|social|notif|group|forum|updat|person|purchas|receipt|categ/i;

// Categorise one inbox read for the per-category truth and the content-free confirmation diag.
// ``cells`` is the read's messages as {hex, labels}. Returns {categories, categoryShapes}: categories
// ({token: [hex...]}) carries every category including primary (empty when it has no mail) so a
// complete read clears a category Gmail emptied, not just adds to a full one; categoryShapes tallies
// each category-looking label id seen (ids only, never content) so the live strings are confirmed, and
// a label from an unrecognised family is still tallied even though it maps to no category. A message
// sits in EVERY category its labels mark (Gmail lists one message under every matching tab, so a
// personal+notification receipt is in both primary and updates). Pure and exported for node:test.
function bentoInboxCategories(cells) {
  var categories = { primary: [], social: [], promotions: [], updates: [], forums: [], purchases: [] };
  var categoryShapes = {};
  (Array.isArray(cells) ? cells : []).forEach(function (cell) {
    var labels = cell && Array.isArray(cell.labels) ? cell.labels : [];
    var seen = {};
    labels.forEach(function (l) {
      var token = BENTO_CATEGORY_SYNC_LABELS[l] || "";
      if (token && categories[token] && cell.hex && !seen[token]) {
        seen[token] = true;
        categories[token].push(cell.hex);
      }
      if (BENTO_CATEGORY_HINT_RE.test(l)) categoryShapes[l] = (categoryShapes[l] || 0) + 1;
    });
  });
  return { categories: categories, categoryShapes: categoryShapes };
}

// Content-free skip tally for one Gmail list scrape. bentoGmailScrapeCounts() seeds a zeroed tally
// and bentoGmailCountOutcome(counts, outcome) folds in one row's coarse outcome IN PLACE -- "parsed"
// for a kept row, or a skip reason like "no_subject_or_sender"/"malformed_row" -- so the scrape
// counts as it goes and keeps no per-row array. Counts ONLY -- never a subject, address, name, id or
// message text. Mirrors the chat scrapers' "failures" counter (messenger-content.js) so Gmail rows
// silently dropped by selector drift are visible.
function bentoGmailScrapeCounts() {
  return {
    seen: 0,
    parsed: 0,
    skipped: 0,
    skipped_no_subject_or_sender: 0,
    skipped_malformed_row: 0,
    skipped_draft: 0
  };
}
function bentoGmailCountOutcome(counts, outcome) {
  counts.seen += 1;
  if (outcome === "parsed") { counts.parsed += 1; return counts; }
  counts.skipped += 1;
  if (outcome === "no_subject_or_sender") counts.skipped_no_subject_or_sender += 1;
  else if (outcome === "malformed_row") counts.skipped_malformed_row += 1;
  else if (outcome === "draft") counts.skipped_draft += 1;
  return counts;
}

// Did the body Bento typed actually reach the editor? An empty body always "lands"; otherwise its
// first chunk must appear in what the editor now shows. Pure and exported for node:test; shared by
// the insert (to pick a fallback) and fillCompose (to report the failure).
function bentoBodyLanded(body, got) {
  var want = (body || "").trim();
  if (!want) return true;
  return (got || "").indexOf(want.slice(0, 24)) >= 0;
}

// Confirm a label change from a fresh read of the thread (a2821). ``named`` is the message hexes the
// change named, so mail that arrived meanwhile can't fail it. Every one of them must have lost each
// removed label. Each added label must be on every one that was received; Scott's own sent copies (^f)
// may not take one, but at least one message must have it. A read that doesn't hold the thread proves
// nothing, so it is never a pass. Pure, node-tested.
function bentoConfirmMutate(named, change, messages) {
  var remove = change && Array.isArray(change.remove) ? change.remove : [];
  var add = change && Array.isArray(change.add) ? change.add : [];
  var mine = (Array.isArray(messages) ? messages : []).filter(function (m) { return named.indexOf(m.hex) >= 0; });
  if (!mine.length) return { ok: false, error: "Gmail no longer shows the thread, so the change is unconfirmed" };
  function has(m, label) { return (m.labels || []).indexOf(label) >= 0; }
  for (var i = 0; i < remove.length; i++) {
    if (mine.some(function (m) { return has(m, remove[i]); })) {
      return { ok: false, error: "Gmail still shows " + remove[i] + " on the thread" };
    }
  }
  for (var j = 0; j < add.length; j++) {
    var on = mine.filter(function (m) { return has(m, add[j]); });
    if (!on.length || mine.some(function (m) { return !has(m, add[j]) && !has(m, "^f"); })) {
      return { ok: false, error: "Gmail did not add " + add[j] + " to the whole thread" };
    }
  }
  return { ok: true, error: "" };
}

// The Bento folders Gmail's own labels put each message of a read in: {hex: ["Spam"|"Trash"|"Sent"]},
// with [] for a message in none of them. Read off the message, never off which list it was in. Pure
// and exported for node:test.
function bentoGmailFolders(messages) {
  var folders = {};
  messages.forEach(function (m) {
    folders[m.hex] = [["^s", "Spam"], ["^k", "Trash"], ["^f", "Sent"]].filter(function (pair) {
      return m.labels.indexOf(pair[0]) >= 0;
    }).map(function (pair) { return pair[1]; });
  });
  return folders;
}

// The Gmail label ids each message of a read carried, by message hex: {hex: ["^i", "^x_3", ...]}. Only
// label ids (a caret then non-space, up to 80 chars) are kept -- never a subject, name or address -- so
// what the server stores from an action's before/after carries no mail content. Pure, node-tested.
function bentoLabelIds(messages) {
  var out = {};
  (Array.isArray(messages) ? messages : []).forEach(function (m) {
    if (!m || !m.hex) return;
    out[m.hex] = (Array.isArray(m.labels) ? m.labels : []).filter(function (l) {
      return typeof l === "string" && /^\^\S{1,80}$/.test(l);
    });
  });
  return out;
}

// The Gmail search for the minute around a message's legacy hex id: the id's high bits are the
// millisecond Gmail filed it. "" when the id is not one.
function bentoGmailMinute(where, hex) {
  if (!/^[0-9a-f]{14,16}$/.test(hex || "")) return "";
  var sec = Math.floor(Number(BigInt("0x" + hex) >> 20n) / 1000);
  return where + " after:" + (sec - 60) + " before:" + (sec + 60);
}

// The Gmail search that finds one message anywhere (archive, trash and spam included) from its id
// alone. Trash and spam are named because Gmail's in:anywhere leaves both out of a list like this one,
// so a delete it made looked like a thread that had vanished. Pure and exported for node:test.
function bentoGmailWindowQuery(hex) { return bentoGmailMinute("(in:anywhere OR in:trash OR in:spam)", hex); }

// Whether Gmail labels a message as the reminder it adds to a conversation when a snooze ends. That is
// not mail, so Bento never stores it, but it holds the conversation in Gmail's inbox like any message, so
// archive and trash must still cover it. Pure and exported for node:test.
function bentoIsReminder(labels) { return Array.isArray(labels) && labels.indexOf("^t_r") >= 0; }

// What to do about a draft Bento keeps a copy of in Gmail. ``want`` is the server's order {discard, saved_ms,
// known_ms}; ``copy`` is that draft as Gmail has it now ({ts}) or null; ``whole`` says the drafts list wasn't
// cut off. Gmail gives a draft a new time on each edit, so a time Bento didn't set means Scott changed it
// there, and his version stays. "create", "update", "discard", "gone" (nothing left to discard), "left"
// (Gmail's now, hands off) or "wait" (can't tell yet: a list lags a change by a moment). Pure, node-tested.
var BENTO_DRAFT_LAG_MS = 60000;
function bentoDraftStep(want, copy, whole, now) {
  if (copy) {
    if (want.known_ms.indexOf(copy.ts) < 0) return "left";
    return want.discard ? "discard" : "update";
  }
  if (!whole || now - want.saved_ms < BENTO_DRAFT_LAG_MS) return "wait";
  if (want.discard) return "gone";
  return want.saved_ms ? "left" : "create";
}

// How many bytes a value takes in a request to Bento. Escaping makes it more than the text itself.
function bentoWireBytes(value) { return new TextEncoder().encode(JSON.stringify(value)).length; }

// A message's source cut to ``maxBytes`` on the wire: its biggest encoded files are emptied, one at a time,
// until it fits. The text and every file's name stay. "" when even that isn't enough. Pure, node-tested.
function bentoFitSource(eml, maxBytes) {
  var over = bentoWireBytes(eml) - maxBytes;
  if (over <= 0) return eml;
  var runs = []; // each stretch of base64 lines, [start, end)
  var start = -1;
  for (var at = 0; at < eml.length;) {
    var next = eml.indexOf("\n", at) + 1 || eml.length;
    var full = /^[A-Za-z0-9+/]{40,}={0,2}\r?\n?$/.test(eml.slice(at, next));
    if (full && start < 0) start = at;
    if (start >= 0 && (!full || next === eml.length)) {
      // The stretch ends with one shorter line, or none.
      var tail = full || /^[A-Za-z0-9+/]+={0,2}\r?\n?$/.test(eml.slice(at, next));
      runs.push([start, tail ? next : at]);
      start = -1;
    }
    at = next;
  }
  var dropped = [];
  runs.sort(function (a, b) { return (b[1] - b[0]) - (a[1] - a[0]); }).forEach(function (run) {
    if (over <= 0) return;
    dropped.push(run);
    over -= bentoWireBytes(eml.slice(run[0], run[1])) - 2; // less the two quotes
  });
  if (over > 0) return "";
  var kept = [];
  var from = 0;
  dropped.sort(function (a, b) { return a[0] - b[0]; }).forEach(function (run) {
    kept.push(eml.slice(from, run[0]));
    from = run[1];
  });
  return kept.join("") + eml.slice(from);
}

// A plain-text reply as the HTML Gmail's own editor makes of it: one block per line, nothing live. Pure.
function bentoDraftHtml(text) {
  var lines = String(text || "").replace(/\r\n?/g, "\n").split("\n").map(function (line) {
    return "<div>" + (line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") || "<br>") + "</div>";
  });
  return '<div dir="ltr">' + lines.join("") + "</div>";
}

// The same words, whatever the line breaks and spacing an editor made of them. Pure, node-tested.
function bentoSameText(a, b) {
  var flat = function (s) { return String(s || "").replace(/\s+/g, " ").trim(); };
  return flat(a) === flat(b);
}

// The addresses in one of Bento's To or Cc lines ('"Lee, Kim" <kim@example.com>, bob@example.com'), each once, or null
// when any entry has no usable address. Pure, node-tested.
function bentoRecipients(line) {
  var entries = String(line || "").match(/(?:"(?:[^"\\]|\\.)*"|<[^>]*>|[^,;])+/g) || [];
  var found = [];
  for (var i = 0; i < entries.length; i++) {
    var entry = entries[i].trim();
    if (!entry) continue;
    var angled = /<([^<>]*)>$/.exec(entry);
    var address = (angled ? angled[1] : entry).trim();
    if (!/^[^\s@"<>(),;:]+@[^\s@"<>(),;:]+$/.test(address)) return null;
    if (!bentoHasAddress(found, address)) found.push(address);
  }
  return found;
}

function bentoHasAddress(list, address) {
  return list.some(function (other) { return other.toLowerCase() === address.toLowerCase(); });
}

// Whether two address lists name the same people. A list that couldn't be read (null) matches nothing. Pure.
function bentoSamePeople(a, b) {
  return !!a && !!b && a.length === b.length && a.every(function (address) { return bentoHasAddress(b, address); });
}

// The link that has Gmail open a new message to these people, or "" when a line holds something that isn't an
// address. Gmail decodes the fields after "?" but not the part before it, so To goes in as a field. Pure, node-tested.
function bentoMailtoLink(draft) {
  var to = bentoRecipients(draft.to), cc = bentoRecipients(draft.cc);
  if (!to || !cc) return "";
  return "mailto:?to=" + encodeURIComponent(to.join(",")) + (cc.length ? "&cc=" + encodeURIComponent(cc.join(",")) : "") +
    "&subject=" + encodeURIComponent(draft.subject || "");
}

// Whether the draft in a compose (``shown``) is still exactly the copy Bento saved in Gmail (``held``): the same
// draft, people, subject and words. Pure, node-tested.
function bentoIsCopy(held, shown) {
  return shown.id === held.id && !!shown.bcc && !shown.bcc.length && bentoSameText(held.subject, shown.subject) &&
    bentoSameText(held.body, shown.body) && bentoSamePeople(bentoRecipients(held.to), shown.to) &&
    bentoSamePeople(bentoRecipients(held.cc), shown.cc);
}

// Why a compose must not be sent, or "": ``shown`` is what Gmail has on it, {to, cc, bcc, subject}, each null
// when it couldn't be read. It has to be exactly who and what Bento shows, and nobody in Bcc. Pure, node-tested.
function bentoSendProblem(draft, shown) {
  var unread = ["to", "cc", "bcc"].filter(function (name) { return !shown[name]; });
  if (unread.length) return "Not sent: Bento couldn't read who is in " + unread.map(function (name) {
    return name.charAt(0).toUpperCase() + name.slice(1);
  }).join(", ") + " in Gmail";
  var same = bentoSamePeople(bentoRecipients(draft.to), shown.to) && bentoSamePeople(bentoRecipients(draft.cc), shown.cc);
  if (!same || shown.bcc.length) return "Not sent: the recipients in Gmail aren't the ones Bento shows";
  return shown.subject !== null && bentoSameText(draft.subject, shown.subject) ? ""
    : "Not sent: the subject in Gmail isn't the one Bento shows";
}

// Pick the inline Reply / Reply all / Forward control for a draft kind from the controls on the page.
// Gmail's class letters (bkH/bkG/bkI) are NOT stable across layouts -- on a one-recipient thread the
// second control is Forward, not Reply all -- so match on each control's VISIBLE TEXT (case-folded),
// not its classes. ``controls`` is [{text, aria}] in page order; returns {index, kind, fallback}. The
// LAST text match wins (the footer controls sit after any per-message ones). Reply all with no Reply
// all control falls back to Reply only when the draft is known to go to one person (``oneRecipient``),
// where the two are the same; otherwise the reply would silently lose people, so nothing is picked.
// index -1 when nothing matched. Pure and exported for node:test.
function bentoPickControl(controls, kind, oneRecipient) {
  var labels = { reply: "reply", reply_all: "reply all", forward: "forward" };
  var list = Array.isArray(controls) ? controls : [];
  function lastMatch(want) {
    var idx = -1;
    for (var i = 0; i < list.length; i++) {
      var c = list[i] || {};
      if (String(c.text || "").trim().toLowerCase() === want ||
          String(c.aria || "").trim().toLowerCase() === want) idx = i;
    }
    return idx;
  }
  var idx = lastMatch(labels[kind] || labels.reply);
  if (idx >= 0) return { index: idx, kind: kind, fallback: false };
  if (kind === "reply_all" && oneRecipient) {
    var ri = lastMatch(labels.reply);
    if (ri >= 0) return { index: ri, kind: "reply", fallback: true };
  }
  return { index: -1, kind: kind, fallback: false };
}

// The Gmail-search hash that surfaces a conversation we need to reply to when its list row isn't
// drawn (another tab, or paged out). Searches by exact subject; the caller still clicks only the
// result row whose legacy id matches, so the query just has to list the thread. "" when there is no
// subject to search for. Pure and exported for node:test.
function bentoGmailSearchHash(subject) {
  var s = (subject || "").trim().replace(/"/g, "");
  if (!s) return "";
  return "#search/" + encodeURIComponent('subject:"' + s + '"');
}

// The Gmail system-label edits each mirrored action makes -- one source of truth the content script
// and tests share. ^i inbox, ^k trash, ^s spam, ^u unread, ^t starred, ^t_z snoozed; Report spam adds
// ^s and drops the thread from the inbox, same shape as trash.
var BENTO_ACTION_LABELS = {
  archive: { add: [], remove: ["^i"] },
  unarchive: { add: ["^i"], remove: [] },
  trash: { add: ["^k"], remove: ["^i", "^t_z"] },
  spam: { add: ["^s"], remove: ["^i", "^t_z"] },
  read: { add: [], remove: ["^u"] },
  unread: { add: ["^u"], remove: [] },
  star: { add: ["^t"], remove: [] },
  unstar: { add: [], remove: ["^t"] },
  unsnooze: { add: ["^i"], remove: ["^t_z"] }
};

(function () {
  "use strict";

  // Required under node:test (no browser) only for the pure export below; skip all browser wiring so
  // requiring the file never touches window.
  if (typeof window === "undefined") return;
  // Needs common.js. The flag names the Bento copy this script started under: a second injection into a
  // live page does nothing, and one after an extension reload (a new Bento) starts fresh.
  if (!window.Bento || window.__bentoGmailStarted === window.Bento) return;
  window.__bentoGmailStarted = window.Bento;

  var Bento = window.Bento;
  var q = Bento.q;
  var attr = Bento.attr;
  var text = Bento.text;

  // How far up from a row to look for Gmail's id attributes.
  var GMAIL_ID_HOPS = 5;

  // Read a single attribute off a row, its descendants, or a near ancestor.
  // Gmail hangs its ids on the row element, on a descendant span, or on a
  // wrapping ancestor depending on the view, so look in all three: own first,
  // then subtree, then walk up a few ancestors.
  function rowAttr(row, name) {
    var own = attr(row, name);
    if (own) return own;
    var desc = null;
    try {
      desc = row.querySelector("[" + name + "]");
    } catch (e) {
      console.warn("Bento: row attr query failed for", name, e);
      desc = null;
    }
    var dv = desc ? attr(desc, name) : "";
    if (dv) return dv;
    var node = row;
    var hops = 0;
    while (node && hops <= GMAIL_ID_HOPS) {
      var av = attr(node, name);
      if (av) return av;
      node = node.parentElement;
      hops++;
    }
    return "";
  }

  // A Gmail legacy hex id (thread or message) is the same 64-bit id as its "f" decimal
  // (thread-f:/msg-f:), just base 16 vs base 10. Convert with BigInt so the >2^53 ids stay
  // exact. "" for anything that is not pure hex, so a bad id yields no permmsgid URL.
  function hexToDecimal(hex) {
    if (!/^[0-9a-f]+$/i.test(hex || "")) return "";
    try {
      return BigInt("0x" + hex).toString(10);
    } catch (e) {
      return "";
    }
  }

  // Build the om ("show original") URL pair for one message. Primary keys on the
  // msg-f decimal the caller passes (permmsgid=msg-f:<decimal>) -- callers pass the
  // message's OWN id first, so the permmsgid targets that message; the fallback keys
  // on the legacy hex thread id (th=<hex>). Either piece may be missing -> that URL is "".
  function buildOmUrls(authuser, ik, threadFDecimal, legacyThreadHex) {
    var base =
      "https://mail.google.com/mail/u/" +
      encodeURIComponent(authuser || "0") +
      "/?ik=" +
      encodeURIComponent(ik) +
      "&view=om";
    return {
      primary: threadFDecimal
        ? base + "&permmsgid=" + encodeURIComponent("msg-f:" + threadFDecimal)
        : "",
      fallback: legacyThreadHex
        ? base + "&th=" + encodeURIComponent(legacyThreadHex)
        : ""
    };
  }

  // Self-check (reference, not executed):
  //   buildOmUrls("1","abc","42","19aef").primary  ends with
  //     "/mail/u/1/?ik=abc&view=om&permmsgid=msg-f%3A42"
  //   buildOmUrls("1","abc","","19aef").fallback   ends with
  //     "/mail/u/1/?ik=abc&view=om&th=19aef"

  // The om ("show original") endpoint returns an HTML *viewer page*, not raw source. That page
  // carries a "Download Original" link (view=att...&disp=comp) to the real RFC 822 bytes. Pull
  // that link out so we can fetch and store the actual message source -- with real headers and
  // a timezone-correct Date -- rather than the HTML wrapper. "" when no such link is present.
  function downloadOriginalUrl(omHtml) {
    var m = (omHtml || "").match(/href="([^"]*view=att[^"]*disp=comp[^"]*)"/i);
    if (!m) return "";
    var href = m[1].replace(/&amp;/g, "&");
    try {
      return new URL(href, location.origin).href;
    } catch (e) {
      return location.origin + (href.charAt(0) === "/" ? href : "/" + href);
    }
  }

  // A fetched body looks like real RFC 822 source when it does NOT start with an HTML document
  // tag (the om viewer page and Gmail error pages are HTML). Cheap guard so a redirect/HTML
  // body never gets stored as a message's eml.
  function looksLikeRawSource(text) {
    return !!text && !/^\s*<(?:!doctype|html)/i.test(text);
  }

  // Read the three id attributes off a list row and normalise them. Fails soft:
  // any missing attribute comes back "". hasThreadId/hasLegacyThread/hasLegacyMsg
  // feed the diagnostics counters.
  function readGmailIds(row) {
    var threadIdRaw = rowAttr(row, "data-thread-id");
    var legacyThreadHex = rowAttr(row, "data-legacy-thread-id");
    var legacyMsgHex = rowAttr(row, "data-legacy-last-message-id");
    // The latest message that isn't a draft: a different one, or none, when the latest is. Without that id,
    // Gmail's own "Draft" beside the senders says it.
    var lastMail = row.querySelector("[data-legacy-last-non-draft-message-id]");
    // data-thread-id reads "#thread-f:<decimal>" (sometimes without the "#"); the
    // om permmsgid wants just that decimal.
    var fMatch = /thread-f:(\d+)/.exec(threadIdRaw || "");
    return {
      threadIdRaw: threadIdRaw,
      threadFDecimal: fMatch ? fMatch[1] : "",
      legacyThreadHex: legacyThreadHex,
      legacyMsgHex: legacyMsgHex,
      isDraft: lastMail ? attr(lastMail, "data-legacy-last-non-draft-message-id") !== legacyMsgHex : !!q(row, ".yW .boq"),
      hasThreadId: !!threadIdRaw,
      hasLegacyThread: !!legacyThreadHex,
      hasLegacyMsg: !!legacyMsgHex
    };
  }

  // --- Full-source (RFC 822) fetch via Gmail's "Show original" endpoint. ------
  //
  // From the content script we are same-origin to mail.google.com, so a
  // credentialed fetch of the om ("original message") view returns the raw
  // RFC 822 source using the user's own session. We never read cookies or
  // tokens; the browser attaches the session itself. Anything that fails here
  // leaves `eml` empty and the server falls back to the projected fields.

  // Small concurrency so a 200-row inbox never fires 200 fetches at once.
  var OM_FETCH_CONCURRENCY = 3;
  var OM_FETCH_TIMEOUT_MS = 15000;

  // The real ik ("id key", a per-session value Gmail bakes into its own URLs)
  // lives on window.GLOBALS[9] in the PAGE (MAIN) world, which this isolated
  // content script cannot read. Ask the service worker to run a MAIN-world
  // injection in our own tab and hand the value back. Memoised to one round-trip
  // per page load; falls back to scanning a rendered ik=<hex> URL out of the
  // inline HTML when the injection returns "" or the channel fails. Always
  // resolves.
  var ikPromise = null;
  function resolveIk() {
    if (ikPromise) return ikPromise;
    ikPromise = new Promise(function (resolve) {
      var settled = false;
      function finish(val) {
        if (settled) return;
        settled = true;
        if (val) {
          resolve(val);
          return;
        }
        // Recover ik from a rendered URL in the DOM; it appears as ik=<hex>,
        // sometimes escaped (ik=<hex> / ik%3D<hex>).
        var html = document.documentElement
          ? document.documentElement.innerHTML
          : "";
        var m = html.match(/ik(?:=|\\u003d|%3D)([0-9a-f]{6,})/i);
        resolve((m && m[1]) || "");
      }
      try {
        chrome.runtime.sendMessage({ type: "BENTO_GET_IK" }, function (resp) {
          if (chrome.runtime.lastError) {
            finish("");
            return;
          }
          finish(resp && resp.ik ? String(resp.ik) : "");
        });
      } catch (e) {
        finish("");
      }
    });
    return ikPromise;
  }

  // authuser index from this tab's own /mail/u/<N>/ path; "" when absent (URL
  // builders default to "0", the diag reports it verbatim). Each signed-in
  // account has its own tab, so every content script uses ITS OWN tab's N.
  function gmailAuthUser() {
    var m = location.pathname.match(/\/mail\/u\/(\d+)\//);
    return m ? m[1] : "";
  }

  // Per-scrape id-recovery stats, filled by scrapeGmail and read by sendDiag.
  // These describe the scrape (row counts + which ids were present); enrichGmail
  // adds the fetch outcome at send time.
  var lastScrape = {
    account_n: "",
    rows: 0,
    had_thread_id: 0,
    had_legacy_thread: 0,
    had_legacy_msg: 0,
    counts: bentoGmailScrapeCounts()
  };

  // Emit ONE privacy-safe diagnostic per batch so a single scrape tells us why id
  // recovery did or did not work. It carries NO message content — no subjects,
  // bodies, snippets, addresses, or label names — only counts, booleans, a status
  // code, and a short status note. Routed through the worker, which POSTs it to
  // BENTO_URL + "/api/diag" the same way batches are POSTed. Never throws.
  function sendDiag(stats) {
    try {
      var diag = {
        type: "gmail-id-recovery",
        account_n: lastScrape.account_n,
        rows: lastScrape.rows,
        had_thread_id: lastScrape.had_thread_id,
        had_legacy_thread: lastScrape.had_legacy_thread,
        had_legacy_msg: lastScrape.had_legacy_msg,
        // Counts-only scrape tally: rows SEEN, PARSED (kept) and SKIPPED, broken
        // down by coarse reason, so selector/parse drift that silently drops rows
        // is visible. Counts only -- never a subject, address, name, id or text.
        seen: lastScrape.counts.seen,
        parsed: lastScrape.counts.parsed,
        skipped: lastScrape.counts.skipped,
        skipped_no_subject_or_sender: lastScrape.counts.skipped_no_subject_or_sender,
        skipped_malformed_row: lastScrape.counts.skipped_malformed_row,
        ik_found: !!stats.ik_found,
        fetched_ok: stats.fetched_ok,
        fetch_failed: stats.fetch_failed,
        last_fetch_status: stats.last_fetch_status,
        note: stats.note || ""
      };
      console.warn(
        "Bento gmail id-recovery:",
        "rows=" + diag.rows,
        "legacyMsgIds=" + diag.had_legacy_msg,
        "ik=" + diag.ik_found,
        "om_ok=" + diag.fetched_ok,
        "om_fail=" + diag.fetch_failed,
        "status=" + diag.last_fetch_status
      );
      chrome.runtime.sendMessage({ type: "BENTO_DIAG", diag: diag }, function () {
        void chrome.runtime.lastError;
      });
    } catch (e) {
      console.warn("Bento: diagnostic emit failed", e);
      return;
    }
  }

  // Fetch one om URL. Never rejects: resolves {ok, status, text}, with text only
  // on a 2xx so a 404/redirect body never masquerades as message source.
  function fetchOm(url) {
    var controller =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = controller
      ? setTimeout(function () {
          controller.abort();
        }, OM_FETCH_TIMEOUT_MS)
      : null;
    var opts = { credentials: "include" };
    if (controller) opts.signal = controller.signal;
    function done(value) {
      if (timer) clearTimeout(timer);
      return value;
    }
    return fetch(url, opts)
      .then(function (res) {
        var status = res.status;
        var ok = res.ok;
        return res.text().then(
          function (txt) {
            return done({ ok: ok, status: status, text: ok ? txt || "" : "" });
          },
          function () {
            return done({ ok: false, status: status, text: "" });
          }
        );
      })
      .catch(function (err) {
        console.warn("Bento: om fetch failed", err);
        return done({ ok: false, status: 0, text: "" });
      });
  }

  // Mark the rows whose conversation Gmail itself labels as inbox (``gmail_inbox``). Only those may bring one back
  // into Bento's inbox: the page's address is no proof of which folder a drawn row belongs to (a2904).
  function markInbox(messages) {
    var threadOf = function (m) { return hexToDecimal(m.source_thread_id) || m._omDecimal || ""; };
    return gm("inInbox", { threads: messages.map(threadOf).filter(Boolean) }, SESSION_PROBE_MS).then(function (resp) {
      var inbox = resp.threads || [];
      messages.forEach(function (m) { if (inbox.indexOf(threadOf(m)) >= 0) m.gmail_inbox = true; });
    }, function (err) { console.warn("Bento: couldn't ask which rows are inbox mail", err); });
  }

  // common.js calls this after de-dup with ONLY the rows about to be sent, so we
  // fetch full source for new/changed messages only. Fills msg.eml in place and
  // ALWAYS resolves (never rejects) so sending proceeds regardless. It also emits
  // exactly one privacy-safe diagnostic per batch (see sendDiag). The ik is
  // resolved once per page load via the MAIN-world injection before any URL is
  // built.
  function enrichGmail(messages) {
    return markInbox(messages).then(resolveIk).then(function (ik) {
      var stats = {
        ik_found: !!ik,
        fetched_ok: 0,
        fetch_failed: 0,
        last_fetch_status: 0,
        note: ik ? "" : "ik unavailable"
      };
      var authuser = gmailAuthUser();

      function finish() {
        // _omDecimal is a transient carried from scrape; never ship it.
        for (var j = 0; j < messages.length; j++) {
          try {
            delete messages[j]._omDecimal;
          } catch (delErr) {
            console.warn("Bento: could not delete transient _omDecimal", delErr);
            // JSON.stringify omits undefined-valued keys, so this still keeps the
            // transient out of the shipped payload.
            messages[j]._omDecimal = undefined;
          }
        }
        sendDiag(stats);
      }

      if (!ik || !messages.length) {
        finish();
        return;
      }

      // Fetch each row's OWN message. When we have this message's own legacy id, key the om
      // permmsgid on it and fetch ONLY that -- the thread-f permmsgid and th= URLs return the
      // thread's FIRST message, which is exactly the duplicated-body bug, so we never substitute a
      // sibling's source: a miss leaves the row for the next backfill rather than storing the wrong
      // body. Only a message with no own id falls back to the thread-f permmsgid then the th= URL.
      // A message counts as fetched_ok if an attempt returns 2xx text, else fetch_failed.
      function enrichOne(msg) {
        var msgDecimal = hexToDecimal(msg.source_message_id || "");
        var threadDecimal = msg._omDecimal || "";
        var st = msg.source_thread_id || "";
        var legacyThreadHex = /^[0-9a-f]+$/i.test(st) ? st : "";
        var attempts = [];
        if (msgDecimal) {
          attempts.push(buildOmUrls(authuser, ik, msgDecimal, "").primary);
        } else {
          var threadPrimary = buildOmUrls(authuser, ik, threadDecimal, legacyThreadHex);
          if (threadPrimary.primary) attempts.push(threadPrimary.primary);
          if (threadPrimary.fallback) attempts.push(threadPrimary.fallback);
        }
        if (!attempts.length) return Promise.resolve();
        var idx = 0;
        function tryNext() {
          if (idx >= attempts.length) {
            stats.fetch_failed++;
            return Promise.resolve();
          }
          return fetchOm(attempts[idx++]).then(function (r) {
            if (r.status) stats.last_fetch_status = r.status;
            if (r.ok && r.text) {
              // The om page loaded; follow its "Download Original" link to the raw RFC 822
              // source and store THAT (not the HTML wrapper). Leave eml empty on any miss so
              // the server composes from the projected fields rather than storing HTML.
              var dl = downloadOriginalUrl(r.text);
              if (!dl) {
                if (!stats.note) stats.note = "no download-original link";
                stats.fetch_failed++;
                return;
              }
              return fetchOm(dl).then(function (raw) {
                if (raw.status) stats.last_fetch_status = raw.status;
                if (raw.ok && looksLikeRawSource(raw.text)) {
                  msg.eml = raw.text;
                  stats.fetched_ok++;
                  return;
                }
                if (!stats.note) stats.note = "raw source status " + (raw.status || 0);
                stats.fetch_failed++;
              });
            }
            if (!stats.note) stats.note = "om status " + (r.status || 0);
            return tryNext();
          });
        }
        return tryNext();
      }

      var next = 0;
      function worker() {
        if (next >= messages.length) return Promise.resolve();
        var msg = messages[next++];
        return enrichOne(msg).then(worker, worker);
      }
      var runners = [];
      var lanes = Math.min(OM_FETCH_CONCURRENCY, messages.length);
      for (var i = 0; i < lanes; i++) runners.push(worker());
      return Promise.all(runners).then(finish, finish);
    });
  }

  // One source goes to Bento whole up to BODY_MAX_BYTES (its limit is 40 MB a request), and a batch stops at
  // BODY_BATCH_MAX_BYTES, because Chrome drops a message to the worker over 64 MB. A row left out for that
  // is not a miss: it stays on the server's list for a later batch.
  var BODY_MAX_BYTES = 38 * 1024 * 1024;
  var BODY_BATCH_MAX_BYTES = 48 * 1024 * 1024;

  // Backfill real RFC 822 source for messages Bento already holds but only has a composed
  // shell for (body_text == ''). The worker hands us a small batch of {message_id, thread_hex};
  // we fetch each via the SAME om path on-open uses, keying the permmsgid on the row's OWN
  // message id first (thread-f and th= as fallbacks), and resolve [{message_id, eml}] for the
  // ones that came back as real source. A miss simply isn't included, so the server leaves that
  // row for the next pass. Never rejects.
  function backfillBodies(bodies) {
    return resolveIk().then(function (ik) {
      var out = [];
      var outBytes = 0;
      var misses = [];
      var attempted = 0;
      var rateLimited = false;
      if (!ik || !bodies || !bodies.length) {
        return { bodies: out, attempted: attempted, rateLimited: rateLimited, misses: misses };
      }
      var authuser = gmailAuthUser();

      function fetchOne(item) {
        var hex = item && item.thread_hex ? String(item.thread_hex) : "";
        var legacyThreadHex = /^[0-9a-f]+$/i.test(hex) ? hex : "";
        // Fetch each row's OWN message. The server hands us message_hex -- the BARE legacy hex of
        // this row's own message (message_id is the prefixed DB key "gmail:<hex>", which is NOT hex
        // and must never be fed to hexToDecimal: that was the bug -- it returned "", we fell back to
        // the thread id, and every row got the thread's first message). Key the permmsgid on the
        // bare id and fetch ONLY that: the thread-f decimal and th= URLs return the first message,
        // so we never substitute a sibling's source -- a miss leaves the row for the next backfill.
        // Only a row with no own id falls back to the thread-f decimal then the th= URL.
        var msgHex =
          item.message_hex ||
          (item.message_id ? String(item.message_id).split(":").pop() : "");
        var msgDecimal = hexToDecimal(msgHex);
        var threadDecimal = hexToDecimal(legacyThreadHex);
        var attempts = [];
        var sentId;
        if (msgDecimal) {
          attempts.push(buildOmUrls(authuser, ik, msgDecimal, "").primary);
          sentId = "msg-f:" + msgDecimal;
        } else {
          var threadUrls = buildOmUrls(authuser, ik, threadDecimal, legacyThreadHex);
          if (threadUrls.primary) attempts.push(threadUrls.primary);
          if (threadUrls.fallback) attempts.push(threadUrls.fallback);
          sentId = threadDecimal ? "thread msg-f:" + threadDecimal : "th:" + legacyThreadHex;
        }
        if (!attempts.length) return Promise.resolve();
        attempted++;
        var idx = 0;
        function tryNext() {
          if (idx >= attempts.length) {
            // Attempted every URL and nothing usable came back: record a miss so the server backs the
            // row off after a few tries instead of re-handing it out every cycle (the empty-body loop).
            // A rate-limited run is dropped wholesale in result(), so a 429 never counts as a miss.
            misses.push(item.message_id);
            return Promise.resolve();
          }
          return fetchOm(attempts[idx++]).then(function (r) {
            if (r.status === 429) rateLimited = true;
            if (!r.ok || !r.text) return tryNext();
            var dl = downloadOriginalUrl(r.text);
            if (!dl) return tryNext();
            return fetchOm(dl).then(function (raw) {
              if (raw.status === 429) rateLimited = true;
              if (raw.ok && looksLikeRawSource(raw.text)) {
                // Report the id we keyed the fetch on alongside the source, so the server logs it
                // next to the Message-ID it parses back -- the proof that each row fetched its own.
                var eml = bentoFitSource(raw.text, BODY_MAX_BYTES);
                if (!eml) return tryNext(); // all text and still too big: a miss
                var bytes = bentoWireBytes(eml);
                if (outBytes + bytes > BODY_BATCH_MAX_BYTES) return;
                outBytes += bytes;
                out.push({ message_id: item.message_id, sent_id: sentId, eml: eml });
                return;
              }
              return tryNext();
            });
          });
        }
        return tryNext();
      }

      var next = 0;
      function worker() {
        if (next >= bodies.length) return Promise.resolve();
        var item = bodies[next++];
        return fetchOne(item).then(worker, worker);
      }
      var runners = [];
      var lanes = Math.min(OM_FETCH_CONCURRENCY, bodies.length);
      for (var i = 0; i < lanes; i++) runners.push(worker());
      function result() {
        // A rate-limited run is Gmail pushing back, not a message that can't be read: drop the misses so
        // a 429 never burns a row's miss budget. The rows simply wait for the next, unthrottled pass.
        if (rateLimited) misses = [];
        return { bodies: out, attempted: attempted, rateLimited: rateLimited, misses: misses };
      }
      return Promise.all(runners).then(result, result);
    });
  }

  // --- Gmail labels -----------------------------------------------------------
  //
  // Two outputs, both read purely from rendered DOM (no cookies/tokens):
  //   1. A catalog of the user's labels from the left nav (name/path/colour).
  //   2. Per-row label chips resolved to their label path.
  // Gmail identifies a label by its PATH (nested with "/"), so the path is used
  // as source_label_id in both. Every helper here fails soft to an empty result
  // so a missing or restyled nav never breaks the row scrape or the om fetch.

  // Gmail's built-in labels, keyed by lowercased leaf/path, skipped so only the
  // user's own labels are mirrored. Category children live under #category/ and
  // are already excluded by the #label/ href filter, but are listed here too so
  // a row chip titled "Promotions" is skipped as well.
  var GMAIL_SYSTEM_LABELS = Object.create(null);
  (
    "inbox sent drafts draft spam trash starred important snoozed scheduled " +
    "chats outbox unread all all mail categories category social promotions " +
    "updates forums everything else"
  )
    .split(" ")
    .forEach(function (n) {
      GMAIL_SYSTEM_LABELS[n] = true;
    });
  // "all mail" / "everything else" contain spaces; add them explicitly.
  GMAIL_SYSTEM_LABELS["all mail"] = true;
  GMAIL_SYSTEM_LABELS["everything else"] = true;

  function isSystemLabelPath(path) {
    if (!path) return true;
    var leaf = path.split("/").pop();
    return (
      !!GMAIL_SYSTEM_LABELS[path.toLowerCase()] ||
      !!GMAIL_SYSTEM_LABELS[leaf.toLowerCase()]
    );
  }

  // Normalise a CSS colour (rgb()/rgba()/#rgb/#rrggbb) to "#rrggbb"; "" for
  // anything unparseable or fully transparent.
  function rgbToHex(c) {
    if (!c) return "";
    c = c.trim().toLowerCase();
    if (c === "transparent") return "";
    if (c.charAt(0) === "#") {
      if (/^#[0-9a-f]{3}$/.test(c)) {
        return "#" + c[1] + c[1] + c[2] + c[2] + c[3] + c[3];
      }
      return /^#[0-9a-f]{6}$/.test(c) ? c : "";
    }
    var m = c.match(
      /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([0-9.]+)\s*)?\)/
    );
    if (!m) return "";
    if (m[4] !== undefined && parseFloat(m[4]) === 0) return "";
    function h(n) {
      var s = (+n).toString(16);
      return s.length === 1 ? "0" + s : s;
    }
    return "#" + h(m[1]) + h(m[2]) + h(m[3]);
  }

  // First inline background-color found within `scopeEl` as a hex string. The
  // nav colour swatch carries its colour inline; the nav's own containers colour
  // via CSS classes, so an inline style is a good signal for the dot. Optional —
  // returns "" rather than guess.
  function readSwatchColor(scopeEl) {
    if (!scopeEl) return "";
    try {
      var els = scopeEl.querySelectorAll('[style*="background-color"]');
      for (var i = 0; i < els.length; i++) {
        var style = els[i].getAttribute("style") || "";
        var m = style.match(/background-color:\s*([^;]+)/i);
        if (!m) continue;
        var hex = rgbToHex(m[1]);
        if (hex) return hex;
      }
    } catch (e) {
      console.warn("Bento: swatch colour read failed", e);
      return "";
    }
    return "";
  }

  // Decode the label path out of a nav href "...#label/<encoded path>". Gmail
  // url-encodes it (%2F = "/", "+" = space), and the visible nav text may show
  // only the leaf, so the href is the source of truth for the full nested path.
  function labelPathFromHref(href) {
    // A label name may hold a literal "&" (Personal/Friends & Family), so only "?" ends the path.
    var m = (href || "").match(/#label\/([^?]+)/);
    if (!m) return "";
    var raw = m[1].replace(/\+/g, " ");
    try {
      return decodeURIComponent(raw);
    } catch (e) {
      return raw.replace(/%2F/gi, "/");
    }
  }

  // Build the user-label catalog from the left nav.
  function scrapeLabelCatalog() {
    var catalog = [];
    try {
      var anchors = document.querySelectorAll('a[href*="#label/"]');
      var seen = Object.create(null);
      for (var i = 0; i < anchors.length; i++) {
        var a = anchors[i];
        var path = labelPathFromHref(a.getAttribute("href"));
        if (!path || isSystemLabelPath(path) || seen[path]) continue;
        seen[path] = true;
        // Colour: the swatch is usually a sibling of the link, so widen the
        // search from the anchor up a couple of ancestors.
        var color = readSwatchColor(a);
        var scope = a;
        var hops = 0;
        while (!color && scope && hops < 2) {
          scope = scope.parentElement;
          color = readSwatchColor(scope);
          hops++;
        }
        // The exact "#label/..." hash Gmail uses in its own nav, so the sweep navigates
        // with Gmail's own encoding rather than re-encoding the decoded path.
        var hrefVal = a.getAttribute("href") || "";
        var hashIdx = hrefVal.indexOf("#label/");
        catalog.push({
          source_label_id: path,
          name: path.split("/").pop(),
          path: path,
          color: color || "",
          hash: hashIdx >= 0 ? hrefVal.slice(hashIdx) : "#label/" + encodeURIComponent(path)
        });
      }
    } catch (e) {
      console.warn("Bento: label catalog scrape failed", e);
      return [];
    }
    return catalog;
  }

  // Scrape the FULL user-label list from the #settings/labels table, which lists EVERY label
  // regardless of the left nav's collapse state (a nav scrape missed deeply-nested Team labels). We
  // must NOT expand the nav: Gmail persists expand/collapse per account server-side, so clicking
  // carets would permanently alter Scott's real Gmail. Each row's name cell (div.alC) is the clean
  // LEAF only (count is a separate span.rb) and carries no path; nesting is encoded purely as
  // div.Zsjd8d's margin-left indent (0, 12, 24, ... one step per level), children following their
  // parent in document order. We rebuild the full path with an indent stack: pop entries at >= this
  // row's margin, join the rest plus this leaf. (System-label rows use div.al6, so they're skipped.)

  // Read a row's visible label chips and return their label paths (ids). Gmail
  // stores the full nested path in each chip's title attribute, which matches the
  // catalog's source_label_id. Empty array when a row carries no user labels.
  function readRowLabels(row) {
    var out = [];
    try {
      var chips = row.querySelectorAll("div.ar div.at[title]");
      if (!chips.length) chips = row.querySelectorAll("div.at[title]");
      var seen = Object.create(null);
      for (var i = 0; i < chips.length; i++) {
        var title = (chips[i].getAttribute("title") || "").trim();
        if (!title || isSystemLabelPath(title) || seen[title]) continue;
        // Skip Gmail's label-overflow affordance ("+2", "2 more") so it never becomes a bogus label.
        // Scott's mail carries at most 2 labels per message, so Gmail never actually truncates here;
        // this is a guard for the day a message gains enough labels to overflow. True recovery of the
        // hidden labels (a per-label search for just those rows) is deferred until that case exists.
        if (/^\+\d+$/.test(title) || /^\d+\s+more$/i.test(title)) continue;
        seen[title] = true;
        out.push(title);
      }
    } catch (e) {
      console.warn("Bento: row label read failed", e);
      return [];
    }
    return out;
  }

  // When the scrape is of a label view (#label/<path>), every row in it belongs to that
  // label whether or not Gmail draws the chip (it hides the chip for the label you are
  // viewing). So resolve the current view's label path and fold it into each row's labels.
  function currentViewLabelPath() {
    // The hash can carry a page suffix on a swept label ("#label/Events/p2"); strip it before
    // decoding so the label path is "Events", not "Events/p2".
    var m = (location.hash || "").match(/#label\/([^?]+)/); // a label name may hold a literal "&"
    if (!m) return "";
    var seg = m[1].replace(/\/p\d+$/, "").replace(/\+/g, " ");
    var path;
    try {
      path = decodeURIComponent(seg);
    } catch (e) {
      path = seg.replace(/%2F/gi, "/");
    }
    return path && !isSystemLabelPath(path) ? path : "";
  }

  // Gmail's system-folder views mapped to the reserved Bento label the server backs each folder
  // with. When the sweep scrapes #starred/#sent/#drafts/#spam/#trash, every row belongs to that
  // folder, so the reserved label is folded into each row (the server stores it in_inbox=0 for
  // a non-inbox view). "" for any other view (including #inbox and #label/...).
  var SYSTEM_FOLDER_LABELS = {
    "#starred": "Starred",
    "#sent": "Sent",
    "#drafts": "Drafts",
    "#spam": "Spam",
    "#trash": "Trash"
  };

  function currentSystemFolderLabel() {
    var h = (location.hash || "").replace(/\/p\d+$/, "");
    return SYSTEM_FOLDER_LABELS[h] || "";
  }

  // Gmail's inbox categories, keyed by the #category/<token> hash. These are inbox mail (tabs),
  // not separate folders; the server stores a category-view row in_inbox=1 and surfaces the
  // category as a tab. Folded into each row like a system folder's label.
  var CATEGORY_LABELS = {
    primary: "Category/Primary",
    social: "Category/Social",
    promotions: "Category/Promotions",
    updates: "Category/Updates",
    forums: "Category/Forums"
  };

  function currentCategoryLabel() {
    var h = (location.hash || "").replace(/\/p\d+$/, "");
    var m = h.match(/^#category\/([a-z]+)/i);
    return m ? CATEGORY_LABELS[m[1].toLowerCase()] || "" : "";
  }

  // The address this signed-in Gmail tab is logged in as (the first address in the account
  // switcher's label), or "" when it can't be read. Used by the scrape and by WHOAMI so the
  // worker can match an account's queued actions to the right background tab.
  function currentAccountAddress() {
    var acctEl =
      q(document, 'a[aria-label*="Google Account"]') ||
      q(document, '[aria-label*="Google Account"]') ||
      q(document, 'a[href*="SignOutOptions"]');
    if (!acctEl) return "";
    var hay =
      attr(acctEl, "aria-label") + " " + text(acctEl) + " " + attr(acctEl, "title");
    // Match the address body only, so wrapping punctuation like the "(" in
    // "Scott (someone@example.com)" never leaks into the stored account.
    var addr = hay.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    return addr ? addr[0] : "";
  }

  function scrapeGmail() {
    // The label to fold into every row: a user label's path when viewing one, else the reserved
    // label of a system folder (#starred/#sent/...) when sweeping one. "" for the inbox.
    var viewLabelPath =
      currentViewLabelPath() || currentSystemFolderLabel() || currentCategoryLabel();
    // Account: the first address in the account switcher's label.
    var account = currentAccountAddress();

    var rows = document.querySelectorAll("tr.zA");
    var messages = [];
    var hadThreadId = 0;
    var hadLegacyThread = 0;
    var hadLegacyMsg = 0;
    // Seen/parsed/skipped tally, incremented in place per row so the scrape keeps no array.
    var counts = bentoGmailScrapeCounts();
    for (var i = 0; i < rows.length && messages.length < Bento.MAX_ROWS; i++) {
      var row = rows[i];
      try {
        var subject = text(q(row, ".y6 span.bog")) || text(q(row, ".y6"));
        var nameSpan = q(row, ".yW span[name]");
        var fromName =
          attr(nameSpan, "name") ||
          text(nameSpan) ||
          text(q(row, ".yW span[email]")) ||
          text(q(row, ".zF"));
        var fromAddress = attr(
          q(row, ".yW span[email]") || q(row, "span[email]"),
          "email"
        );
        // Only skip a row that has neither a sender nor a subject.
        if (!subject && !fromName && !fromAddress) {
          bentoGmailCountOutcome(counts, "no_subject_or_sender");
          continue;
        }
        // Ids FIRST, straight off the row (no computed/hash fallback). Emitting
        // the real legacy message id as source_message_id is what stops the
        // derived-id fallback and fixes de-dup, even if the om fetch later fails.
        var ids = readGmailIds(row);
        // An unsent draft is the row's latest message, and its time and words are what the row shows: that is
        // not mail. The conversation's real messages come from Gmail's own lists.
        if (ids.isDraft) {
          bentoGmailCountOutcome(counts, "draft");
          continue;
        }
        if (ids.hasThreadId) hadThreadId++;
        if (ids.hasLegacyThread) hadLegacyThread++;
        if (ids.hasLegacyMsg) hadLegacyMsg++;
        var dateEl = q(row, ".xW span[title]") || q(row, ".xW span");
        messages.push({
          // ONLY the label chips Gmail actually drew on this row. We no longer fold the current
          // view's label in: the URL hash moves before the list re-renders, so a stale render would
          // stamp the view's label onto rows that aren't in it. Label membership is rebuilt from the
          // confirmed #search/label:X path instead. readRowLabels fails soft to [].
          source_labels: readRowLabels(row),
          source: "gmail",
          // Per-MESSAGE id (stable across scrapes), so the server de-dups one
          // email to one row; the thread id stays separate for grouping.
          source_message_id: ids.legacyMsgHex,
          // Prefer the legacy hex thread id; keep today's raw data-thread-id
          // fallback so a row missing the legacy attr still groups.
          source_thread_id: ids.legacyThreadHex || ids.threadIdRaw,
          from_name: fromName,
          from_address: fromAddress,
          subject: subject,
          // Unread drives the bold list treatment. Gmail marks UNREAD rows with the "zE" class
          // (bold) and READ rows with "yO"; a row is unread exactly when it carries zE. A render
          // with neither class falls through to read, which is the safe default (never flag read
          // mail as unread). The server refreshes this on every in:inbox sweep, both directions.
          unread: row.classList.contains("zE"),
          date: attr(dateEl, "title") || text(dateEl),
          snippet: text(q(row, ".y2")).replace(/^\s*-\s*/, ""),
          body_text: "",
          body_html: "",
          // Full RFC 822 source, filled by enrichGmail after de-dup; "" when the
          // om fetch is unavailable and the server uses the projected fields.
          eml: "",
          // Transient: the thread-f decimal for the om permmsgid. enrichGmail
          // reads and then deletes it, so it never ships to the server.
          _omDecimal: ids.threadFDecimal
        });
        bentoGmailCountOutcome(counts, "parsed");
      } catch (rowErr) {
        // Skip this single malformed row and keep scraping the rest. This is a
        // per-row guard, not a catch-all that would flatten the whole scrape
        // into an empty result.
        bentoGmailCountOutcome(counts, "malformed_row");
        continue;
      }
    }
    // Record this scrape's id-recovery stats for the diagnostic sent at send time.
    lastScrape = {
      account_n: gmailAuthUser(),
      rows: messages.length,
      had_thread_id: hadThreadId,
      had_legacy_thread: hadLegacyThread,
      had_legacy_msg: hadLegacyMsg,
      // Counts-only seen/parsed/skipped tally (see bentoGmailScrapeCounts), so a
      // selector change that silently drops rows shows up in the gmail diag.
      counts: counts
    };
    // Label catalog rides alongside the rows as a top-level batch field.
    return {
      account: account,
      // The account URL this tab synced from, so the server can learn it onto the account (§3.5).
      account_url: bentoGmailUrlKey(location.href),
      messages: currentRows(messages),
      labels: scrapeLabelCatalog(),
      // The view this scrape came from (e.g. "#inbox", "#label/Events"), read from the page's
      // OWN hash at the moment of scraping -- never from what a sweep intended. A bare or empty
      // hash means Gmail hasn't routed the view yet (the sweep tab loads before the SPA settles):
      // report it as unknown ("") so the server leaves existing rows alone and defaults new ones
      // OUT of the inbox, instead of lumping an unresolved All-Mail render into the inbox.
      view: /^#\w/.test(location.hash || "") ? location.hash : ""
    };
  }

  // --- Gmail through its own sync service ---------------------------------------------------
  //
  // Bento changes and reads Gmail with the requests Gmail's web client sends, from THIS tab, through
  // gmail-sync.js in the page (MAIN) world, which holds the session. Nothing opens a tab, loads a page
  // or clicks a control: hidden sweep and drain tabs got the account locked for unusual activity.

  var GM_TIMEOUT_MS = 30000;
  // WHOAMI must answer well inside the worker's WHOAMI_TIMEOUT_MS, even from a tab whose page script
  // never loaded.
  var SESSION_PROBE_MS = 1500;
  // One list request covers the inbox window; a result this full may have more, so it is incomplete.
  var INBOX_LIST_MAX = 249; // the most gmail-sync.js can read and still know whether there is more
  var GMAIL_SEARCH_MAX = 50; // a platform search caps its read well below a full inbox so a common phrase
  // can't trigger an excessive Gmail read (S19, gatehouse #142); the server dedups the hits anyway
  // A search Gmail didn't answer is asked again, this many times in all, as one missed answer is no reason to tell
  // Scott it couldn't be searched (a2986). None starts later than this, so the last is over within the worker's
  // SEARCH_TIMEOUT_MS: a try takes GM_TIMEOUT_MS at most.
  var SEARCH_TRIES = 3;
  var SEARCH_RETRY_WAIT_MS = 1500;
  var SEARCH_LAST_START_MS = 25000;
  var gmSeq = 0;

  // Ask gmail-sync.js for one thing; resolves its reply, or {status: 0, error} on timeout.
  function gm(kind, extra, timeoutMs) {
    return new Promise(function (resolve) {
      gmSeq += 1;
      var id = "bento-" + Date.now() + "-" + gmSeq;
      var timer = setTimeout(function () {
        window.removeEventListener("message", onReply);
        resolve({ status: 0, error: kind + " timed out" });
      }, timeoutMs || GM_TIMEOUT_MS);
      function onReply(event) {
        var answer = event.data;
        if (event.source !== window || !answer || answer.bento !== "gm-resp" || answer.id !== id) return;
        clearTimeout(timer);
        window.removeEventListener("message", onReply);
        resolve(answer);
      }
      window.addEventListener("message", onReply);
      window.postMessage(Object.assign({ bento: "gm-req", id: id, kind: kind }, extra || {}), location.origin);
    });
  }

  // Gmail's page was just told of new inbox mail: have the worker read the inbox, drawn here or not (a2938).
  window.addEventListener("message", function onGmailNewMailRelay(event) {
    var news = event.data;
    if (event.source !== window || !news || news.bento !== "gm-mail" || !Array.isArray(news.ids)) return;
    try {
      chrome.runtime.sendMessage({ type: "BENTO_NEW_MAIL", ids: news.ids.map(decimalToHex).filter(Boolean) },
        function () { void chrome.runtime.lastError; });
    } catch (err) {
      console.warn("Bento: couldn't pass on new mail", err); // an old script after an update
    }
  });

  // The messages drawn when Bento changed mail from this tab, by id. The page never redraws such a change, so
  // until it reloads (a hidden tab, not before Scott looks at it) those rows are what Gmail had before.
  var drawnBeforeChange = null;

  // Bento changed mail: have the page reload when it can, and stop reading what is drawn as Gmail's word.
  function refreshGmail() {
    drawnBeforeChange = drawnBeforeChange || Object.create(null);
    document.querySelectorAll("tr.zA").forEach(function (row) {
      drawnBeforeChange[readGmailIds(row).legacyMsgHex] = true;
    });
    return gm("refresh");
  }

  // The scraped rows that still say something true. A message that came since is new, but its
  // conversation's labels may be the old ones, so it goes without them; Bento's own reads bring them.
  function currentRows(messages) {
    if (!drawnBeforeChange) return messages;
    return messages.filter(function (m) { return !drawnBeforeChange[m.source_message_id]; }).map(function (m) {
      delete m.source_labels;
      return m;
    });
  }

  function decimalToHex(dec) {
    if (!/^[0-9]+$/.test(dec || "")) return "";
    return BigInt(dec).toString(16);
  }

  // One diag line per mirrored action step (counts/flags only, never content), so a stalled or
  // failing Gmail mirror can be read from the server log.
  function actionDiag(fields) {
    try {
      fields.type = "gmail-action";
      chrome.runtime.sendMessage({ type: "BENTO_DIAG", diag: fields }, function () { void chrome.runtime.lastError; });
    } catch (e) { console.warn("Bento: action diag failed", e); }
  }

  // Poll until test() is truthy or the timeout elapses; resolve the matched node or null. The worker times the
  // steps, because Chrome can slow a long-hidden tab's own timers to one a minute (see bgTick in common.js).
  function waitFor(test, timeoutMs) {
    return new Promise(function (resolve) {
      var deadline = Date.now() + (timeoutMs || 6000);
      (function tick() {
        var hit = null;
        try { hit = test(); } catch (e) { console.warn("Bento: waitFor predicate threw", e); hit = null; }
        if (hit) { resolve(hit); return; }
        if (Date.now() > deadline) { resolve(null); return; }
        Bento.bgTick(200).then(tick);
      })();
    });
  }

  // Each Bento action as the Gmail labels it adds and removes on every message of the thread.
  // One source of truth for the per-action Gmail label edits (see BENTO_ACTION_LABELS), shared with tests.
  var ACTION_LABELS = BENTO_ACTION_LABELS;

  // The label ids Gmail's own list gives, over the ones already ``known``: {ids, whole, stats}. When one
  // of ``paths`` is still missing, the page script asks Gmail for the whole list (once per page load).
  // The list is Gmail's own, so it wins over an id learned earlier by search. ``whole`` means Gmail has
  // no label by a name that is not in it, so searching for one is a waste.
  function gmailLabelIds(paths, known) {
    function merged(seen) {
      return { ids: Object.assign({}, known, (seen && seen.pairs) || {}), whole: !!(seen && seen.whole),
        stats: (seen && seen.stats) || null };
    }
    return gm("labels").then(function (seen) {
      var have = merged(seen);
      if (have.whole || paths.every(function (p) { return have.ids[p]; })) return have;
      return gm("labels", { ask: true }).then(function (asked) { return asked.pairs ? merged(asked) : have; });
    });
  }

  // Gmail's internal id ('^x_N') for each of ``paths``, starting from ``known`` (the ids the server
  // already holds for this account). An unknown path is found by searching for it (one request each,
  // one at a time) and taking the user label every returned thread carries; if more than one does,
  // the ids already known for other paths are set aside. Shared by relabel and the label learning on
  // a full inbox read. Resolves {ids, error, silent}: error names the first path left unresolved, and silent
  // says Gmail didn't answer one of the searches.
  function resolveLabelIds(paths, known) {
    var ids = Object.assign({}, known || {});
    var silent = false;
    var chain = Promise.resolve("");
    paths.forEach(function (path) {
      chain = chain.then(function (error) {
        if (ids[path]) return error;
        var query = 'label:"' + String(path).replace(/"/g, "") + '"';
        return gm("list", { query: query, count: 10 }).then(function (resp) {
          if (!resp.status) silent = true;
          if (resp.status !== 200 || !Array.isArray(resp.threads) || !resp.threads.length) {
            return error || "Gmail label id unknown for " + path;
          }
          // A thread matches when any of its messages carries the label, so intersect per thread.
          var common = null;
          resp.threads.forEach(function (t) {
            var carried = {};
            (t.messages || []).forEach(function (m) {
              (m.labels || []).forEach(function (l) { if (/^\^x_/.test(l)) carried[l] = true; });
            });
            common = common === null ? Object.keys(carried)
              : common.filter(function (l) { return carried[l]; });
          });
          var taken = Object.keys(ids).filter(function (p) { return p !== path; }).map(function (p) { return ids[p]; });
          if (common.length !== 1) common = common.filter(function (l) { return taken.indexOf(l) < 0; });
          if (common.length !== 1) return error || "Gmail label id unknown for " + path;
          ids[path] = common[0];
          return error;
        });
      });
    });
    return chain.then(function (error) { return { ids: ids, error: error, silent: silent }; });
  }

  // The label change ONE action asks for, before id resolution: its system-label add/remove
  // (ACTION_LABELS), the label PATHS it adds ('relabel') or removes (relabel, and the @-labels a
  // delabel or archive strips once the mirror is live), and the @-labels a dry run only REPORTS
  // (dry_run_labels). ``base`` is null for an unsupported verb. ``labelOnly`` marks relabel/delabel,
  // which fail if a label can't be named (an archive still goes ahead without an @-label it couldn't
  // resolve). Pure given the action.
  function actionSpec(a) {
    var labelOnly = a.action === "relabel" || a.action === "delabel";
    var base = ACTION_LABELS[a.action] || (labelOnly ? { add: [], remove: [] } : null);
    if (a.untrash) base = { add: base.add, remove: base.remove.concat("^k") }; // Move to Inbox, from Trash
    var removeLabels = Array.isArray(a.remove_labels) ? a.remove_labels : [];
    var live = a.remove_labels_dry_run === false;
    return {
      action: a,
      labelOnly: labelOnly,
      base: base,
      addPaths: a.action === "relabel" && Array.isArray(a.add_labels) ? a.add_labels : [],
      removePaths: live ? removeLabels : [],
      dryRunLabels: !live && removeLabels.length ? removeLabels : null
    };
  }

  // Apply a group of actions that all target the SAME single Gmail thread as ONE atomic label mutate,
  // and resolve one {id, ok, error} per action. A group of one behaves exactly as a single action
  // did. The group's add/remove label paths are resolved once and folded, with every action's
  // system-label add/remove, into a single change; the one mutate's outcome is confirmed against
  // Gmail's echoed labels and shared by every action in the group (the whole point of merging:
  // label + archive land together or not at all). A label-only action still fails on its own
  // unresolved label; a non-label action (archive/trash) goes ahead without an @-label it couldn't
  // resolve, exactly as before. A snooze is never grouped (its own path).
  function applyGroup(actions) {
    if (actions.length === 1 && actions[0].action === "snooze") return snoozeThread(actions[0]).then(wrap);
    var specs = actions.map(actionSpec);
    var unsupported = specs.filter(function (s) { return !s.base; });
    if (unsupported.length) {
      // A merge never mixes verbs across threads, so an unsupported verb is its own group of one.
      return Promise.resolve(actions.map(function (a) {
        return { id: a.id, ok: false, error: "unsupported action: " + a.action };
      }));
    }
    var addPaths = [];
    var removePaths = [];
    var known = {};
    specs.forEach(function (s) {
      addPaths = addPaths.concat(s.addPaths);
      removePaths = removePaths.concat(s.removePaths);
      Object.assign(known, s.action.label_ids || {});
    });
    var paths = addPaths.concat(removePaths);
    var listed = paths.length ? gmailLabelIds(paths, known) : Promise.resolve({ ids: known });
    return listed.then(function (list) { return resolveLabelIds(paths, list.ids); }).then(function (resolved) {
      function idsOf(paths) {
        return paths.map(function (p) { return resolved.ids[p]; }).filter(Boolean);
      }
      function idsByPath(paths) {
        var out = {};
        paths.forEach(function (p) { if (resolved.ids[p]) out[p] = resolved.ids[p]; });
        return out;
      }
      function resolvedAll(s) {
        return s.addPaths.concat(s.removePaths).every(function (p) { return resolved.ids[p]; });
      }
      var change = {
        add: dedupe(flat(specs.map(function (s) { return s.base.add; })).concat(idsOf(addPaths))),
        remove: dedupe(flat(specs.map(function (s) { return s.base.remove; })).concat(idsOf(removePaths)))
      };
      // Opposing actions on one thread (queued read + unread both touch ^u; star + unstar touch ^t;
      // archive + unsnooze touch ^i) would put one label in BOTH add and remove -- an undefined,
      // unconfirmable mutate that would fail both. Only ordered, one-at-a-time application has a
      // defined result, so fall back to applying this group's actions in queued order, as before
      // merging. A single action can never self-conflict this way, so this only ever unwinds a merge.
      var addSet = {};
      change.add.forEach(function (l) { addSet[l] = true; });
      if (actions.length > 1 && change.remove.some(function (l) { return addSet[l]; })) {
        return applyInOrder(actions);
      }
      // Per-action result. A label-only action whose label did not resolve fails on its own (and
      // carries the ids learned so far). An action that puts NO live change on Gmail (a dry-run or
      // mirror-off delabel) reports ok:true without riding the shared mutate -- so it is never failed
      // just because the archive it was grouped with was not confirmed. Everything that contributed to
      // the mutate shares its ok. Each action reports its own dry_run_labels and (relabel) label_ids,
      // matching the per-action reporting before merging.
      function results(mutate) {
        return specs.map(function (s) {
          var livePaths = s.addPaths.length || s.removePaths.length;
          var contributes = s.base.add.length || s.base.remove.length || livePaths;
          var r;
          if (s.labelOnly && !resolvedAll(s)) {
            r = { id: s.action.id, ok: false, error: resolved.error || "Gmail label id unknown" };
            if (resolved.silent) r.retry = true;
          } else if (!contributes) {
            r = { id: s.action.id, ok: true, error: "" };
          } else {
            r = { id: s.action.id, ok: mutate.ok, error: mutate.ok ? "" : mutate.error };
            // A read failure while targeting/confirming the whole thread (a2821) holds the action
            // (retry) rather than burning an attempt toward a rollback of a change that may be correct.
            if (!mutate.ok && mutate.retry) r.retry = true;
            // Every action that rode the shared mutate carries the same before/after Gmail labels; one
            // that put nothing on Gmail (the branch above) carries none.
            if (mutate.gmail_labels) r.gmail_labels = mutate.gmail_labels;
          }
          if (s.action.action === "relabel") r.label_ids = idsByPath(s.addPaths.concat(s.removePaths));
          if (!livePaths && s.dryRunLabels) r.dry_run_labels = s.dryRunLabels;
          return r;
        });
      }
      if (!change.add.length && !change.remove.length) {
        // Nothing for Gmail: a dry-run (or mirror-off) delabel, or a relabel whose only label didn't
        // resolve, reports without a mutate -- ok:true for a genuine no-op, ok:false for the latter.
        return results({ ok: true, error: "" });
      }
      return mutateThreads(actions[0], change).then(results);
    });
  }

  // node has no Array.prototype.flat on every supported runtime path; keep a tiny local flatten.
  function flat(arrays) {
    return arrays.reduce(function (acc, a) { return acc.concat(a); }, []);
  }
  function dedupe(items) {
    var seen = {};
    return items.filter(function (x) { return seen[x] ? false : (seen[x] = true); });
  }
  // Wrap snoozeThread's single {id, ok, error} as the one-element group result applyGroup returns.
  function wrap(r) { return [r]; }
  // Apply each action as its own single-action mutate, in order, concatenating the results. The unwind
  // path when a merge would produce a self-conflicting change (opposing actions on one thread).
  function applyInOrder(actions) {
    var out = [];
    var chain = Promise.resolve();
    actions.forEach(function (a) {
      chain = chain.then(function () { return applyGroup([a]); }).then(function (rs) { out = out.concat(rs); });
    });
    return chain.then(function () { return out; });
  }

  // Snooze the action's Gmail thread until a.wake_ms (Gmail wakes it itself then). Gmail's snooze
  // names the thread's latest message as well as all of them.
  function snoozeThread(a) {
    var hex = (Array.isArray(a.gmail_thread_ids) ? a.gmail_thread_ids : [])[0];
    if (!hexToDecimal(hex) || !a.wake_ms) {
      return Promise.resolve({ id: a.id, ok: false, error: "no Gmail thread or wake time to snooze" });
    }
    return changeThread(a, hex, { add: ["^t_z"], remove: ["^i"] }, function (messages) {
      var mail = messages.filter(function (m) { return !bentoIsReminder(m.labels); });
      var latest = (mail.length ? mail : messages).reduce(function (x, m) { return m.ts > x.ts ? m : x; });
      return sendToGmail(a, "snooze", { thread: hexToDecimal(hex), wakeMs: a.wake_ms,
        messages: messages.map(function (m) { return hexToDecimal(m.hex); }), latest: hexToDecimal(latest.hex) }, 1);
    }).then(function (r) {
      return Object.assign({ id: a.id, ok: r.ok, error: r.error },
        r.retry ? { retry: true } : {}, r.gmail_labels ? { gmail_labels: r.gmail_labels } : {});
    });
  }

  // Send one gmail-sync.js request for action ``a`` over ``threads`` threads and turn Gmail's answer
  // into a bare {ok, error} outcome (the caller stamps the id). When ``confirmSpec`` is given, a 200
  // is believed only if Gmail's echoed labels confirm the change (bentoConfirmChange): a 200 that
  // changed nothing -- a re-keyed or stale thread, or a mutate that lost the revision race -- reports
  // ok:false, so the server retries it and finally rolls Bento back to match Gmail rather than leaving
  // mail marked filed that is still in the inbox. No answer at all is not a refusal, and Gmail may have made the
  // change: the action is held (retry), and the next try finds out. ``status`` is carried on the outcome for
  // changeThread (it reads once more for the after-labels on a non-429 failure); the caller never reports it.
  function sendToGmail(a, kind, request, threads, confirmSpec) {
    return gm(kind, request).then(function (resp) {
      actionDiag({ step: kind, action: a.action, threads: threads, status: resp.status });
      if (!resp.status) return { ok: false, retry: true, error: "waiting: Gmail hasn't answered yet" };
      if (resp.status !== 200) {
        return { ok: false, status: resp.status,
          error: "Gmail answered " + resp.status + (resp.error ? ": " + resp.error : "") };
      }
      if (confirmSpec) {
        var verdict = bentoConfirmChange(confirmSpec, resp.confirm);
        actionDiag({ step: kind + "-confirm", action: a.action, confirmed: verdict.ok, evidence: !!resp.confirm });
        if (!verdict.ok) return { ok: false, status: resp.status, error: verdict.error };
      }
      return { ok: true, status: resp.status, error: "" };
    });
  }

  // Every message Gmail holds for one thread, wherever the thread is: {ok, error, messages}. Looks in
  // the minute the thread began, then the minutes of its oldest and newest stored messages (a thread's
  // first message can be gone), then the inbox. ``messages`` is empty when Gmail shows it nowhere.
  function readThread(hex, stored) {
    var ids = dedupe([hex].concat(stored.slice(0, 1), stored.slice(-1)));
    var queries = ids.map(bentoGmailWindowQuery).filter(Boolean).concat("in:inbox");
    return queries.reduce(function (chain, query) {
      return chain.then(function (found) {
        if (!found.ok || found.messages.length) return found;
        return readGmailList(query, 0).then(function (read) {
          return { ok: read.ok, error: read.error,
            messages: (read.messages || []).filter(function (m) { return m.thread === hex; }) };
        });
      });
    }, Promise.resolve({ ok: true, error: "", messages: [] }));
  }

  // Change one WHOLE Gmail conversation, then prove it (a2821). Gmail applies a change to the message
  // ids NAMED and ignores the rest, and answers 200 either way, while Bento stores only some of a
  // thread's messages. So: read the thread fresh, let ``send(messages)`` change every message it has,
  // read it again and confirm. A read failure holds the action (retry) rather than risk a partial; a
  // confirm miss fails it, so the server never reports done on a change Gmail didn't make.
  function changeThread(a, hex, change, send) {
    var stored = ((a.gmail_messages || {})[hex] || []).filter(hexToDecimal);
    return readThread(hex, stored).then(function (before) {
      if (!before.ok) {
        // The before-read failed, so there is nothing trustworthy to report: no gmail_labels at all.
        return { ok: false, retry: true, error: "couldn't read the thread to change it: " + before.error };
      }
      if (!before.messages.length) return { ok: false, error: "Gmail doesn't show this thread" };
      // The labels each message carried BEFORE the change, for the server to keep (ids only). ``after``
      // is folded in below from the read that follows -- the confirm read on success, or one extra read
      // on a non-429 failure -- and left out when that read fails or shows the thread nowhere.
      var labels = { before: bentoLabelIds(before.messages) };
      return send(before.messages).then(function (sent) {
        if (!sent.ok) {
          // A failed send still reports ``before``, and reads once more for ``after`` so the server sees
          // where the thread ended up -- EXCEPT on a 429, where another request only deepens Gmail's
          // throttling, so just ``before`` goes. The outcome's ok/error/retry is unchanged by this read.
          var fail = { ok: false, error: sent.error, gmail_labels: labels };
          if (sent.retry) fail.retry = true;
          if (sent.status === 429) return fail;
          return readThread(hex, stored).then(function (after) {
            if (after.ok && after.messages.length) labels.after = bentoLabelIds(after.messages);
            return fail;
          }, function (e) {
            console.warn("Bento: couldn't read the labels after a refused change", e);
            return fail;
          });
        }
        return readThread(hex, stored).then(function (after) {
          if (!after.ok) {
            // The confirm read failed: keep ``before`` (we have it), leave ``after`` out.
            return { ok: false, retry: true, error: "couldn't re-read to confirm the change: " + after.error,
              gmail_labels: labels };
          }
          if (after.messages.length) labels.after = bentoLabelIds(after.messages);
          var named = before.messages.map(function (m) { return m.hex; });
          var verdict = bentoConfirmMutate(named, change, after.messages);
          actionDiag({ step: "confirm", action: a.action, named: named.length, found: after.messages.length,
            confirmed: verdict.ok });
          verdict.gmail_labels = labels;
          return verdict;
        });
      });
    });
  }

  // Fold one thread's {before, after} label maps into the running ``merged`` for a multi-thread action.
  function bentoMergeLabels(merged, add) {
    if (!add) return merged;
    ["before", "after"].forEach(function (side) {
      var src = add[side];
      if (!src) return;
      Object.keys(src).forEach(function (hex) { merged[side][hex] = src[hex]; });
    });
    return merged;
  }
  // The gmail_labels value from a running ``merged``, each side a fresh snapshot: an empty side is dropped
  // (so ``after`` is absent when no read produced one) and the whole field is null when neither side holds any.
  function bentoLabelsField(merged) {
    var out = {};
    if (merged.before && Object.keys(merged.before).length) out.before = Object.assign({}, merged.before);
    if (merged.after && Object.keys(merged.after).length) out.after = Object.assign({}, merged.after);
    return out.before || out.after ? out : null;
  }

  // Apply a label change to each Gmail thread the action covers, stopping at the first that fails.
  function mutateThreads(a, change) {
    var hexes = (Array.isArray(a.gmail_thread_ids) ? a.gmail_thread_ids : []).filter(hexToDecimal);
    if (!hexes.length) return Promise.resolve({ ok: false, error: "no Gmail thread to change" });
    // Merge every thread's before/after label maps, so an action over several threads reports them all --
    // including when it stops at the first thread that fails (its own map is merged in before we stop).
    var merged = { before: {}, after: {} };
    return hexes.reduce(function (chain, hex) {
      return chain.then(function (done) {
        if (!done.ok) return done;
        return changeThread(a, hex, change, function (messages) {
          return sendToGmail(a, "mutate", { changes: [{ thread: hexToDecimal(hex),
            messages: messages.map(function (m) { return hexToDecimal(m.hex); }),
            add: change.add, remove: change.remove }] }, 1);
        }).then(function (outcome) {
          bentoMergeLabels(merged, outcome.gmail_labels);
          var field = bentoLabelsField(merged);
          if (field) outcome.gmail_labels = field; else delete outcome.gmail_labels;
          return outcome;
        });
      });
    }, Promise.resolve({ ok: true, error: "" }));
  }

  // One /api/ingest row from a parsed sync message, shared by the inbox/sent read and the drafts read
  // (which differ only in subject source, thread fallback and unread), so the row shape lives in one
  // place. Body fields are empty here; they are backfilled later.
  function gmailRow(subject, hex, threadHex, m, unread) {
    return {
      source: "gmail",
      source_message_id: hex,
      source_thread_id: threadHex,
      from_name: m.name,
      from_address: m.email,
      subject: subject,
      unread: unread,
      // Gmail's user labels on this message, by internal id; Bento maps the ids it knows.
      gmail_user_label_ids: m.labels.filter(function (l) { return /^\^x_/.test(l); }),
      ts: m.ts ? m.ts / 1000 : null,
      snippet: m.snippet,
      body_text: "",
      body_html: "",
      eml: ""
    };
  }

  // One Gmail search (in:inbox, in:sent) since cutoffMs, in one list request: every message of every
  // matching thread. Returns {ok, error, rows, ids, categories, categoryShapes, complete}: rows for
  // /api/ingest, ids (legacy hex) for the inbox truth, categories ({token: [hex...]}) for the
  // per-category truth, categoryShapes a content-free tally of category-looking label ids seen.
  // Turn a parsed thread list (gm "list"/"inboxFolder" shape) into the read result the worker posts:
  // rows for /api/ingest, ids (legacy hex) for the inbox/category truth, messages/folders for the
  // folder reconcile, reminders, and the per-category sets. Shared by the in:inbox SEARCH read and the
  // Inbox-folder (fd) read, so both produce exactly the same shape; ``whole`` sets ``complete``.
  function bentoGmailListResult(threads, whole) {
    var rows = [];
    var ids = [];
    // Each message as {hex, labels} for the per-category truth and the category-shapes diag, both
    // derived once by bentoInboxCategories.
    var cells = [];
    // Each message with its thread and raw labels, so an action can mutate the WHOLE conversation
    // and confirm the change against every message Gmail currently has (a2821).
    var messages = [];
    var reminders = []; // Gmail's snooze reminders: never stored, and taken out if they once were
    (Array.isArray(threads) ? threads : []).forEach(function (t) {
      var threadHex = decimalToHex(t.thread);
      t.messages.forEach(function (m) {
        var hex = decimalToHex(m.id);
        if (!hex || !threadHex) return;
        ids.push(hex);
        cells.push({ hex: hex, labels: m.labels });
        messages.push({ thread: threadHex, hex: hex, ts: m.ts, labels: Array.isArray(m.labels) ? m.labels : [] });
        if (bentoIsReminder(m.labels)) reminders.push(hex);
        else rows.push(gmailRow(t.subject, hex, threadHex, m, m.labels.indexOf("^u") >= 0));
      });
    });
    var cats = bentoInboxCategories(cells);
    return { ok: true, error: "", rows: rows, ids: ids, messages: messages, folders: bentoGmailFolders(messages),
      reminders: reminders, categories: cats.categories,
      categoryShapes: cats.categoryShapes, complete: whole === true };
  }

  function readGmailList(folderQuery, cutoffMs, count) {
    var afterSec = cutoffMs ? Math.floor(cutoffMs / 1000) : 0;
    var query = folderQuery + (afterSec ? " after:" + afterSec : "");
    // observed_at: this read's start, taken before the request to Gmail whose result the worker posts (a2985).
    // A read folded into a walk (findGone, readGmailMessages) is re-stamped by the walk with the walk's start.
    var observedAt = Bento.observedAt(Date.now());
    return gm("list", { query: query, count: count || INBOX_LIST_MAX }).then(function (resp) {
      if (resp.status !== 200 || !Array.isArray(resp.threads)) {
        return { ok: false, error: resp.error || "Gmail answered " + resp.status, status: resp.status, unsent: !!resp.unsent };
      }
      return Object.assign(bentoGmailListResult(resp.threads, resp.whole), { observed_at: observedAt });
    });
  }


  // Read this account's Gmail drafts (in:draft) since cutoffMs in one list request, parsed by the
  // draft-tolerant path (msg-a: ids, thread-less compose drafts), to mirror into Bento's read-only
  // Drafts folder. Rows match readGmailList's shape but every draft is unread:false, and a thread-less
  // compose draft falls its thread back to its own message hex so it is its own single-message thread
  // (never dropped for lack of a thread). Returns {ok, error, rows, ids, complete, shapes}: ids (legacy
  // hex) for the drafts truth, shapes the parser's content-free id-shape tally passed straight through.
  function readGmailDrafts(cutoffMs) {
    var afterSec = cutoffMs ? Math.floor(cutoffMs / 1000) : 0;
    var query = "in:draft" + (afterSec ? " after:" + afterSec : "");
    var observedAt = Bento.observedAt(Date.now()); // this read's start, before the request to Gmail (a2985)
    return gm("list", { query: query, count: INBOX_LIST_MAX, parse: "drafts" }).then(function (resp) {
      if (resp.status !== 200 || !Array.isArray(resp.threads)) {
        return { ok: false, error: resp.error || "Gmail answered " + resp.status };
      }
      var rows = [];
      var ids = [];
      resp.threads.forEach(function (t) {
        t.messages.forEach(function (m) {
          var hex = decimalToHex(m.id);
          if (!hex) return;
          // A thread-less compose draft is its own single-message thread; fall the thread back to the
          // message's own hex rather than drop the draft for lack of a thread.
          var threadHex = (t.thread && decimalToHex(t.thread)) || hex;
          ids.push(hex);
          // Gmail's own id for the draft, so Bento can tell a copy of its own draft from the rest.
          rows.push(Object.assign(gmailRow(t.subject, hex, threadHex, m, false), { gmail_draft_id: m.native }));
        });
      });
      var folders = {};
      ids.forEach(function (hex) { folders[hex] = []; }); // an unsent draft is in none of the others
      return { ok: true, error: "", rows: rows, ids: ids, folders: folders,
        complete: resp.whole === true, shapes: resp.shapes || {}, observed_at: observedAt };
    });
  }

  // Which of these messages Gmail no longer has anywhere: {ok, gone, here}, by hex id. ``suspects`` is
  // [{id, thread, draft}]. Not finding one is not proof by itself, so it is gone only when whole answers
  // to the search for its minute show it neither as mail nor as a draft, and its conversation, found another
  // way, is listed without it. A former ``draft`` may have been all there was, so that one needs no
  // conversation. One in neither list is unsettled, and a failed read ends the round.
  function findGone(suspects) {
    return suspects.reduce(function (chain, s) {
      return chain.then(function (found) {
        var query = bentoGmailWindowQuery(s.id);
        if (!found.ok || !query) return found;
        return Promise.all([readGmailList(query, 0), gm("list", { query: query, count: INBOX_LIST_MAX, parse: "drafts" })])
          .then(function (reads) {
            var mail = reads[0];
            var drafts = reads[1];
            found.ok = mail.ok && drafts.status === 200;
            if (!found.ok) return found;
            var still = (drafts.threads || []).some(function (t) {
              return t.messages.some(function (m) { return decimalToHex(m.id) === s.id; });
            });
            if (still || mail.ids.indexOf(s.id) >= 0) { found.here.push(s.id); return found; }
            // The conversation came up, but not the message that matched: Gmail left some of it out.
            var own = mail.messages.filter(function (m) { return m.thread === s.thread; });
            var filed = Number(BigInt("0x" + s.id) >> 20n);
            var explained = !own.length || own.some(function (m) { return Math.abs(m.ts - filed) < 61000; });
            if (!mail.complete || drafts.whole !== true || !explained) return found;
            return readThread(s.thread, []).then(function (thread) {
              found.ok = thread.ok;
              if (thread.messages.some(function (m) { return m.hex === s.id; })) found.here.push(s.id);
              else if (thread.ok && (thread.messages.length || s.draft)) found.gone.push(s.id);
              return found;
            });
          });
      });
    // observed_at is the start of the WHOLE walk of per-suspect searches, not each sub-read's (a2985).
    }, Promise.resolve({ ok: true, gone: [], here: [], observed_at: Bento.observedAt(Date.now()) }));
  }

  // --- Keeping a copy of Bento's unsent reply in Gmail's Drafts ---------------------------------
  //
  // Separate from sending on purpose: this makes sync requests only. It opens no compose, touches no
  // control on the page, and gmail-sync.js can build nothing here but a draft.

  // Every draft in Gmail now: {ok, whole, byId}, by Gmail's own draft id; ``whole`` false when some may be
  // missing from the list.
  function readDrafts(timeoutMs) {
    return gm("list", { query: "in:draft", count: INBOX_LIST_MAX, parse: "drafts" }, timeoutMs).then(function (resp) {
      var byId = {};
      (resp.threads || []).forEach(function (t) {
        t.messages.forEach(function (m) { byId[m.native] = m; });
      });
      return { ok: resp.status === 200, whole: resp.whole === true, byId: byId };
    });
  }

  // The draft ``id`` as Gmail has it now: {ok, whole, copy}, copy null when it isn't listed.
  function readDraftCopy(id) {
    return readDrafts().then(function (drafts) {
      return { ok: drafts.ok, whole: drafts.whole, copy: drafts.byId[id] || null };
    });
  }

  // Carry out one order from the server on one copy: {outcome, error}, outcome as store.settle_gmail_draft
  // has it, or "" to try again later. A change counts only once Gmail's list shows it.
  function syncGmailDraft(want) {
    function failed(why) { return { outcome: "failed", error: why }; }
    // A half-typed address stays in Bento; Gmail gets the copy once the line is right.
    var to = bentoRecipients(want.to);
    var cc = bentoRecipients(want.cc);
    if (!want.discard && (!to || !cc)) return Promise.resolve(failed("To or Cc has something that isn't an address"));
    function write(op, parent) {
      return gm("draft", { op: op, draft: want.gmail_id, thread: hexToDecimal(want.gmail_thread_id), parent: parent,
        from: want.account, name: want.from_name, to: to, cc: cc,
        subject: want.subject, html: bentoDraftHtml(want.body), length: want.body.length, ts: want.stamp_ms
      }).then(function (resp) {
        if (resp.status !== 200) return failed("Gmail answered " + resp.status + (resp.error ? ": " + resp.error : ""));
        return readDraftCopy(want.gmail_id).then(function (after) {
          if (!after.ok) return { outcome: "", error: "couldn't read the drafts back" };
          var took = op === "discard" ? after.whole && !after.copy : !!after.copy && after.copy.ts === want.stamp_ms;
          if (!took) return failed(op + ": Gmail's drafts don't show it");
          return { outcome: op === "discard" ? "discarded" : "saved", error: "" };
        });
      });
    }
    return readDraftCopy(want.gmail_id).then(function (now) {
      if (!now.ok) return { outcome: "", error: "couldn't read the drafts" };
      var step = bentoDraftStep(want, now.copy, now.whole, Date.now());
      if (step === "wait") return { outcome: "", error: "" };
      if (step === "left") return { outcome: "left", error: "" };
      if (step === "gone") return { outcome: "discarded", error: "" };
      if (step === "discard") return write(step, "");
      return readThread(want.gmail_thread_id, []).then(function (read) {
        var mail = (read.messages || []).filter(function (m) { return !bentoIsReminder(m.labels); });
        if (!read.ok) return { outcome: "", error: read.error };
        if (!mail.length) return failed("the conversation isn't in Gmail");
        return write(step, hexToDecimal(mail.reduce(function (x, m) { return m.ts > x.ts ? m : x; }).hex));
      });
    });
  }

  // --- Sending a Gmail draft through Gmail's own compose, in this already-open tab -------------
  //
  // A Gmail web send can't be replayed (its commit carries a token Gmail's own script mints), so Bento
  // drives Gmail's compose in the account's open tab; never a new tab or window. Gmail's own Reply /
  // Reply all / Forward sets In-Reply-To / References. Success needs the compose to close or Gmail's
  // "Message sent"; after the Send click nothing is answered retry, since the mail may have gone out.

  // The candidate inline Reply / Reply all / Forward controls at the foot of a conversation. ``ams``
  // is Gmail's stable footer-control class (the bk* letter after it is not); role=link/button widens
  // it for a future layout. bentoPickControl matches among these by visible text.
  var CONTROL_SELECTOR = 'span.ams,[role="link"],[role="button"]';
  var COMPOSE_BODY = 'div[aria-label="Message Body"],div[g_editable="true"]';
  var SEND_BUTTON = '[role="button"][data-tooltip^="Send"],[role="button"][aria-label^="Send"]';
  var OTHER_DRAFT = "Gmail has a different draft open in this conversation; finish or discard it there first";
  var DRAFTS_READ_MS = 8000;
  var SUBJECT_FIELD = 'input[name="subjectbox"]';
  var SEND_CONFIRM_MS = 15000;
  // Never press Send so late that background.js has already told Bento it got no answer (GMAIL_SEND_TIMEOUT_MS).
  var SEND_PREPARE_MS = 40000;

  var IN_VIEW = "Gmail tab is in view";
  var sending = false; // one send at a time: the worker may give up on a slow one and ask again while it still runs
  var heActed = false; // Scott pressed or typed something in this page since the send began
  function noteHim(event) { if (event.isTrusted) heActed = true; }

  // Every press and every word typed for a send goes through here first: once Scott is looking at the tab, or has
  // been in it, Bento does nothing more in front of him. sendGmailDraft catches this and clears up.
  function onlyUnseen() {
    if (!document.hidden || heActed) throw new Error(IN_VIEW);
  }

  function press(el) {
    onlyUnseen();
    click(el);
  }

  // Gmail's controls answer the full mouse sequence, not a bare click().
  function click(el) {
    ["mousedown", "mouseup", "click"].forEach(function (type) {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, view: window }));
    });
  }

  function setInputValue(el, value) {
    onlyUnseen();
    var proto = el.tagName === "TEXTAREA"
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    var setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  // Put text at the START of Gmail's contenteditable body, firing the events Gmail listens for. Never
  // select-all: a forward's body holds the forwarded message, and a compose may hold a signature.
  //
  // A collapsed caret must sit INSIDE the editor's content, not at the element boundary: focus()
  // alone leaves no usable caret, so the insert went nowhere ("body did not land"). Try execCommand
  // insertText (which can return true yet change nothing), then a beforeinput insertText, then a
  // direct DOM insert -- each verified, so a path that claimed success but changed nothing falls through.
  function setEditableText(el, text) {
    onlyUnseen();
    el.focus();
    var range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(true);
    var selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    var landed = document.execCommand("insertText", false, text);
    function got() { return el.innerText || el.textContent || ""; }
    if (!landed || !bentoBodyLanded(text, got())) {
      el.dispatchEvent(new InputEvent("beforeinput", {
        bubbles: true, cancelable: true, inputType: "insertText", data: text
      }));
    }
    if (!bentoBodyLanded(text, got())) {
      el.insertBefore(document.createTextNode(text), el.firstChild);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    }
  }

  // The compose a body belongs to: its nearest ancestor holding a Send button, or null once the
  // search climbs past this compose (an ancestor holding another compose body is not ours).
  function composeOf(bodyEl) {
    var node = bodyEl && bodyEl.parentElement;
    while (node && node.querySelectorAll(COMPOSE_BODY).length === 1 && !node.querySelector(SEND_BUTTON)) {
      node = node.parentElement;
    }
    return node && node.querySelectorAll(COMPOSE_BODY).length === 1 ? node : null;
  }

  // A control's visible text and aria-label (Gmail's own UI words -- "Reply"/"Forward" -- never message
  // text), the shape bentoPickControl matches on.
  function controlDesc(el) {
    return { text: (el.textContent || "").trim(), aria: el.getAttribute("aria-label") || "" };
  }

  // The footer controls Gmail is showing, by their text (and class as a backstop), so a compose that
  // won't open says what Bento had to choose from. The ams-class controls first, then any extra text.
  function replyControlsSeen() {
    var seen = Array.prototype.map.call(
      document.querySelectorAll('span.ams'),
      function (n) { return (n.textContent || "").trim().slice(0, 16) || n.className; }
    );
    return seen.slice(-8).join("|") || "none of " + document.querySelectorAll(CONTROL_SELECTOR).length + " buttons";
  }

  // Find the DOM control for a draft kind: match among the ams-class footer controls by text first
  // (the stable anchor), widening to role=link/button only if none matched. Returns {el, pick} or null.
  function findControl(draft) {
    var kind = draft.kind;
    var oneRecipient = !String(draft.cc || "").trim() && !/[,;]/.test(String(draft.to || "").trim().replace(/,$/, ""));
    var ams = Array.prototype.slice.call(document.querySelectorAll("span.ams"));
    var pick = bentoPickControl(ams.map(controlDesc), kind, oneRecipient);
    if (pick.index >= 0) return { el: ams[pick.index], pick: pick };
    var wide = Array.prototype.slice.call(document.querySelectorAll(CONTROL_SELECTOR));
    var pick2 = bentoPickControl(wide.map(controlDesc), kind, oneRecipient);
    if (pick2.index >= 0) return { el: wide[pick2.index], pick: pick2 };
    return null;
  }

  // The OPEN conversation's own subject header carries the legacy id -- its presence proves the
  // thread is open, not merely listed.
  function conversationHeader(hex) {
    return q(document, 'h2[data-legacy-thread-id="' + hex + '"]');
  }

  // The clickable LIST row for a thread: an element carrying the legacy id that is not the open
  // conversation's subject header. Returns the row container (tr / role=row) when there is one, so
  // the real click lands on what Gmail's list handler listens to.
  function conversationRow(hex) {
    var nodes = document.querySelectorAll('[data-legacy-thread-id="' + hex + '"]');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n.tagName === "H2" || n.closest("h2")) continue;
      return n.closest('tr,[role="row"]') || n;
    }
    return null;
  }

  // Open a conversation for reply/forward and PROVE it opened. Gmail no longer navigates to a
  // legacy-hex hash (#all/<hex> changes the hash but leaves the list), so we real-click the list row
  // carrying the stored legacy id; if it isn't drawn, search for the subject and click the result row
  // whose legacy id matches. Resolves {ok:true} only once the conversation's own subject header shows
  // -- never reply in a thread we didn't prove open. {why} otherwise.
  function openConversation(hex, subject) {
    if (conversationHeader(hex)) return Promise.resolve({ ok: true });
    function clickRow() {
      var row = conversationRow(hex);
      if (!row) return Promise.resolve(false);
      press(row);
      return waitFor(function () { return conversationHeader(hex); }, 8000).then(function (h) { return !!h; });
    }
    return clickRow().then(function (opened) {
      if (opened) return { ok: true };
      function search(hash) {
        if (!hash) return Promise.resolve(null);
        location.hash = hash;
        return waitFor(function () { return conversationRow(hex); }, 8000);
      }
      // By subject, then by when it began, since a reply's subject may have been edited.
      var began = bentoGmailWindowQuery(hex);
      return search(bentoGmailSearchHash(subject)).then(function (row) {
        return row || search(began && "#search/" + encodeURIComponent(began));
      }).then(function (row) {
        if (!row) return { why: "could not find the conversation in the Gmail tab or by search" };
        return clickRow().then(function (ok2) {
          return ok2 ? { ok: true } : { why: "found the conversation row but it did not open" };
        });
      });
    });
  }

  // Open the compose the draft needs: resolves {body} with its body element, or {why} it couldn't.
  // A new message opens with its people already in it (see pressMailto), or empty from Gmail's Compose button
  // if Gmail ignores that; a reply opens the thread (by clicking its list row, not the dead hash route) and
  // presses Reply / Reply all / Forward on its latest message, or Reply on the one it answers (see pressReply).
  function openCompose(draft, before) {
    if (draft.kind === "compose") {
      var filled = pressMailto(bentoMailtoLink(draft));
      var button = q(document, '[gh="cm"]');
      if (!filled && button) press(button);
      else if (!filled) location.hash = location.hash.split("?")[0] + "?compose=new";
      return waitFor(function () { return q(document, COMPOSE_BODY); }, 9000).then(function (body) {
        if (!body) return { why: "Gmail's compose window did not open" };
        if (!filled) return { body: body };
        // The people arrive a moment after the window does. Filling it before then would put them in twice.
        return waitFor(function () {
          var compose = composeWindow(body, composeOf(body) || body);
          return bentoSamePeople(bentoRecipients(draft.to), shownIn(compose, "to")) &&
            bentoSamePeople(bentoRecipients(draft.cc), shownIn(compose, "cc"));
        }, 3000).then(function () { return { body: body }; });
      });
    }
    var hex = draft.gmail_thread_id || String(draft.thread_id || "").replace(/^gmail:/, "");
    if (!/^[0-9a-f]+$/i.test(hex)) return Promise.resolve({ why: "no Gmail thread for this draft" });
    return openConversation(hex, draft.subject || "").then(function (res) {
      if (!res.ok) return { why: res.why || "the conversation did not open in the Gmail tab" };
      return waitFor(function () { return q(document, COMPOSE_BODY) || findControl(draft); }, 4000).then(function (found) {
        return found && !found.el ? useOpenDraft(draft, found, before) : pressReply(draft, found);
      });
    });
  }

  // Press a mailto: link, as if it were one in an email: Gmail opens a new message with its people and subject set,
  // in this tab, hidden or not. Returns whether Gmail took it. If it didn't, the link must not open by itself, since
  // that would be a new tab; cancelling the press any earlier than window makes Gmail ignore it.
  function pressMailto(href) {
    var link = document.createElement("a");
    var taken = true;
    function last(event) {
      if (event.target !== link || event.defaultPrevented) return;
      taken = false;
      event.preventDefault();
    }
    link.href = href;
    document.body.appendChild(link);
    window.addEventListener("click", last);
    try {
      onlyUnseen();
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window })); // press()'s can't be cancelled
    } finally {
      window.removeEventListener("click", last);
      link.remove();
    }
    return taken;
  }

  // The Reply button Gmail draws on one message, or null while that message is folded away. Gmail's setting for what
  // that button does can make it Reply all.
  function messageReply(hex) {
    return q(document, '[data-legacy-message-id="' + hex + '"] :is([aria-label="Reply"],[aria-label="Reply all"])');
  }

  // Press the Reply, Reply all or Forward ``control`` and wait for its box. Gmail has no Reply all when the latest
  // message went to one person, like Scott's own private answer, and its Reply would quote that message to everyone.
  // So then press Reply on the message the draft answers, unfolding the conversation if need be; fillCompose puts
  // everyone in (a2956).
  function pressReply(draft, control) {
    var hex = draft.kind === "reply_all" ? draft.reply_to_message_id : "";
    if (control || !/^[0-9a-f]+$/i.test(hex || "")) return pressControl(draft, control);
    var unfold = q(document, '[aria-label="Expand all"],[data-tooltip="Expand all"]');
    if (!messageReply(hex) && unfold) press(unfold);
    return waitFor(function () { return messageReply(hex); }, 5000).then(function (el) {
      return pressControl(draft, el && { el: el });
    });
  }

  function pressControl(draft, control) {
    if (!control) return { why: "no " + draft.kind + " control found (controls: " + replyControlsSeen() + ")" };
    press(control.el);
    return waitFor(function () { return q(document, COMPOSE_BODY); }, 7000).then(function (body) {
      return body ? { body: body }
        : { why: "pressed " + draft.kind + " but no compose appeared (controls: " + replyControlsSeen() + ")" };
    });
  }

  // Gmail opens a conversation with its unsent draft already in the reply box. Bento's own copy is sent as it
  // stands, or thrown away for a fresh reply when the draft has moved on in Bento. That takes proof that nobody
  // changed it: Gmail stamps every edit with a new time (which also covers formatting and attachments), and the
  // box must show what Bento saved. Any other draft there is not Bento's to send, add to or remove.
  function useOpenDraft(draft, bodyEl, before) {
    var held = draft.gmail_copy_held;
    var listed = held && before.ok && before.byId[held.id];
    if (!listed || listed.ts !== held.saved_ms) return { why: OTHER_DRAFT };
    var compose = composeWindow(bodyEl, composeOf(bodyEl) || bodyEl);
    return waitFor(function () { return bentoIsCopy(held, shownOn(compose, bodyEl)); }, 3000).then(function (same) {
      if (!same) return { why: OTHER_DRAFT };
      if (draft.gmail_copy) return { body: bodyEl, ready: true };
      onlyUnseen();
      return discardCompose(compose, bodyEl).then(function (gone) {
        if (!gone) return { why: "Bento couldn't take its own older copy of this reply out of Gmail; discard it there first" };
        return waitFor(function () { return findControl(draft); }, 4000).then(function (control) {
          return pressReply(draft, control);
        }).then(function (opened) { return Object.assign({ copyGone: true }, opened); });
      });
    });
  }

  // The whole compose a body sits in, recipients and subject included: a new message's dialog, else the
  // nearest ancestor that also holds the recipients, which sit above the part composeOf() finds. No wider,
  // because the conversation around a reply is full of other people's addresses.
  function composeWindow(bodyEl, compose) {
    var node = bodyEl.closest('[role="dialog"]') || compose;
    while (node && !node.querySelector('div[name="to"]')) node = node.parentElement;
    return node && node.querySelectorAll(COMPOSE_BODY).length === 1 ? node : compose;
  }

  // The labels of a compose's input fields (Gmail's UI words, never what is typed in them), so a
  // field Bento can't find says what Gmail calls its fields now.
  function fieldLabels(compose) {
    return Array.prototype.map.call(compose.querySelectorAll("input,textarea"), function (f) {
      return f.getAttribute("aria-label") || f.getAttribute("name") || f.type;
    }).filter(Boolean).slice(0, 8).join("|");
  }

  // Gmail keeps To, Cc and Bcc each in a box of that name, one chip per person carrying the address, even
  // while a reply shows only its one-line summary. Focus and typing are sent as events, since a hidden tab
  // gets no real ones.
  function recipientBox(compose, name) {
    var boxes = compose.querySelectorAll('div[name="' + name + '"]');
    return boxes.length === 1 ? boxes[0] : null;
  }

  // Who a compose has in one box, or null when that can't be told: no such box, a chip without an address,
  // or words typed there that never became a chip.
  function shownIn(compose, name) {
    var box = recipientBox(compose, name);
    if (!box) return null;
    var typed = q(box, "input");
    var people = Array.prototype.map.call(box.querySelectorAll('[role="option"]'), function (chip) {
      return chip.getAttribute("data-hovercard-id") || "";
    });
    var readable = people.every(function (address) { return address.indexOf("@") > 0; });
    return readable && !(typed && typed.value.trim()) ? people : null;
  }

  function focusOn(el) {
    el.focus();
    if (document.hasFocus()) return;
    el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    el.dispatchEvent(new FocusEvent("focus"));
  }

  function pressKey(el, key, code) {
    onlyUnseen();
    ["keydown", "keypress", "keyup"].forEach(function (type) {
      el.dispatchEvent(new KeyboardEvent(type, { key: key, code: key, keyCode: code, which: code, bubbles: true, cancelable: true }));
    });
  }

  // Open a box for typing: a reply's one-line summary opens on focus, and Cc has its own button. Resolves
  // the box's input, or null.
  function recipientInput(compose, name) {
    var to = recipientBox(compose, "to");
    var line = q(compose, "span[email]");
    var summary = line && line.closest("[tabindex]");
    if (to && !to.offsetParent && summary && compose.contains(summary)) focusOn(summary);
    var field = 'div[name="' + name + '"] input';
    if (name === "cc" && !q(compose, field)) {
      var reveal = q(compose, '[aria-label^="Add Cc" i],[data-tooltip^="Add Cc" i]');
      if (reveal) press(reveal);
    }
    return waitFor(function () { return q(compose, field); }, 3000);
  }

  // Paste addresses into a box. Typing them fails in a tab Gmail loaded while hidden: it makes the chip for the
  // first person it knows but leaves the words in the field too, and neither Enter nor blur clears them (a2906).
  function pasteInto(input, addresses) {
    onlyUnseen();
    focusOn(input);
    var clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", addresses.join(", "));
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboardData, bubbles: true, cancelable: true }));
  }

  // Make one box hold exactly ``wanted``: take everyone out, then paste them in. Resolves false when the box
  // can't be changed, "untaken" when Gmail took nobody or left words in it. Who it took is judged before Send.
  function setRecipients(compose, name, wanted) {
    function right() { return bentoSamePeople(wanted, shownIn(compose, name)); }
    if (right()) return Promise.resolve(true);
    return recipientInput(compose, name).then(function (input) {
      if (!input) return false;
      var box = recipientBox(compose, name);
      function count() { return box.querySelectorAll('[role="option"]').length; }
      // Backspace in the empty field selects the last chip; Backspace on the list takes it out.
      function clear() {
        var before = count();
        if (!before) return Promise.resolve(true);
        focusOn(input);
        pressKey(input, "Backspace", 8);
        pressKey(q(box, '[role="listbox"]') || input, "Backspace", 8);
        return waitFor(function () { return count() < before; }, 2000).then(function (gone) { return gone ? clear() : false; });
      }
      return clear().then(function (cleared) {
        if (!cleared) return false;
        if (!wanted.length) return true;
        pasteInto(input, wanted);
        return waitFor(right, 3000).then(function () { return count() && !input.value.trim() ? true : "untaken"; });
      });
    });
  }

  // Fill the opened compose: exactly the To, Cc and subject Bento shows, then the body, checked to have
  // landed. Resolves "" when filled, else what went wrong. Gmail starts a new conversation for a reply
  // whose subject is changed, so a subject that already matches is left alone.
  function fillCompose(draft, compose, bodyEl) {
    return setRecipients(compose, "to", bentoRecipients(draft.to)).then(function (toOk) {
      if (toOk === "untaken") return "Gmail didn't take the addresses for To";
      if (!toOk) return "To field not found or not editable (fields: " + fieldLabels(compose) + ")";
      return setRecipients(compose, "cc", bentoRecipients(draft.cc)).then(function (ccOk) {
        if (ccOk === "untaken") return "Gmail didn't take the addresses for Cc";
        if (!ccOk) return "Cc field not found or not editable (fields: " + fieldLabels(compose) + ")";
        var subject = q(compose, SUBJECT_FIELD);
        if (!subject) return "Subject field not found";
        if (!bentoSameText(subject.value, draft.subject)) setInputValue(subject, draft.subject || "");
        var body = draft.body || "";
        setEditableText(bodyEl, body);
        return Bento.bgTick(500).then(function () {
          var got = bodyEl.innerText || bodyEl.textContent || "";
          return bentoBodyLanded(body, got) ? "" : "body did not land in the compose";
        });
      });
    });
  }

  // Gmail's own id of the draft a compose holds, or "".
  function draftIdOf(compose) {
    var field = q(compose, 'input[name="draft"]');
    return field ? field.value.replace(/^#/, "") : "";
  }

  // Everything a compose shows that Bento must be sure of: {id, to, cc, bcc, subject, body}.
  function shownOn(compose, bodyEl) {
    return { id: draftIdOf(compose), to: shownIn(compose, "to"), cc: shownIn(compose, "cc"), bcc: shownIn(compose, "bcc"),
      subject: (q(compose, SUBJECT_FIELD) || { value: null }).value, body: bodyEl.innerText || bodyEl.textContent };
  }

  // Throw away the draft in a compose, by the compose's own button. Only for one proved to be Bento's. In view too:
  // left there, he could send it by hand while Bento still has it to send.
  function discardCompose(compose, bodyEl) {
    var button = q(compose, '[aria-label^="Discard draft" i],[data-tooltip^="Discard draft" i]');
    if (!button) return Promise.resolve(false);
    click(button);
    return waitFor(function () { return !document.contains(bodyEl); }, 4000);
  }

  // Ask the worker, right before Send, whether this attempt still stands: false once it has given up on it, or
  // can't be asked. From a yes on, it counts the message as possibly sent if this page goes away.
  function mayPress(attempt) {
    return new Promise(function (resolve) {
      chrome.runtime.sendMessage({ type: "BENTO_GMAIL_PRESSING", attempt: attempt }, function (reply) {
        resolve(!chrome.runtime.lastError && !!reply && reply.ok === true);
      });
    });
  }

  // Send one Gmail draft from this tab. Resolves {ok, error}; when now is not the moment, {ok: false, retry: true,
  // error}; when Send was pressed but Gmail didn't confirm it, {ok: false, maybe_sent: true, error}. Puts back the
  // view it found and marks the tab to reload when Scott next looks at it.
  function sendGmailDraft(draft, attempt) {
    if (!document.hidden) return Promise.resolve({ ok: false, retry: true, error: IN_VIEW });
    if (sending) return Promise.resolve({ ok: false, retry: true, error: "the Gmail tab is still busy with the last try" });
    if (document.querySelector('[g_editable="true"]')) {
      return Promise.resolve({ ok: false, retry: true, error: "a compose is open in the Gmail tab" });
    }
    var to = bentoRecipients(draft.to);
    if (!to || !bentoRecipients(draft.cc)) {
      return Promise.resolve({ ok: false, error: "Not sent: To or Cc has something that isn't an email address" });
    }
    if (!to.length) return Promise.resolve({ ok: false, error: "Not sent: there is nobody in To" });
    var giveUpAt = Date.now() + SEND_PREPARE_MS;
    var savedHash = location.hash;
    var before; // the drafts Gmail had before Bento opened anything
    var copyGone = false; // Bento threw away its own older copy to make way for this send
    var pressed = false;
    var written = null; // the compose Bento opened: {compose, bodyEl, id}, id "" when it can't be proved Bento's
    sending = true;
    heActed = false;
    ["keydown", "mousedown"].forEach(function (type) { document.addEventListener(type, noteHim, true); });

    function finish(result) {
      sending = false;
      ["keydown", "mousedown"].forEach(function (type) { document.removeEventListener(type, noteHim, true); });
      if (!heActed && location.hash !== savedHash) location.hash = savedHash;
      if (copyGone) result.copy_gone = true;
      return result.retry ? result : refreshGmail().then(function () { return result; });
    }
    // Throw away what Bento opened itself, or it would sit in Gmail's Drafts and block the next try. Resolves
    // whether nothing of it is left.
    function clearUp() {
      if (!written) return Promise.resolve(true);
      var ours = written.id && draftIdOf(written.compose) === written.id;
      return ours ? discardCompose(written.compose, written.bodyEl) : Promise.resolve(false);
    }
    var LEFT = "; an unfinished draft is left in Gmail";
    function failed(err) {
      if (pressed) return { ok: false, maybe_sent: true, error: "send failed: " + String(err) + "; check Sent before retrying" };
      // What he has been in is his to finish. Otherwise the message waits, unless some of it is still there.
      return (heActed && written ? Promise.resolve(false) : clearUp()).then(function (clear) {
        if (err.message !== IN_VIEW) return { ok: false, error: "Not sent: " + String(err) + (clear ? "" : LEFT) };
        return clear ? { ok: false, retry: true, error: IN_VIEW }
          : { ok: false, error: "Not sent: you opened Gmail while Bento was writing it" + LEFT };
      });
    }
    return readDrafts(DRAFTS_READ_MS).then(function (drafts) {
      before = drafts;
      return openCompose(draft, before);
    }).then(function (opened) {
      copyGone = !!opened.copyGone;
      if (!opened.body) return { ok: false, error: opened.why };
      var bodyEl = opened.body;
      var inner = composeOf(bodyEl);
      if (!inner) return { ok: false, error: "Gmail compose opened but Bento couldn't find its Send button" };
      var compose = composeWindow(bodyEl, inner);
      var id = draftIdOf(compose);
      // Gmail can put an older draft in the box Bento asked for: that one is his, to leave alone.
      if (!opened.ready && before.byId[id]) return { ok: false, error: OTHER_DRAFT };
      if (!opened.ready) written = { compose: compose, bodyEl: bodyEl, id: before.ok && before.whole ? id : "" };
      return (opened.ready ? Promise.resolve("") : fillCompose(draft, compose, bodyEl)).then(function (filled) {
        var words = shownOn(compose, bodyEl).body;
        return (filled ? Promise.resolve(false) : mayPress(attempt)).then(function (may) {
          onlyUnseen();
          // The last look before Send, whoever put the recipients there.
          var shown = shownOn(compose, bodyEl);
          var problem = filled || bentoSendProblem(draft, shown) ||
            (bentoSameText(words, shown.body) ? "" : "Not sent: the message in Gmail changed as Bento was about to send it") ||
            (!may || Date.now() > giveUpAt ? "Not sent: Gmail took too long to get the message ready" : "");
          if (problem) {
            if (written && written.id) {
              return clearUp().then(function (gone) { return { ok: false, error: problem + (gone ? "" : LEFT) }; });
            }
            // Otherwise only close a new-message overlay (Gmail keeps it as a draft), as it blocks the next send too.
            var close = q(compose, '[aria-label^="Save & close" i]');
            if (close) press(close);
            return { ok: false, error: problem };
          }
          var send = q(compose, SEND_BUTTON);
          pressed = true;
          press(send);
          return waitFor(function () {
            return !document.contains(bodyEl) || Array.prototype.some.call(
              document.querySelectorAll('[role="alert"]'),
              function (n) { return /message sent/i.test(n.textContent || ""); }
            );
          }, SEND_CONFIRM_MS).then(function (sent) {
            return sent ? { ok: true, error: "" }
              : { ok: false, maybe_sent: true, error: "Gmail did not confirm the send; check Sent before retrying" };
          });
        });
      });
    }).catch(failed).then(finish);
  }

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message) return;
    if (message.type === "BENTO_WHOAMI") {
      // session says whether this tab can act now, so with two tabs on one account the worker uses
      // the live one rather than whichever answered first.
      var account = currentAccountAddress();
      var urlKey = bentoGmailUrlKey(location.href);
      gm("session", null, SESSION_PROBE_MS).then(function (state) {
        sendResponse(bentoWhoamiReply(account, state, urlKey));
      });
      return true;
    }
    if (message.type === "BENTO_APPLY_ACTIONS") {
      // Apply the batch in order, telling the worker how each conversation went as soon as it is known, then press
      // Gmail's Refresh once so this tab shows the result.
      var actions = Array.isArray(message.actions) ? message.actions : [];
      var results = [];
      actionDiag({ step: "batch", count: actions.length });
      gm("ready").then(function (state) {
        if (!state.ready) {
          actionDiag({ step: "not-ready", count: actions.length });
          return bentoNotReadyResults(actions);
        }
        // Group so a thread's label + archive apply as ONE atomic mutate (bentoGroupActions); a lone
        // action is a group of one and behaves as before.
        var chain = Promise.resolve();
        bentoGroupActions(actions).forEach(function (group) {
          chain = chain.then(function () { return applyGroup(group); }).catch(function (err) {
            console.warn("Bento: applying actions " + group.map(function (a) { return a.id; }).join(", ") + " failed", err);
            actionDiag({ step: "group-failed", action: group[0].action, count: group.length });
            return group.map(function (a) { return { id: a.id, ok: false, retry: true, error: String(err) }; });
          }).then(function (rs) {
            rs.forEach(function (r) { results.push(r); });
            // One result per action, in the group's order.
            var done = rs.map(function (r, i) { return { action: group[i], result: r }; });
            chrome.runtime.sendMessage({ type: "BENTO_ACTIONS_DONE", batch: message.batch, done: done },
              function () { void chrome.runtime.lastError; });
          });
        });
        return chain.then(function () { return refreshGmail(); }).then(function () { return results; });
      }).then(function (done) {
        actionDiag({ step: "batch-done", count: done.length });
        sendResponse({ results: done });
      });
      return true; // async response
    }
    if (message.type === "BENTO_READ_MESSAGES") {
      var few = function (list) { return Array.isArray(list) ? list.slice(0, 10) : []; };
      // Look up single messages by id, one search at a time: {ok, folders, reminders}. A message of ``hexes``
      // Gmail doesn't show anywhere comes back in no folder, but one missing from a list that was cut off is left
      // out: that proves nothing. ``suspects`` may be snooze reminders, which a search by date skips, so they are
      // looked for by Gmail's reminder label; only the ones it returns come back. A failed read leaves the rest
      // out too, and the server asks about whatever was left out again.
      (function (hexes, suspects) {
        var lookups = hexes.map(function (hex) { return { hex: hex, query: bentoGmailWindowQuery(hex) }; })
          .concat(suspects.map(function (hex) { return { suspect: hex, query: bentoGmailMinute("label:^t_r", hex) }; }));
        return lookups.reduce(function (chain, lookup) {
          return chain.then(function (found) {
            if (!found.ok || !lookup.query) return found;
            return readGmailList(lookup.query, 0).then(function (read) {
              found.ok = read.ok;
              if (!read.ok) return found;
              var shown = read.folders[lookup.hex];
              if (lookup.hex && (shown || read.complete)) found.folders[lookup.hex] = shown || [];
              else if (read.reminders.indexOf(lookup.suspect) >= 0) found.reminders.push(lookup.suspect);
              return found;
            });
          });
        // observed_at is the start of the WHOLE walk of per-message lookups, not each sub-read's (a2985).
        }, Promise.resolve({ ok: true, folders: {}, reminders: [], observed_at: Bento.observedAt(Date.now()) }));
      })(few(message.ids), few(message.reminders)).then(sendResponse, function (err) {
        sendResponse({ ok: false, error: String(err) }); // always answer, or the worker waits forever
      });
      return true; // async response
    }
    if (message.type === "BENTO_FIND_GONE") {
      findGone(message.suspects).then(sendResponse, function (err) {
        sendResponse({ ok: false, error: String(err) }); // always answer, or the worker waits forever
      });
      return true; // async response
    }
    if (message.type === "BENTO_READ_INBOX_FOLDER") {
      // Gmail's own Inbox-folder (fd) listing, captured by gmail-sync.js off the LABEL index -- catches a
      // thread the in:inbox SEARCH omits when Gmail's search index lags its label view (a2862). Same shape
      // as an in:inbox read; add-only on the worker/server side. {ok:false} until an inbox fd load is seen.
      gm("inboxFolder").then(function (resp) {
        var r = resp.status !== 200 || !Array.isArray(resp.threads)
          ? { ok: false, error: resp.error || "no inbox folder read" }
          : bentoGmailListResult(resp.threads, resp.whole);
        r.account = currentAccountAddress();
        // observed_at is when Gmail's page itself fetched this fd listing (gmail-sync captured it passively,
        // often minutes ago), not now -- a stale folder read must look its age (a2985). resp.at is that
        // capture time; for the union of per-tab buckets it is the OLDEST bucket's, so this add-only read
        // looks as old as its stalest part and can't resurrect a thread archived since (a2862, a2985).
        if (r.ok && typeof resp.at === "number") r.observed_at = Bento.observedAt(resp.at);
        sendResponse(r);
      }, function (err) {
        sendResponse({ ok: false, error: String(err) }); // always answer, or the worker waits forever
      });
      return true; // async response
    }
    var folderQuery = { BENTO_READ_INBOX: "in:inbox", BENTO_READ_SENT: "in:sent", BENTO_READ_SPAM: "in:spam",
      BENTO_READ_TRASH: "in:trash" }[message.type];
    if (folderQuery) {
      readGmailList(folderQuery, typeof message.cutoffMs === "number" ? message.cutoffMs : 0).then(function (r) {
        r.account = currentAccountAddress();
        sendResponse(r);
      }, function (err) {
        sendResponse({ ok: false, error: String(err) }); // always answer, or the worker waits forever
      });
      return true; // async response
    }
    if (message.type === "BENTO_READ_DRAFTS") {
      readGmailDrafts(typeof message.cutoffMs === "number" ? message.cutoffMs : 0).then(function (r) {
        r.account = currentAccountAddress();
        sendResponse(r);
      }, function (err) {
        sendResponse({ ok: false, error: String(err) }); // always answer, or the worker waits forever
      });
      return true; // async response
    }
    if (message.type === "BENTO_SEARCH") {
      // Platform phrase search (S19): run Gmail's own list query for Scott's EXACT phrase (quoted, embedded
      // quotes stripped) and hand the matches back as ingest rows for the "search" view; the server dedups
      // them against the window Bento already holds. The read is capped at GMAIL_SEARCH_MAX so a common phrase
      // can't pull a large slice of the account, and when it fills to the cap "truncated" rides along so the
      // worker can say the results are capped, not complete (gatehouse #142). A failure answers empty with an
      // error -- never the phrase -- so a failed search is told apart from a genuine no-match.
      var phrase = (message.query || "").replace(/"/g, "").trim();
      if (!phrase) { sendResponse({ rows: [], truncated: false }); return; } // sync reply: nothing to search
      // Asked again when Gmail doesn't answer: it only reads, so a repeat is safe. Not after a 429, where another
      // request only deepens Gmail's throttling. A search that failed at all is logged, in numbers, since the log keeps
      // only the length of a text: the status Gmail last failed with (0: no answer), and whether the page had no
      // session to ask with.
      var searchStarted = Date.now();
      var missed = null;
      (function attempt(tries) {
        return readGmailList('"' + phrase + '"', 0, GMAIL_SEARCH_MAX).then(function (r) {
          if (!r.ok) missed = r;
          var again = !r.ok && r.status !== 429 && tries < SEARCH_TRIES;
          if (again && Date.now() - searchStarted + SEARCH_RETRY_WAIT_MS <= SEARCH_LAST_START_MS) {
            return Bento.bgTick(SEARCH_RETRY_WAIT_MS).then(function () { return attempt(tries + 1); });
          }
          if (missed) {
            actionDiag({ search_ok: r.ok ? 1 : 0, search_tries: tries, last_status: missed.status, no_session: missed.unsent ? 1 : 0 });
          }
          return r;
        });
      })(1).then(function (r) {
        if (!r.ok) console.warn("Bento: Gmail search did not complete:", r.error);
        var rows = r.ok ? r.rows : [];
        sendResponse({ rows: rows, truncated: rows.length >= GMAIL_SEARCH_MAX, error: r.ok ? "" : (r.error || "search failed") });
      }, function (err) {
        console.warn("Bento: Gmail search failed:", err); // the error, never the phrase
        sendResponse({ rows: [], truncated: false, error: String(err) }); // always answer, or the worker waits forever
      });
      return true; // async response
    }
    if (message.type === "BENTO_RESOLVE_LABELS") {
      // Every label id Gmail's own list gives, empty labels included. Only when the list can't be had
      // does a label the server asked about (at most five per full read) cost a search.
      var learnPaths = Array.isArray(message.paths) ? message.paths.slice(0, 5) : [];
      gmailLabelIds(learnPaths, message.known || {}).then(function (list) {
        return resolveLabelIds(list.whole ? [] : learnPaths, list.ids).then(function (r) {
          sendResponse({ ids: r.ids, observer: list.stats });
        });
      }).catch(function (err) {
        console.warn("Bento: label learning failed", err);
        sendResponse({ ids: {}, observer: null }); // always answer, or the worker waits out its timeout
      });
      return true; // async response
    }
    if (message.type === "BENTO_SEND_GMAIL") {
      sendGmailDraft(message.draft || {}, message.attempt).then(function (r) { sendResponse(r); });
      return true; // async response
    }
    if (message.type === "BENTO_SYNC_GMAIL_DRAFT") {
      syncGmailDraft(message.draft).then(function (r) {
        // Only a reload shows the change in this tab, and a tab Scott is looking at is not reloaded for it.
        if (document.hidden && (r.outcome === "saved" || r.outcome === "discarded")) refreshGmail();
        return r;
      }).then(sendResponse, function (err) { sendResponse({ outcome: "failed", error: String(err) }); });
      return true; // async response
    }
    if (message.type === "BENTO_GMAIL_REACT") {
      var want = message.react || {};
      // Gmail offers no remove or change: the server refuses it with a 409 before it reaches a tab
      // (store/actions.py), so a remove that still arrives here is a bug upstream -- never POST one.
      if (want.remove) {
        sendResponse({ ok: false, retry: false, error: "Gmail can't remove a sent reaction" });
        return; // sync reply
      }
      // A dry-run never sends: it reports whether THIS message takes a reaction, read from its own
      // Add-reaction affordance, so the webapp can grey B7 on group mail. Scope to the target message, not
      // the whole conversation: Gmail greys the control per message, so a sibling's button must not report
      // the target as reactable (gatehouse #135). GUESS (a2850): the open message wrapper carries its bare
      // legacy hex on data-legacy-message-id -- the B7 manual-QA run confirms it.
      if (want.dry_run) {
        var dryId = /^[0-9a-f]+$/i.test(want.source_message_id || "") ? want.source_message_id : "";
        var dryTarget = dryId ? document.querySelector('[data-legacy-message-id="' + dryId + '"]') : null;
        sendResponse({ ok: bentoGmailCanReact(dryTarget), retry: false, error: "" });
        return; // sync reply
      }
      var reactThread = hexToDecimal(want.thread_id || "");
      var reactParent = hexToDecimal(want.source_message_id || "");
      if (!reactThread || !reactParent) {
        sendResponse({ ok: false, retry: false, error: "no Gmail id to react to" });
        return; // sync reply
      }
      // Reading the conversation first teaches the page Gmail's own ids for mail Scott wrote (see nativeId), without
      // which Gmail knows no such message.
      readThread(want.thread_id, [want.source_message_id]).then(function (read) {
        if (!read.ok) return { status: 0, error: "couldn't read the conversation to react to it: " + read.error, unsent: true };
        return gm("react", { thread: reactThread, parent: reactParent, emoji: want.emoji, gmail_id: want.gmail_id,
          from: currentAccountAddress() });
      }).then(function (resp) {
        // No status: it may have reached Gmail all the same, unless it never left the page (a2926).
        sendResponse({ ok: resp.status === 200, retry: resp.status === 0, error: resp.error || "",
          maybe_sent: resp.status === 0 && !resp.unsent });
      }, function (err) {
        // A rejected send (network/transport failure, not an HTTP status) is retryable, like a status-0 reply
        // -- never drop it silently (gatehouse #135).
        sendResponse({ ok: false, retry: true, error: String(err) });
      });
      return true; // async response
    }
    if (message.type === "BENTO_BACKFILL_BODIES") {
      var bodies = Array.isArray(message.bodies) ? message.bodies : [];
      backfillBodies(bodies).then(function (r) {
        sendResponse({ bodies: r.bodies, attempted: r.attempted, rateLimited: r.rateLimited, misses: r.misses });
      });
      return true; // async response
    }
  });

  Bento.start("gmail", scrapeGmail, enrichGmail);
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    notReadyResults: bentoNotReadyResults,
    whoamiReply: bentoWhoamiReply,
    gmailUrlKey: bentoGmailUrlKey,
    gmailCanReact: bentoGmailCanReact,
    inboxCategories: bentoInboxCategories,
    groupActions: bentoGroupActions,
    confirmChange: bentoConfirmChange,
    gmailScrapeCounts: bentoGmailScrapeCounts,
    gmailCountOutcome: bentoGmailCountOutcome,
    bodyLanded: bentoBodyLanded,
    gmailSearchHash: bentoGmailSearchHash,
    pickControl: bentoPickControl,
    recipients: bentoRecipients,
    mailtoLink: bentoMailtoLink,
    sendProblem: bentoSendProblem,
    isCopy: bentoIsCopy,
    gmailWindowQuery: bentoGmailWindowQuery,
    gmailFolders: bentoGmailFolders,
    labelIds: bentoLabelIds,
    isReminder: bentoIsReminder,
    draftStep: bentoDraftStep,
    draftHtml: bentoDraftHtml,
    fitSource: bentoFitSource,
    sameText: bentoSameText,
    confirmMutate: bentoConfirmMutate,
    actionLabels: BENTO_ACTION_LABELS
  };
}
