/*
 * Bento unified inbox — plain JS, no framework, no build step.
 *
 * Security note: every value that originates from email (from_name,
 * from_address, subject, snippet, body_text, body_html, date, account, label
 * names/paths/colours, settings strings) is treated as hostile. We only ever
 * place it in the DOM via textContent (the el(...) helper) or as a value set on
 * a DOM *property* (never innerHTML, never raw into a style/CSS). body_html is
 * deliberately NOT rendered.
 *
 * A label's `color` came from Gmail and is attacker-influenced, so it is never
 * injected into the DOM or CSS raw: colourVariant() maps it to one of a fixed
 * allowlist of PatternFly label colour classes (by hue when it is a strict
 * #rrggbb, otherwise by hashing the label's path). See labelChipRow().
 *
 * Layout: a Gmail-style app built on PatternFly components. A left pane (Inbox,
 * then a nested label tree, then Drafts and Archive) and a compact thread list
 * sit side by side on wide screens; on narrow screens the pane collapses into a
 * slide-in drawer behind the masthead hamburger. Opening a thread, settings, or
 * the label picker takes over the screen on phone and becomes a sheet/modal on
 * desktop; overlays nest (the picker can open over the detail).
 */

// The source declarations (GET /api/sources), loaded once at startup (app-shell.js init) into this
// shared global so every control reads the plugin's capability table instead of testing a source name
// (spec 003 §3.7, S10/D1). A map source id -> descriptor; empty until init fills it, and left empty on a
// failed load so the helpers below fail closed. Tests set it through the exported ``_setSources``.
var BENTO_SOURCES = {};

// The tier and n/a reason a source declares for an action, read from the loaded declarations. The one
// lookup every control reads instead of naming a source (spec 003 §3.7, S10/D1): tier from
// ``capabilities[action]``, and the one-line "why" from ``reasons[action]`` only when that tier is n/a.
// An unknown source or action, or declarations that never loaded, -> {tier:"n/a", reason:""}, so a stray
// name and a failed fetch both fail closed. Pure; tests set BENTO_SOURCES via ``_setSources``.
function bentoCapability(source, action) {
  const descriptor = (BENTO_SOURCES || {})[source];
  const tier = (descriptor && descriptor.capabilities && descriptor.capabilities[action]) || "n/a";
  const reason = tier === "n/a" ? ((descriptor && descriptor.reasons && descriptor.reasons[action]) || "") : "";
  return { tier: tier, reason: reason };
}

// The source's declared reaction_set: "any" where it takes any single emoji (Gmail), so the web offers a
// free emoji input rather than a fixed quick set; "" otherwise (no any-emoji input declared). Read off the
// declaration, never a source name, so a stray name or a failed fetch falls to "" (gatehouse: Gmail react).
function bentoReactionSet(source) {
  const descriptor = (BENTO_SOURCES || {})[source];
  return (descriptor && descriptor.reaction_set) || "";
}

// --- Platform phrase search (a2871) -------------------------------------------
// When Scott searches an exact phrase, the stored-mail hits show at once (/api/threads?q=), and in
// parallel Bento asks every account whose SOURCE can search its own web history to run the same phrase
// and fold older hits in as each reports. The "which accounts" and "how it is labelled" decisions are
// descriptor-driven -- never a source name -- so a new searchable source lights up with no app change.

// The enabled, approved accounts whose source declares a web history search Bento can drive
// (``descriptor.search``). Pure; fails closed when the declarations never loaded (no descriptor ->
// not searchable), so an offline app simply submits no platform search and keeps stored-hit search.
function bentoSearchableAccounts(accounts, sources) {
  const map = sources || {};
  return (accounts || []).filter(function (a) {
    if (!a || !a.enabled || !a.address || !a.kind) return false;
    const descriptor = map[a.kind];
    return !!(descriptor && descriptor.search);
  });
}

// The chat sources that hold stored history but have NO web search for Bento to drive (Google Messages:
// its web app has no message search, Dolza 2 probe, a2943). For each such source with an enabled
// account, the search strip shows a plain, reassuring notice -- "<label> can't be searched on the web;
// showing stored messages" -- rather than asking the page and failing with "Couldn't search". Descriptor-
// driven: a chat source whose declaration says search is false, never a source name; one deduped entry per
// kind, in first-seen order. Fails closed when the declarations never loaded (no descriptor -> no notice).
function bentoNoWebSearchNotices(accounts, sources) {
  const map = sources || {};
  const seen = {};
  const out = [];
  (accounts || []).forEach(function (a) {
    if (!a || !a.enabled || !a.address || !a.kind) return;
    if (seen[a.kind]) return;
    const descriptor = map[a.kind];
    if (!descriptor || descriptor.search) return;   // no descriptor, or it has a web search -> no notice
    if (!bentoIsChatSource(a.kind)) return;          // only a stored-history chat source gets the notice
    seen[a.kind] = true;
    out.push({ kind: a.kind, label: descriptor.label || a.kind });
  });
  return out;
}

// The per-source "searching…" strip model from a /api/search/status payload: one row per SOURCE, its accounts folded
// together, in the order ``submitted`` first names each kind -- so one that never reports still has a row to settle.
// "running" while any account is queued, running or not in the payload; "done" once all are; "unasked" once one
// couldn't be searched (a2923), with the first such account's ``reason`` when it gave one (a2927); "unreachable" once
// the run is over without any of those -- ``atDeadline``, or the server called the phrase ``phraseDone`` while this
// source never reported (gatehouse r5111687205). ``found`` sums what every account reported, an unasked source's
// other accounts included. ``unchecked``, only when there are any, is the conversations the source lists as matches
// but Bento couldn't check, as {name, url, unread} (a2968).
function bentoSearchStripRows(submitted, statusPayload, sources, atDeadline, phraseDone) {
  const map = sources || {};
  const byAccount = {};
  (((statusPayload || {}).accounts) || []).forEach(function (s) {
    if (s && s.account) byAccount[s.account] = s;
  });
  const order = [];
  const groups = {};
  (submitted || []).forEach(function (a) {
    if (!a || !a.kind) return;
    if (!groups[a.kind]) { groups[a.kind] = []; order.push(a.kind); }
    groups[a.kind].push(a);
  });
  return order.map(function (kind) {
    const descriptor = map[kind] || {};
    let allDone = true;       // every account of this kind reported "done"
    let anyUnasked = false;   // some account came back "unasked" (never searched)
    let reason = "";          // why, as the worker reported it
    let anyRunning = false;   // some account still queued/running, or not yet in the payload
    let found = 0;
    let unchecked = [];
    groups[kind].forEach(function (a) {
      const st = byAccount[a.address];
      if (!st) { allDone = false; anyRunning = true; return; } // not yet reported -> still working
      found += (typeof st.found === "number" ? st.found : 0);
      unchecked = unchecked.concat(st.unchecked || []);
      if (st.state === "done") return;
      allDone = false;
      if (st.state === "unasked") { anyUnasked = true; reason = reason || st.reason || ""; }
      else anyRunning = true; // "queued" or "running"
    });
    const settled = atDeadline || phraseDone;
    // Running still wins while any account of the kind is queued/running (or unreported) and the run isn't
    // over. Otherwise: all done -> done; else an "unasked" account -> unasked, which we PREFER to
    // "unreachable" as the more specific, actionable reason ("its tab isn't open") over "couldn't reach".
    let state;
    if (anyRunning && !settled) state = "running";
    else if (allDone) state = "done";
    else if (anyUnasked) state = "unasked";
    else state = settled ? "unreachable" : "running";
    const row = { kind: kind, label: descriptor.label || kind, state: state, found: found };
    if (state === "unasked" && reason) row.reason = reason;
    if (unchecked.length) row.unchecked = unchecked;
    return row;
  });
}

// Drive one platform search to completion, DOM-free so tests can cover the loop with injected deps. It
// polls the status, re-fetches the stored threads each tick (so newly-ingested platform hits merge via
// /api/threads?q=), repaints the strip, and STOPS on ``status.done``, on the deadline, or the moment a
// newer search / clearSearch wins -- caught by ``currentSeq() !== seq`` so a stale loop never touches a
// fresh view. ``opts`` injects: query, submitted, sources, seq, currentSeq, getStatus, refreshThreads,
// renderStrip, sleep, now, intervalMs, deadlineMs, and runningMs: the longer deadline while the extension says it is
// running one, since a busy tab is asked again for minutes and only then reported (a2923). Returns once the loop settles.
async function bentoRunPlatformSearch(opts) {
  const start = opts.now();
  if (opts.currentSeq() !== opts.seq) return;
  // Paint the all-"searching" strip at once, BEFORE submitting and the first status poll, so the feedback is
  // there the moment he searches -- it must not wait on the submit POST. A submit slower than submitWaitMs
  // reproduces a flow-25 failure (strip missing, then the hit lost, see below); whether CI's own flow-25
  // failure was this is unconfirmed. The first status poll repaints the strip with per-source state.
  opts.renderStrip(bentoSearchStripRows(opts.submitted, null, opts.sources, false), { done: false, atDeadline: false });
  // Park a platform search per account. We race the submits against submitWaitMs so a stalled submit can't
  // hang the loop (gatehouse r5111536126), but we must NOT trust status.done until the submits have actually
  // landed: the server returns done:true for a phrase it has no accounts for yet, so a loop that polled
  // during a slow submit would see that empty-bucket "done", settle every row to unreachable and exit before
  // a single source reported -- the hit never merging. ``submitsSettled`` flips true when Promise.all settles
  // (however long that takes), and gates ``done`` below. A seq change while submitting abandons the search.
  let submitsSettled = !opts.submit;
  if (opts.submit) {
    const submits = Promise.all((opts.submitted || []).map(opts.submit));
    const markSettled = function () { submitsSettled = true; };
    submits.then(markSettled, markSettled); // settles the flag whenever the submits do, even after the race
    await Promise.race([submits, opts.sleep(opts.submitWaitMs)]);
    if (opts.currentSeq() !== opts.seq) return;
  }
  // Hits already folded into the list. We re-fetch /api/threads ONLY when this grows -- i.e. a source
  // reported new older hits -- not every tick. That keeps the merge to when there is something to merge,
  // so a phrase that turns up no platform hits fires no extra list fetch at all.
  let mergedFound = 0;
  while (true) {
    if (opts.currentSeq() !== opts.seq) return; // a newer search / clearSearch won -> abandon this loop
    let status = null;
    // Read "have the submits settled?" BEFORE the request, not after: a submit that settles WHILE this status
    // request is in flight can't vouch for a reply that reflects the server from before it landed -- that reply
    // is still the empty bucket with done:true, and trusting it would exit early in a narrow window.
    const settledBefore = submitsSettled;
    // A failed status REQUEST is not the same as a source that hasn't reported: warn so the strip settling to
    // "couldn't reach" can be told from the status endpoint being down, then poll on (gatehouse r5111441312).
    try { status = await opts.getStatus(opts.query); } catch (e) { console.warn("Bento: search status poll failed", e && e.name); status = null; }
    if (opts.currentSeq() !== opts.seq) return;
    const handedOut = ((status && status.accounts) || []).some(function (s) { return s.state === "running"; });
    const atDeadline = (opts.now() - start) >= ((handedOut && opts.runningMs) || opts.deadlineMs);
    // Don't trust status.done while a submit was still in flight when this status was asked: an empty bucket
    // reports done:true (above). Once the submits have settled, a still-missing account settles to unreachable
    // as before (r5111687205), and a submit that never settles still ends the loop at the deadline.
    const done = settledBefore && !!(status && status.done);
    const rows = bentoSearchStripRows(opts.submitted, status, opts.sources, atDeadline, done);
    const totalFound = rows.reduce(function (n, r) { return n + (r.found || 0); }, 0);
    if (totalFound > mergedFound) {
      // A source reported new older hits -> fold them in. refreshThreads resolves true only when the read
      // actually landed; advance mergedFound ONLY then, so a failed (or superseded) /api/threads read leaves
      // it pending and a later tick retries rather than marking it merged and losing the hit forever. The
      // retry runs even once the phrase is done -- the exit below waits for the merge -- bounded by the deadline.
      const merged = await opts.refreshThreads();
      if (opts.currentSeq() !== opts.seq) return;
      if (merged) mergedFound = totalFound;
    }
    opts.renderStrip(rows, { done: done, atDeadline: atDeadline });
    if (atDeadline) return;
    if (done && totalFound <= mergedFound) return; // done AND every reported hit is merged
    await opts.sleep(opts.intervalMs);
  }
}

// Whether the source carries WHO reacted, so the reader may name them on a reaction's hover/long-press.
// Read off the declaration, never a source name; a stray name or a failed fetch falls to false (a2875).
function bentoReactionReactors(source) {
  const descriptor = (BENTO_SOURCES || {})[source];
  return !!(descriptor && descriptor.reaction_reactors);
}

// Whether a typed value is one emoji, mirroring the server's is_single_emoji (emoji.py) so the free input
// rejects what the server would. A default-presentation emoji stands alone (✅, 😀, 🎉); a text-default
// symbol counts only when it carries VS16 (➡️, ☀️), so bare arrows and symbols (→, ☀) fail. The server
// is the final authority on the POST; this is the inline UX gate. The whole string must be ONE emoji cluster:
// the pattern is anchored at both ends so trailing text (😀hello) is refused even where Intl.Segmenter
// is unavailable, and the grapheme count (when Segmenter is present) rejects two clusters that each look emoji.
const BENTO_EMOJI_ATOM = "(?:\\p{Emoji_Presentation}|\\p{Extended_Pictographic}\\uFE0F)";
const BENTO_EMOJI_CLUSTER = new RegExp(
  "^" + BENTO_EMOJI_ATOM + "(?:[\\u{1F3FB}-\\u{1F3FF}]|\\u200D" + BENTO_EMOJI_ATOM + ")*$", "u",
); // one base, then optional skin-tone modifiers and ZWJ-joined parts (👍🏽, 👨‍👩‍👧), end to end
function bentoIsSingleEmoji(value) {
  if (typeof value !== "string") return false;
  const s = value.trim();
  if (!s) return false;
  if (typeof Intl !== "undefined" && Intl.Segmenter) {
    const graphemes = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s));
    if (graphemes.length !== 1) return false;
  }
  return BENTO_EMOJI_CLUSTER.test(s);
}

// Pure, DOM-free source/kind helpers at module scope (outside the IIFE), exported under the node
// guard so tests/js can cover them like the extension modules.
//
// A "chat" source is a conversation mirror (Slack, Google Messages, Facebook Messenger, LinkedIn), not mail:
// own-message detection by the 'self' sender, the Original tab by default, and the same vocabulary
// tags a message's `source` and an account's `kind`. The thread view itself is drawn the same email
// shape for every source (one sender header with a "to …" line, same layout, same toolbar); this
// predicate only decides the few things a chat mirror genuinely lacks (an email address, a subject).
function bentoIsChatSource(sourceOrKind) {
  return sourceOrKind === "slack" || sourceOrKind === "messages" || sourceOrKind === "messenger" || sourceOrKind === "linkedin";
}

// Whether what is done to a chat of this source in Bento goes out to the site too. Google Messages also has a dry run.
function bentoMirrorOn(source, settings) {
  const mirror = (settings || {})[source + "_mirror"];
  return !!(mirror && mirror.enabled) && !(source === "messages" && mirror.dry_run);
}

// The thread toolbar's delete control for a source. Only when the Messenger mirror is ON can Bento really
// delete the chat on Messenger (irreversible, via the extension), so only then does it read "Delete chat",
// use the "delete" verb, and ask an explicit confirm. Otherwise -- any other source, or Messenger with the
// mirror off -- Delete is Bento-local trash: reversible (the undo toast is enough), plain label, no confirm.
// Gating the scary confirm on the mirror keeps it honest: it never promises a Messenger delete Bento can't do.
// A text is never deleted in Google Messages: with its mirror on, Delete archives it there, and says so (a2789).
function bentoDeleteControl(sourceOrKind, mirrorOn, name) {
  if (sourceOrKind === "messages" && mirrorOn) {
    return { label: "Delete here, archive in Google Messages", verb: "trash", confirm: "" };
  }
  if (sourceOrKind === "messenger" && mirrorOn) {
    const who = name ? " with " + name : "";
    return { label: "Delete chat", verb: "delete", confirm: "Delete chat" + who + " in Messenger. This can't be undone." };
  }
  // LinkedIn's "Delete chat" is irreversible and has no mirror toggle, so it is always the real delete
  // (verb "delete") behind a confirm; the server refuses a LinkedIn delete unless that confirm armed it.
  if (sourceOrKind === "linkedin") {
    const who = name ? " with " + name : "";
    return { label: "Delete chat", verb: "delete", confirm: "Delete chat" + who + " in LinkedIn. This can't be undone." };
  }
  return { label: "Delete", verb: "trash", confirm: "" };
}

// What the "Moved to Trash" message adds when every conversation is a text that gets archived in Google Messages.
// Worded as still to come: it goes out once Undo has passed.
function bentoTrashNote(verb, threadIds, mirrorOn) {
  const texts = threadIds.every(function (id) { return id.startsWith("messages:"); });
  if (verb !== "trash" || !texts || !mirrorOn) return "";
  return "; archives " + (threadIds.length === 1 ? "it" : "them") + " in Google Messages";
}

// The runtime reason a spam report is greyed on a non-encrypted Messenger chat. This is a RUNTIME
// condition (it turns on the chat's own ``e2ee`` flag, not the source), so it cannot be a declared n/a
// reason -- the descriptor declares Messenger spam ``native``; only an e2ee chat can actually be reported
// (spec 003 §4.3). Held here as an allow-listed app string, keyed off the descriptor's spam_requires_e2ee.
const SPAM_E2EE_REASON = "Messenger only takes spam reports on encrypted chats";

// The thread toolbar's "Report spam" control for a source, driven by the declaration (spec 003 §4.3, S10/D2):
// a source whose spam tier is n/a is greyed with the plugin's own reason; a ``native`` source reports.
// Gmail reports straight through (no confirm). A source that only reports on an end-to-end-encrypted chat
// (Messenger, declared ``spam_requires_e2ee``) is greyed with the e2ee runtime reason off a plain chat, and
// live behind a confirm on an encrypted one. No source name is tested. Pure and DOM-free for tests.
function bentoReportSpamControl(source, e2ee, name) {
  const cap = bentoCapability(source, "spam");
  if (cap.tier === "n/a") return { active: false, reason: cap.reason };
  const descriptor = (BENTO_SOURCES || {})[source] || {};
  if (descriptor.spam_requires_e2ee) {
    if (!e2ee) return { active: false, reason: SPAM_E2EE_REASON };
    const who = name || "this chat";
    return { active: true, verb: "spam", confirm: "Report " + who + " as spam to Meta. This can't be undone." };
  }
  return { active: true, verb: "spam", confirm: "" }; // Gmail (and any mail source): a normal spam report
}

// The messenger.com URL for an open Messenger thread, or "" for any other source. The thread_id is
// "messenger:<cid>"; the link is /e2ee/t/<cid>/ for an encrypted chat (so Messenger opens it in the e2ee
// surface) and /t/<cid>/ otherwise. An encrypted chat in Messenger's archive shows only at /archived/t/<cid>/: its
// /e2ee/ address says "No chats selected" (a3048). Drives the toolbar's "Open in Messenger" (a2795 live-QE #4). Pure.
function bentoMessengerThreadUrl(thread) {
  if (!thread || thread.source !== "messenger") return "";
  var tid = String(thread.thread_id || "");
  var cid = tid.indexOf("messenger:") === 0 ? tid.slice("messenger:".length) : tid;
  if (!cid) return "";
  if (!thread.e2ee) return "https://www.messenger.com/t/" + cid + "/";
  return "https://www.messenger.com/" + (thread.archived ? "archived" : "e2ee") + "/t/" + cid + "/";
}

// The messages in a thread detail that genuinely belong to it, dropping any a stale/contaminated cache entry
// carried in from ANOTHER thread (a2795 phone bug: a thread's header showed its own title while the cards and
// subtitle came from other threads' messages that a pre-fix server had mis-grouped and the cache never dropped).
// Each message's true thread comes from its OWN id -- a Messenger id embeds its conversation id
// ("messenger:L<cid>" / "messenger:M<cid>_<suffix>", cid numeric), whose thread is "messenger:<cid>" -- or an
// explicit thread_id when the payload carries one (future-proof). Drops ONLY a message provably foreign; keeps
// one whose thread can't be derived, so Gmail/Slack are never filtered. Pure; returns a new array.
function bentoDetailOwnMessages(detail) {
  const msgs = detail && Array.isArray(detail.messages) ? detail.messages : [];
  const tid = detail && detail.thread_id != null ? String(detail.thread_id) : "";
  if (!tid) return msgs.slice();
  return msgs.filter(function (m) {
    if (!m) return false;
    if (m.thread_id) return String(m.thread_id) === tid;
    const mm = /^(messenger):[LM](\d+)/.exec(String(m.message_id || ""));
    return !mm || mm[1] + ":" + mm[2] === tid; // underivable (Gmail/Slack) -> trust the server grouping
  });
}

// The linkedin.com URL for an open LinkedIn thread, or "" for any other source. The thread_id is
// "linkedin:<cid>" where cid is exactly the /messaging/thread/<cid>/ URL fragment (the conversation urn's
// colon-free tail), so the link is a direct rebuild of it. Drives the toolbar's "Open in LinkedIn". Pure.
function bentoLinkedinThreadUrl(thread) {
  if (!thread || thread.source !== "linkedin") return "";
  var tid = String(thread.thread_id || "");
  var cid = tid.indexOf("linkedin:") === 0 ? tid.slice("linkedin:".length) : tid;
  if (!cid) return "";
  return "https://www.linkedin.com/messaging/thread/" + cid + "/";
}

// The tab show() should display when it (re)paints a thread's detail. A LIVE re-render of the thread already
// on screen -- a background delta repaints via renderThread, which runs show() again -- must keep whatever tab
// the reader chose; only a genuinely fresh open takes the account's default. Without this a delta landing mid-read
// snapped Original back to Summary (a2795 flow 1b). With no AI, Summary can't work, so Original is the only tab.
// `sameOpen` means "this paint is of the thread already rendered"; pure so the snap-back has node coverage.
function bentoViewTabForPaint(sameOpen, aiOn, currentTab, defaultTab) {
  if (!aiOn) return "original";
  return sameOpen ? currentTab : defaultTab;
}

// Whether a chat message's text is just the accessibility PLACEHOLDER a mirror invents for an attachment, e.g.
// "One image attached" / "3 photos attached". Matches only the image KINDS (image/photo/picture/gif/sticker/
// video), so a "rich content attachment" (link), "file"/"voice" placeholder, or a genuine caption is NOT a
// match. The thread view drops this line when it has the picture to show instead (a2795 media). Pure.
function bentoIsMediaPlaceholder(text) {
  return /^(a|an|one|\d+)\s+(image|images|photo|photos|picture|pictures|gif|gifs|sticker|stickers|video|videos)\s+attached$/i
    .test(String(text || "").trim());
}

// Which optimistic "pending" chat sends still need showing: the ones whose text has NOT yet turned up as a
// real harvested message in the thread. After Scott sends a Messenger/Slack reply Bento shows it at once as a
// pending bubble; once the extension harvests the real bubble (same body) the pending one is reconciled away
// (a2795 live-QE #1/#14). Matches on normalised body text, and only on a message no older than the send (give or
// take two minutes: Messenger's times carry no seconds), so a failed "ok" is not hidden by last week's "ok" (M19).
// Pure and DOM-free for tests.
function bentoPendingToShow(pending, serverMessages) {
  // Slack hands a message back with its links in angle brackets and its &, < and > escaped.
  function norm(s) {
    return String(s || "").replace(/<(https?:[^|>\s]+)(\|[^>]*)?>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&").replace(/\ufe0f/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  }
  const newest = Object.create(null); // body -> epoch seconds of its latest message; Infinity when undated
  (serverMessages || []).forEach(function (m) {
    const body = norm(m && m.body_text);
    if (!body) return;
    const at = Date.parse((m && m.timestamp) || "") / 1000;
    newest[body] = Math.max(newest[body] || 0, isNaN(at) ? Infinity : at);
  });
  return (pending || []).filter(function (p) {
    if (!p) return false;
    const at = newest[norm(p.body)];
    return at === undefined || (p.ts ? at < p.ts - 120 : false);
  });
}

// Wording shared by every failed send (text box, chat bubble, Drafts list, toast): one that may already have
// gone out reads "Check first", never "Not sent"/"Couldn't send", so Retry never looks safe (a2828). Pure.
function bentoSendTrouble(maybeSent, why) {
  const reason = String(why || "").replace(/; not sent$/, "").replace(/^(Not sent: )+/, "") || (maybeSent ? "it may already have been sent" : "");
  return (maybeSent ? "Check first" : "Not sent") + (reason ? ": " + reason : "");
}

// The failed chat replies to put back in a thread after a reload, which forgets the page's own pending bubbles:
// each draft for this thread that came back with a reason, oldest first, skipping any id this page already
// handled (``known``). Returns pending entries; ``maybeSent`` rides along so a restored bubble warns and its
// Retry confirms like a live failure (a2828). Pure (a2795 M19).
function bentoFailedSends(drafts, threadId, known) {
  return (drafts || []).filter(function (d) {
    return d && (d.source === "messenger" || d.source === "linkedin") && d.kind === "reply"
      && d.thread_id === threadId && d.state === "draft"
      && d.result && (d.body || "").trim() && !known.has(d.id);
  }).map(function (d) {
    return { id: "pending:draft-" + d.id, draftId: d.id, body: d.body, failed: true, why: d.result,
      maybeSent: !!d.maybe_sent, ts: Date.parse(d.updated_at) / 1000 || 0 };
  }).sort(function (a, b) { return a.ts - b.ts; });
}

// The tiles for what a Messenger message carries besides text (a video, voice clip, file, call or shared link), as
// [{kind, label, detail, url, thumb}]. ``threadUrl`` is the conversation on messenger.com, where everything but
// a shared link opens, and a file Bento has its own copy of (a2936). A message stored before its media was kept is read
// from its "One video attached" line. Pure (a2795 media).
function bentoMediaTiles(m, threadUrl) {
  if (!m || m.source !== "messenger") return [];
  let media = m.media || [];
  if (!media.length) {
    const found = /^(?:an?|one|\d+)\s+(video|audio file|voice message|file|rich content attachment)s?\s+attached(?:, named\s[\s\S]+)?$/i
      .exec(String(m.body_text || "").trim());
    const kinds = { video: "video", "audio file": "audio", "voice message": "audio", file: "file" };
    if (found) media = [{ kind: kinds[found[1].toLowerCase()] || "link" }];
  }
  const labels = { video: "Video", audio: "Voice message", file: "File", link: "Shared content", call: "Call" };
  const photo = (m.photos || [])[0];
  const name = /\sattached, named\s+([\s\S]+)$/i.exec(String(m.body_text || "").trim());
  const files = (m.files || []).map(function (f) {
    return { kind: "file", label: f.name, detail: !f.url ? "Open in Messenger" : /\.pdf$/i.test(f.name) ? "Open" : "Download",
      url: f.url || threadUrl || "", thumb: "" };
  });
  return files.concat(media.filter(function (x) {
    return x && labels[x.kind] && !(x.kind === "file" && files.length);
  }).map(function (x) {
    let host = "";
    try {
      const u = new URL(x.url || "");
      if (/^https?:$/.test(u.protocol)) host = u.hostname.replace(/^www\./, "");
    } catch (e) { void e; }
    return {
      kind: x.kind,
      label: ((x.kind === "call" || x.kind === "file" || (x.kind === "link" && host)) && x.title)
        || (x.kind === "file" && name && name[1]) || labels[x.kind],
      detail: host || "Open in Messenger",
      url: host ? x.url : threadUrl || "",
      thumb: (x.kind === "video" || x.kind === "link") && photo && photo.url ? photo.url : "",
    };
  }));
}

// A LinkedIn message without the "[Photo]" lines that stand for its pictures, which are drawn instead, nor the
// "[File: plan.pdf]" ones for the files listed under it, as {message, missing}: ``missing`` is how many of the pictures
// Bento has no copy of. A Google Messages file has such a line too. Any other message comes back as it is. Pure (a2913,
// a2924, a2982).
function bentoPhotoLines(m) {
  const lines = String((m && m.body_text) || "").split("\n");
  const listed = m && m.files && m.files.length;
  const unfiled = lines.filter(function (line) { return !listed || !/^\[File(: .*)?\]$/.test(line.trim()); });
  const words = unfiled.filter(function (line) { return line.trim() !== "[Photo]"; });
  const named = unfiled.length - words.length;
  if (m && m.source === "messages" && unfiled.length < lines.length) {
    const said = unfiled.join("\n").trim();
    return { message: Object.assign({}, m, { body_text: said, snippet: said }), missing: 0 };
  }
  if (!m || m.source !== "linkedin" || words.length === lines.length) return { message: m, missing: 0 };
  const text = words.join("\n").trim();
  return { message: Object.assign({}, m, { body_text: text, snippet: text }), missing: Math.max(0, named - (m.photos || []).length) };
}

// Whether a message's text is only the line Messenger writes for an attachment, which its tile replaces.
function bentoIsAttachmentLine(text) {
  return /^(an?|one|\d+)\s+[a-z ]+\s+attached(, named\s[\s\S]+)?$/i.test(String(text || "").trim());
}

// The aggregate count on a reaction entry, defaulting to 1 for a missing or malformed value. Mirrors the
// store's _reaction_count so the optimistic UI and the stored aggregate stay in lockstep (a2795 C02).
function bentoReactionCount(entry) {
  const n = parseInt(entry && entry.count, 10);
  return n > 0 ? n : 1;
}

// Whether two emoji are the same one: a site may write ❤ with or without the mark (U+FE0F) that asks for colour. Pure.
function bentoSameEmoji(a, b) {
  return String(a || "").replace(/\ufe0f/g, "") === String(b || "").replace(/\ufe0f/g, "");
}

// Add Scott's just-picked reaction to a message's reactions list optimistically, mirroring the store's
// apply_own_reaction: mark that emoji his own (count 1 when new, bumped when it was only others'), AND --
// since Messenger allows one reaction per person per message -- drop his ``mine`` off any OTHER emoji and
// decrement it, so the new reaction REPLACES the old one rather than piling up (a2795 C02). The harvested
// bubble reconciles it on the next refresh. Pure; returns a new list, never mutating the input.
// ``replaceable`` lists the emoji that give way, for Slack and LinkedIn: one he put on there that Bento can't pick
// stays. Without it they all do.
function bentoAddReaction(reactions, emoji, replaceable) {
  const list = Array.isArray(reactions) ? reactions : [];
  if (!emoji) return list.slice();
  const out = [];
  let found = false;
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (!r || !r.emoji) { if (r) out.push(r); continue; }
    const entry = Object.assign({}, r);
    const count = bentoReactionCount(entry);
    if (bentoSameEmoji(entry.emoji, emoji)) {
      found = true;
      if (!entry.mine) { entry.count = count + 1; entry.mine = true; }
      out.push(entry);
    } else if (entry.mine && (!replaceable || replaceable.some(function (e) { return bentoSameEmoji(e, entry.emoji); }))) {
      delete entry.mine;
      if (count - 1 <= 0) continue; // he was the only one on it -> drop the pill
      entry.count = count - 1;
      out.push(entry);
    } else {
      out.push(entry);
    }
  }
  if (!found) out.push({ emoji: emoji, count: 1, mine: true });
  return out;
}

// Drop Scott's just-un-picked reaction from a message's reactions list optimistically, mirroring the store's
// apply_own_reaction removal: decrement that emoji and drop his ``mine``, keeping the pill when others also
// reacted and dropping it only when he was the last. Unknown emoji -> unchanged. A failed removal POST rolls
// it back (batch 10). Pure; returns a new list, never mutating the input.
function bentoRemoveReaction(reactions, emoji) {
  const list = Array.isArray(reactions) ? reactions : [];
  if (!emoji) return list.slice();
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (!r) continue;
    if (bentoSameEmoji(r.emoji, emoji)) {
      const count = bentoReactionCount(r);
      if (count - 1 <= 0) continue; // only one -> drop the pill
      const entry = Object.assign({}, r);
      entry.count = count - 1;
      delete entry.mine;
      out.push(entry);
    } else {
      out.push(r);
    }
  }
  return out;
}

// The address that opens a Slack conversation in the browser, or "" for any other source. Slack's own message links
// (/archives/) stop at a page that tries to launch the desktop app, so this is the web client's: the workspace and
// the conversation, and for a channel thread the thread beside it, as the extension opens one to reply. The
// conversation is the thread id for a DM or group DM; for a channel thread that is its first message, and the channel
// is in the message's link. A conversation stored before its workspace was known keeps the link. Pure.
function bentoSlackThreadUrl(thread) {
  if (!thread || thread.source !== "slack") return "";
  const link = (thread.messages || []).map(function (m) { return (m && m.permalink) || ""; }).find(Boolean) || "";
  const id = String(thread.thread_id || "").replace(/^slack:/, "");
  const inThread = /^\d+\.\d+$/.test(id);
  const conv = inThread ? (/\/archives\/([A-Z0-9]+)/.exec(link) || [])[1] : /^[A-Z0-9]+$/.test(id) ? id : "";
  if (!conv || !/^[TE][A-Z0-9]+$/.test(thread.account || "")) return link;
  return "https://app.slack.com/client/" + thread.account + "/" + conv + (inThread ? "/thread/" + conv + "-" + id : "");
}

// What a conversation says of the actions its site hasn't taken yet (``held``, from /api/actions/failures): one line
// each, naming the service by ``label``. "" for its reason means nobody has come for it, so no tab is open. The same
// change waiting twice, one being tried and a newer one behind it, is one line, with the reason if either has one
// (a3023). Pure.
const BENTO_HELD_WORDS = { archive: "archiving this", unarchive: "moving this back to the inbox", trash: "deleting this",
  delete: "deleting this", spam: "reporting this", read: "marking this read", unread: "marking this unread",
  mute: "muting this", unmute: "unmuting this", star: "starring this", unstar: "unstarring this",
  relabel: "changing its labels", delabel: "changing its labels", snooze: "snoozing this", unsnooze: "waking this" };
function bentoHeldLines(held, threadId, label) {
  const reasons = new Map(); // what waits -> why, in the order they were asked for
  (held || []).filter(function (a) { return a && a.thread_id === threadId; }).forEach(function (a) {
    const what = a.action === "react" ? "your " + a.emoji + " reaction" : BENTO_HELD_WORDS[a.action] || "a change";
    reasons.set(what, reasons.get(what) || String(a.reason || "").replace(/^waiting: /, "").replace(/\.$/, ""));
  });
  return Array.from(reasons, function (entry) {
    const why = entry[1] || "Open " + label + " in Chrome and it goes out";
    return "Waiting for " + label + ": " + entry[0] + ". " + why.charAt(0).toUpperCase() + why.slice(1) + ".";
  });
}

// Whether Scott himself reacted with ``emoji`` on a message -- true ONLY when that emoji's entry carries the
// own-reaction ``mine`` flag the store stamps, NOT merely because an aggregate pill for it exists. Clicking a
// scraped aggregate reaction (someone else's) must ADD his, never queue a removal of a shared pill; only his
// own reaction toggles off (gatehouse r5089059478). Pure; the extension still re-checks Messenger's own
// checked state before it clicks, so this is the optimistic guess.
function bentoReactionIsMine(reactions, emoji) {
  if (!emoji || !Array.isArray(reactions)) return false;
  return reactions.some(function (r) { return r && bentoSameEmoji(r.emoji, emoji) && r.mine; });
}

// Why Bento can't do ``control`` ("reply" or "react") on this message, or "" when it can or its source has no
// such thing. Until a conversation's history is collected its latest text is only the list's preview (an "L"
// id), which isn't a bubble Google Messages can react to or quote. The reader greys the control and shows
// this, so a control that can't work says why instead of vanishing or swallowing the click. ``sms``: the text
// went as plain SMS, which Google Messages can react to but not quote.
function bentoControlReason(source, control, messageId, sms) {
  if (source === "linkedin") {
    // A real LinkedIn bubble can be replied to and reacted to; only the list-PREVIEW row (a "linkedin:L" id,
    // not yet a harvested bubble) can't, so it alone is greyed with a "why" (like Google Messages below).
    if ((control !== "reply" && control !== "react") || !/^linkedin:L/.test(messageId || "")) return "";
    return control === "reply" ? "Bento has only a preview of this message so far; use the box below"
      : "Bento has only a preview of this message so far";
  }
  if (source !== "messages") return "";
  if (sms && control === "reply") return "A plain SMS text can't be quoted; use the box below";
  if (/^messages:M.*_~get_/.test(messageId || "")) return "This picture message isn't downloaded yet; open Google Messages to get it";
  if (!/^messages:(L|M.*_~line_)/.test(messageId || "")) return ""; // "_~line_": such a line kept after a newer one (a2946)
  return control === "reply" ? "Bento has only a preview of this text so far; use the box below"
    : "Bento has only a preview of this text so far";
}

// Why the source-health recovery policy forbids a control, or "" when it is allowed. Mirrors the
// server's _control_refusal EXACTLY (spec 003 §3.6) so the Settings panel greys the same controls the
// server would 409: descriptor-driven, never a source name. `read_now`/`reattach` are always allowed;
// `wake`/`close_duplicates`/`open_tab` each read a recovery field, and `open_tab` also needs a learned URL.
function bentoSourceControlReason(action, descriptor, urlKey) {
  const rec = (descriptor && descriptor.recovery) || {};
  const label = (descriptor && descriptor.label) || "This source";
  if (action === "open_tab" && !urlKey) return "this account is still learning its URL";
  if (action === "wake" && rec.wake_tries === 0) return label + " tabs are never reloaded";
  if (action === "close_duplicates" && rec.reattach_only) return label + " must never have a second tab";
  if (action === "open_tab" && !rec.open_tab) return label + " is never opened by Bento";
  return "";
}

// A health row's open state in plain words, or "" when there is nothing to say. `open_cap` is the
// descriptor's auto-open cap, so "attempt N of M" reads from the declaration, not a literal.
function bentoOpenStateLabel(openState, openAttempts, openCap) {
  if (openState !== "gave_up" && openState !== "waiting") return "";
  const attempt = openCap ? " (attempt " + (openAttempts || 0) + " of " + openCap + ")" : "";
  return (openState === "gave_up" ? "gave up, click to open" : "waiting to open") + attempt;
}

// A friendly "last synced" time: "1:47 PM" for today, "Dec 5, 1:47 PM" otherwise, "" when empty/unparseable.
function bentoSyncedLabel(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const time = d.toLocaleString(undefined, { hour: "numeric", minute: "2-digit" });
  if (sameDay) return time;
  const date = d.toLocaleString(undefined, { month: "short", day: "numeric" });
  return date + ", " + time;
}

// One account's whole live status, pure and DOM-free so it is unit-tested directly. Given the account, its
// health row (or null) and its /api/sources descriptor, returns { tone, line, fix } where:
//   tone: "ok" | "warn" | "error" | "idle"  (drives the coloured dot)
//   line: the ONE plain status line (no jargon, no raw tab/sign-in codes)
//   fix:  { action, label } for the single contextual button, or null when nothing is wrong OR the only
//         applicable control is one this source forbids (bentoSourceControlReason non-empty → hide it).
function bentoAccountStatus(account, healthRow, descriptor) {
  const nullRow = !healthRow;
  const h = healthRow || { tab_state: "absent", signed_in: "", url_key: (account && account.url) || "" };
  const urlKey = h.url_key || (account && account.url) || "";
  const synced = bentoSyncedLabel(h.last_read_at);
  const working = "Working" + (synced ? ", last synced " + synced : "");

  // Each branch's fix is hidden when the source forbids its control: bentoSourceControlReason mirrors the
  // server's _control_refusal, so the only button shown is one that can actually run.

  // 1. No tab open.
  if (h.tab_state === "absent" || h.tab_state === "closed" || h.tab_state === "refused" || h.tab_state === "" || h.tab_state == null) {
    const label = "Open " + bentoAccountKindLabel(account && (account.kind || account.driver));
    const allowed = bentoSourceControlReason("open_tab", descriptor, urlKey) === "";
    return { tone: nullRow ? "idle" : "error", line: "No tab open",
      fix: allowed ? { action: "open_tab", label: label } : null };
  }
  // 2. Signed in as another account.
  if (h.signed_in === "other") {
    const allowed = bentoSourceControlReason("open_tab", descriptor, urlKey) === "";
    return { tone: "error", line: "Signed in as another account",
      fix: allowed ? { action: "open_tab", label: "Switch account" } : null };
  }
  // 3. Signed out.
  if (h.signed_in === "no") {
    const allowed = bentoSourceControlReason("open_tab", descriptor, urlKey) === "";
    return { tone: "error", line: "Signed out",
      fix: allowed ? { action: "open_tab", label: "Sign in" } : null };
  }
  // 4. Tab asleep: wake, or reattach when wake is forbidden (reattach is always allowed).
  if (h.tab_state === "asleep" || h.tab_state === "frozen" || h.tab_state === "silent") {
    const action = bentoSourceControlReason("wake", descriptor, urlKey) === "" ? "wake" : "reattach";
    return { tone: "warn", line: "Tab asleep", fix: { action: action, label: "Wake the tab" } };
  }
  // 5. Duplicates (otherwise healthy).
  if ((h.duplicates || 0) > 0) {
    const allowed = bentoSourceControlReason("close_duplicates", descriptor, urlKey) === "";
    return { tone: "warn", line: working,
      fix: allowed ? { action: "close_duplicates", label: "Close the extra tab" } : null };
  }
  // 6. Healthy / awake.
  return { tone: h.quiet ? "warn" : "ok", line: working, fix: null };
}

// The settings key for a source's per-driver mirror toggle, or "" when it has none. A toggle renders
// only when the descriptor declares BOTH a mirror_setting and mirrored actions (Google Messages,
// Messenger today): Gmail has a mirror_setting but no mirror_actions (its own @-label block), and
// Slack/LinkedIn declare no mirror_setting. Descriptor-driven, never a source name (spec 003, D2).
function bentoMirrorToggleSetting(descriptor) {
  if (!descriptor || !descriptor.mirror_setting) return "";
  return (descriptor.mirror_actions || []).length ? descriptor.mirror_setting : "";
}

// The three-state {enabled, dry_run} mirror config for an Off/Dry run/On selection, and the inverse.
// Shared by every native-mirror toggle so the mapping lives once (Gmail, Messages, Messenger).
function bentoMirrorTristate(value) {
  if (value === "off") return { enabled: false, dry_run: true };
  if (value === "on") return { enabled: true, dry_run: false };
  return { enabled: true, dry_run: true };
}
function bentoMirrorSelection(cfg) {
  const m = cfg || {};
  return !m.enabled ? "off" : (m.dry_run === false ? "on" : "dry");
}

// The human label for an account kind, shown in Settings and the connectors list.
function bentoAccountKindLabel(kind) {
  if (kind === "slack") return "Slack";
  if (kind === "messages") return "Messages";
  if (kind === "messenger") return "Messenger";
  if (kind === "linkedin") return "LinkedIn";
  return "Gmail";
}

// The uppercase initial for Scott's OWN message avatars, by the self_avatar setting. `source` is
// "name" (his name from his sent-Gmail identity -- NOT an account display_name, which is an account
// label like "Personal Gmail"; the default, so his name -> "S"), "username" (from the account address's
// local part), or "manual" (the typed `letter`). A blank manual letter falls back to the name. `identityName`
// and `address` are his identity (see Store.self_identity). Returns a single uppercase character ("?"
// when nothing usable is given). Pure and DOM-free so tests can cover it.
function bentoSelfInitial(source, letter, identityName, address) {
  if (source === "manual") {
    const typed = String(letter == null ? "" : letter).trim();
    if (typed) return typed.charAt(0).toUpperCase();
    // blank manual letter -> fall back to the name
  }
  const addr = String(address == null ? "" : address).trim();
  const name = String(identityName == null ? "" : identityName).trim();
  const basis = source === "username"
    ? (addr.split("@")[0] || addr)
    : (name || addr.split("@")[0] || addr);
  return (basis.replace(/^[^A-Za-z0-9]+/, "").charAt(0) || "?").toUpperCase();
}

// A phone number in E.164 form ("+13305550123"), or "" when ``typed`` isn't a whole one: words, a short code, an
// extension, or a number with no country code that isn't North American. extension/chrome/messages-content.js has the
// same function for the numbers Google shows; tests/js/phone-numbers.json holds both to the same answers (a2911).
function bentoPhoneE164(typed) {
  const shown = String(typed || "").replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .replace(/[\u2010-\u2015\u2212]/g, "-").trim();
  if (!/^\+?[\d\s().-]+$/.test(shown)) return "";
  let digits = shown.replace(/\D/g, "");
  if (shown[0] !== "+") {
    if (digits.length === 10) digits = "1" + digits;
    if (digits[0] !== "1") return "";
  }
  return /^(1[2-9]\d{2}[2-9]\d{6}|[2-9]\d{7,14})$/.test(digits) ? "+" + digits : "";
}

// Whether a draft's thread id stands for a conversation still to be started ("messages:new:13305550123").
function bentoIsNewChat(threadId) {
  return /^[a-z]+:new:/.test(threadId || "");
}

// The conversation a typed phone number goes to (``source`` takes them: picker_new_from_number): the one Bento knows
// under that number, else the one the service opens for it, as {thread_id, isNew}. An {error} when more than one
// carries it. Null when ``typed`` isn't a whole number. ``isNew`` is false for one of ``texted``, the numbers Bento has
// texted before: that conversation exists, though the service may list it under a name (a3023).
function bentoNumberTarget(typed, recipients, source, texted) {
  const number = bentoPhoneE164(typed);
  if (!number) return null;
  const known = (recipients || []).filter(function (r) { return bentoPhoneE164(r && r.name) === number; });
  if (!known.length) return { thread_id: source + ":new:" + number.slice(1), isNew: (texted || []).indexOf(number) === -1 };
  if (known.length === 1 && known[0].thread_id) return { thread_id: known[0].thread_id };
  return { error: "More than one conversation has that number. Open the right one and write there." };
}

// What the Send button says: who a picked message goes to, when ``target`` names them, and whether that may start a new
// conversation: Bento can't tell a number whose conversation the service lists under a name (a3023). A draft that may already have gone out (``maybeSent``) warns that pressing sends it again (a2828).
function bentoSendLabel(target, maybeSent) {
  const notes = [];
  if (target && target.isNew) notes.push("new conversation if there isn't one");
  if (maybeSent) notes.push("may arrive twice");
  return (maybeSent ? "Send again" : "Send") + (target ? " to " + target.to : "") +
    (notes.length ? " (" + notes.join(", ") + ")" : "");
}

// Who a To line names, where a person counts only once picked from the service's people search (LinkedIn, Slack): its names in
// order, each {name, person}, ``person`` the pick {name, thread_id} or null. Names are separated by commas, and a picked
// one may hold commas itself ("Dee Dunn, MBA"). Two picks of one name, with that name there once: nobody can tell which
// is meant, so neither counts. Pure, DOM-free.
function bentoPeopleIn(to, picked) {
  const text = String(to || "");
  const same = function (a, b) { return a.toLowerCase() === b.toLowerCase(); };
  const unused = (picked || []).slice().sort(function (a, b) { return b.name.length - a.name.length; });
  const parts = [];
  let at = 0;
  for (;;) {
    while (at < text.length && /[\s,]/.test(text[at])) at += 1;
    if (at >= text.length) break;
    const i = unused.findIndex(function (p) {
      return same(text.slice(at, at + p.name.length), p.name) && /^\s*(,|$)/.test(text.slice(at + p.name.length));
    });
    const comma = text.indexOf(",", at);
    const end = i >= 0 ? at + unused[i].name.length : comma < 0 ? text.length : comma;
    parts.push({ name: text.slice(at, end).trim(), person: i >= 0 ? unused.splice(i, 1)[0] : null });
    at = end;
  }
  parts.forEach(function (part) {
    if (unused.some(function (p) { return same(p.name, part.name); })) part.person = null;
  });
  return parts;
}

// The thread id of a new message to the people picked: "linkedin:new:<id>", or for a group "linkedin:new:<id>,<id>".
function bentoNewThreadId(people) {
  return people.map(function (p, i) { return i ? p.thread_id.split(":new:")[1] : p.thread_id; }).join(",");
}

// Resolve a picker compose's To name to the conversation it must go INTO, for any source whose new message
// is picked rather than typed (``requires_picker``, spec 003 §4.3, S10/D3). A name resolves when exactly one
// known conversation carries it: returns that thread_id. Otherwise, a source whose service can start a brand
// new chat from a typed name (``allowNew`` = descriptor.picker_new_from_search, Messenger) sends an empty
// thread_id and the extension runs the service's own New-message search; every other picker source (Google
// Messages, or LinkedIn and Slack until a person is picked) is refused with a "why" and the editor stays open, since a name there is not an
// identity (no match) or is shared across people (a collapsed entry with no thread_id). ``numbers`` names the source
// when it also takes a typed phone number (picker_new_from_number, a2911), and ``texted`` is for bentoNumberTarget. Pure, DOM-free.
function bentoPickerTarget(name, recipients, allowNew, picked, numbers, texted) {
  const want = String(name || "").trim().toLowerCase();
  // An empty To never enables Send, not even on a search picker: there is nobody to start a chat with yet.
  if (!want) return { error: "Type who you want to message." };
  // Where the search must be answered with a pick (``allowNew`` "pick", LinkedIn and Slack, a2869), ``picked`` is everyone Scott
  // chose, each {name, thread_id}. They count only while To names them and nobody else, and then beat a known
  // conversation of the same name, since he pointed at those people. Several make a group (a2937).
  const named = allowNew === "pick" ? bentoPeopleIn(name, picked) : [];
  const missing = named.find(function (part) { return !part.person; });
  if (named.length && !missing) return { thread_id: bentoNewThreadId(named.map(function (part) { return part.person; })) };
  // One pass, stopping at the second match: the compose calls this on every keystroke, so don't allocate a
  // filtered array or keep scanning once a name is already ambiguous.
  const list = recipients || [];
  let one = null;
  let count = 0;
  for (let i = 0; i < list.length && count < 2; i++) {
    if (String(list[i] && list[i].name || "").toLowerCase() === want) { one = list[i]; count += 1; }
  }
  if (count !== 1) one = null;
  // Nobody of that name: what else a conversation goes by, which is how he may type himself ("me", a3023).
  if (!count) {
    one = list.find(function (r) {
      return ((r && r.aliases) || []).some(function (alias) { return String(alias).toLowerCase() === want; });
    });
  }
  if (one && one.thread_id) return { thread_id: one.thread_id };
  const byNumber = numbers && !count ? bentoNumberTarget(name, recipients, numbers, texted) : null;
  if (byNumber) return byNumber;
  if (allowNew === "pick") {
    return { error: count ? "More than one conversation has that name. Find them below and pick one."
      : named.length > 1 ? "Find " + missing.name + " below and pick them." : "Find this person below and pick them." };
  }
  if (allowNew) return { thread_id: "" }; // a typed new name: the service's own New-message search finds them
  if (!count && numbers) {
    return { error: /[a-z]/i.test(want) ? "Pick someone you already have a conversation with, or type a full phone number."
      : "That isn't a full phone number. Include the area code, or + and the country code outside the US and Canada." };
  }
  if (!count) return { error: "Pick someone you already have a conversation with." };
  return { error: "More than one conversation has that name. Open the right one and write there." };
}

// The avatar initial's text colour for a #rrggbb background, picked so it stays readable: compare the
// WCAG contrast of near-black vs white text against the background and take the higher. A white account
// colour (Messenger) thus gets dark text instead of the old invisible white-on-white. A non-hex
// background returns white (the per-sender hues are all dark enough). Pure and DOM-free so tests can
// cover it.
function bentoAvatarTextColor(bg) {
  const hex = typeof bg === "string" ? bg.trim() : "";
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return "#fff";
  function lum(h) {
    const chans = [h.slice(1, 3), h.slice(3, 5), h.slice(5, 7)].map(function (p) {
      const c = parseInt(p, 16) / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * chans[0] + 0.7152 * chans[1] + 0.0722 * chans[2];
  }
  const L = lum(hex);
  const contrastWhite = 1.05 / (L + 0.05);
  const contrastDark = (L + 0.05) / (lum("#1f1f1f") + 0.05);
  return contrastDark > contrastWhite ? "#1f1f1f" : "#fff";
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    isChatSource: bentoIsChatSource,
    capability: bentoCapability,
    reactionSet: bentoReactionSet,
    reactionReactors: bentoReactionReactors,
    isSingleEmoji: bentoIsSingleEmoji,
    searchableAccounts: bentoSearchableAccounts,
    noWebSearchNotices: bentoNoWebSearchNotices,
    searchStripRows: bentoSearchStripRows,
    runPlatformSearch: bentoRunPlatformSearch,
    // Tests load the declarations by hand (there is no app-shell fetch under node).
    _setSources: function (map) { BENTO_SOURCES = map || {}; },
    controlReason: bentoControlReason,
    sourceControlReason: bentoSourceControlReason,
    openStateLabel: bentoOpenStateLabel,
    accountStatus: bentoAccountStatus,
    syncedLabel: bentoSyncedLabel,
    mirrorToggleSetting: bentoMirrorToggleSetting,
    mirrorTristate: bentoMirrorTristate,
    mirrorSelection: bentoMirrorSelection,
    accountKindLabel: bentoAccountKindLabel,
    deleteControl: bentoDeleteControl,
    mirrorOn: bentoMirrorOn,
    trashNote: bentoTrashNote,
    reportSpamControl: bentoReportSpamControl,
    messengerThreadUrl: bentoMessengerThreadUrl,
    detailOwnMessages: bentoDetailOwnMessages,
    linkedinThreadUrl: bentoLinkedinThreadUrl,
    pickerTarget: bentoPickerTarget,
    peopleIn: bentoPeopleIn,
    phoneE164: bentoPhoneE164,
    sendLabel: bentoSendLabel,
    isNewChat: bentoIsNewChat,
    viewTabForPaint: bentoViewTabForPaint,
    isMediaPlaceholder: bentoIsMediaPlaceholder,
    pendingToShow: bentoPendingToShow,
    sendTrouble: bentoSendTrouble,
    failedSends: bentoFailedSends,
    mediaTiles: bentoMediaTiles,
    photoLines: bentoPhotoLines,
    isAttachmentLine: bentoIsAttachmentLine,
    addReaction: bentoAddReaction,
    heldLines: bentoHeldLines,
    slackThreadUrl: bentoSlackThreadUrl,
    removeReaction: bentoRemoveReaction,
    reactionIsMine: bentoReactionIsMine,
    selfInitial: bentoSelfInitial,
    avatarTextColor: bentoAvatarTextColor,
  };
}
