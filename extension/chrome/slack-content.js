// slack-content.js — Bento Slack scraper (https://app.slack.com/*).
//
// Loads after common.js in the same world and registers a "slack" source.
// Reads the open conversation's rendered messages from the DOM; sends nothing
// but message fields, never cookies or tokens.

// The recipient ("to") line for a message in the open Slack conversation, as the DOM scrape sees it.
// A DM with YOURSELF (a note-to-self) has no other party: Slack titles that conversation with your OWN
// name and appends "(you)". Scott's own line in it is addressed to himself, so its recipient is "me" --
// the one signal the server (is_self_addressed) reads to keep a note-to-self in the inbox and resurface
// it unread (the QE/QA path, the same signal slack-api.js's toLineFor emits for the API paths). Returns
// "me" for a self-DM, else "": a DM with someone else is titled with THAT person, so it never matches
// and keeps today's behaviour (the server backfills its "to" line from resolved members). Pure and
// exported for node:test, because the live DOM scrape path has no other way to be checked.
function bentoSlackSelfDmTo(convType, channelName, selfName) {
  if (convType !== "dm") return "";
  var raw = String(channelName || "").trim();
  if (/\(you\)\s*$/i.test(raw)) return "me"; // Slack's explicit self-marker, independent of the name read
  var me = String(selfName || "").trim();
  return me && raw === me ? "me" : "";
}

// The account URL this Slack tab reduces to -- the workspace (/client/<T…>), carrying no channel or
// thread below it (constitution P1, P2). It is the url_key the worker matches a tab to an account by,
// and the account_url the server learns ONCE (spec 003 §3.5). So it returns "" until a workspace id is
// in the path: Slack's loading shell and any non-/client URL have no workspace, and learning the bare
// host there would stick and block the real workspace URL from ever being learned. Pure, exported for
// node:test. (The worker's drivers.js bentoSlackAccountUrl keeps the host as a tab-grouping fallback;
// this one is stricter because a learned-once URL must actually name the workspace.)
function bentoSlackUrlKey(href) {
  var m = /^(https?:\/\/[^/]+)(\/client\/[A-Za-z0-9]+)/.exec(href || "");
  return m ? m[1] + m[2] + "/" : "";
}

// The reply guard, pure so it can be unit-tested without a DOM. ``want`` is the draft's slack_channel:
// a channel-thread ROOT TS ("1735241234.001200") or a CONVERSATION ID (C…/D…/G…). Returns an error
// string when the open page does NOT match the draft -- so the caller keeps the draft rather than
// posting into the wrong place -- or "" when it is safe to proceed. A ts must equal the open
// thread-pane root ts; an id must equal the open conversation id. An empty ``want`` (an older draft
// from before the server prefilled it) skips the check, relying on the workspace match.
function bentoSlackThreadGuard(want, openRootTs, openConvId) {
  if (!want) return "";
  if (/^\d+\.\d+$/.test(want)) {
    return openRootTs === want ? "" : "open the Slack thread before sending";
  }
  return openConvId === want ? "" : "open the Slack conversation before sending";
}

// Whether ``want`` names a channel thread (its root ts) rather than a whole conversation (its id).
function bentoSlackWantsThread(want) {
  return /^\d+\.\d+$/.test(String(want || ""));
}

// The comparable core of a message: its letters and digits. Slack's composer redraws what it is given
// (an emoji becomes an image, a leading "- " a bullet, newlines become paragraphs), so whitespace,
// punctuation, :shortcodes: and list markers are dropped from both sides before comparing.
function bentoSlackTextCore(s) {
  return String(s || "")
    .replace(/^\s*(?:\d+[.)]|[-*\u2022])\s+/gm, "")
    .replace(/:[a-z0-9_+'-]+:/gi, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

// Whether the composer holds exactly the draft's text and nothing else -- so neither half a message nor
// one mixed with something Scott had typed there is ever sent. ``hasContent`` settles a draft with no
// letters or digits at all (a lone emoji), which has no core to compare.
function bentoSlackTextLanded(body, got, hasContent) {
  var want = bentoSlackTextCore(body);
  return want ? bentoSlackTextCore(got) === want : (hasContent && !bentoSlackTextCore(got));
}

// Why a send was given up, by the stage it had reached. Only a send whose button was pressed may have
// gone out, so only that one tells Scott to check Slack first.
function bentoSlackStageError(stage) {
  if (stage === "open") return "Slack didn't open the conversation in time; nothing was sent";
  if (stage === "typed") return "Slack didn't take the text in time; nothing was sent";
  return "Slack didn't confirm the send; check Slack before retrying";
}

// Whether a sidebar conversation row is UNREAD: Slack marks it with an "--unread"/"--mention"/"--highlight"
// class on the row or inside it, a mention badge, or an aria-label naming it. A miss only costs a dot.
function bentoSlackRowUnread(row) {
  if (row.querySelector('[data-qa="mention_badge"], .c-mention_badge, .p-channel_sidebar__channel--unread,' +
    " .p-channel_sidebar__channel--mention")) return true;
  if (/--unread\b|--mention\b|--highlight\b/.test(String(row.className || ""))) return true;
  return /unread|new item|mention/i.test(row.getAttribute("aria-label") || "");
}

// The conversation a permalink is in, and the root ts of its thread; "" for either when it doesn't say.
function bentoSlackLinkPlace(link) {
  return {
    cid: (String(link).match(/\/archives\/([A-Z0-9]+)\//) || [])[1] || "",
    root: (String(link).match(/[?&]thread_ts=(\d+\.\d+)/) || [])[1] || ""
  };
}

// One message's permalink, which records the conversation it is in: a channel thread's Bento id is only its root
// ts, so without this a reply to it has nowhere to go. ``href`` is the link on the message's time, taken when it
// is THIS message's (its ts, dot removed: one that quotes another carries that one's link too). Failing that, it
// is built the same way for the ``open`` conversation, { domain, cid }. ``paneRoot`` is the root ts of the thread
// pane the message is in, or "". "" when nothing says which conversation it is.
function bentoSlackPermalink(href, ts, open, paneRoot) {
  var id = String(ts).replace(".", "");
  var own = String(href || "").match(/^https:\/\/[a-z0-9.-]+\.slack\.com\/archives\/[A-Z0-9]+\/p(\d+)(?:\?[^#]*)?$/);
  var link = own && own[1] === id ? href : "";
  if (!link) {
    if (!open.domain || !/^[CDG][A-Z0-9]+$/.test(open.cid)) return "";
    link = "https://" + open.domain + ".slack.com/archives/" + open.cid + "/p" + id;
  }
  var place = bentoSlackLinkPlace(link);
  if (!paneRoot || paneRoot === ts || place.root) return link;
  return link + (link.indexOf("?") < 0 ? "?" : "&") + "thread_ts=" + paneRoot + "&cid=" + place.cid;
}

// A stable, COLON-FREE media id for the Nth attachment image of a Slack message (S14), keyed on the message
// id + position (not the re-minted image URL), so a re-scrape yields the same id and the server keeps one
// copy. The server splits a media/message id at its first colon, so the id must carry none: a djb2 hash of
// the key, "P"-prefixed to share the one media table with messages/messenger. Pure and exported for node:test.
function bentoSlackMediaId(sourceMessageId, index) {
  var str = String(sourceMessageId || "") + "#" + String(index);
  var h = 5381;
  for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return "P" + h.toString(36);
}

(function () {
  "use strict";

  // Needs common.js. The flag names the Bento copy this script started under: a second injection into a
  // live page does nothing, and one after an extension reload (a new Bento) starts fresh. ``typeof window`` so
  // node:test can require this file for the pure helpers above without the browser wiring running.
  if (typeof window === "undefined" || !window.Bento || window.__bentoSlackStarted === window.Bento) return;
  window.__bentoSlackStarted = window.Bento;

  var Bento = window.Bento;
  var q = Bento.q;
  var attr = Bento.attr;
  var text = Bento.text;

  // Max chars for a one-line body preview and for a subject line.
  var SLACK_SNIPPET_LEN = 200;

  // Attachment capture (S14). The CDN a Slack image is served from, so Bento.enrichPhotos may fetch it (a
  // blob:/data: image is captured without this); GUESS (a2850): confirmed against a real image post in the
  // manual-QA run. Per-message / per-batch / per-image caps mirror the other chat sources.
  var SLACK_CDN = /^https:\/\/[a-z0-9.-]+\.slack(?:-edge)?\.com\//;
  var SLACK_MAX_PHOTOS_PER_MSG = 6;
  var SLACK_MAX_PHOTOS_PER_BATCH = 24;
  var SLACK_MAX_PHOTO_BYTES = 2 * 1024 * 1024;
  // Filled by scrapeSlack (reset each pass), read by enrichSlack: message id -> its attachment <img>s, and a
  // count of images skipped (not on a capturable origin) for the counts-only diagnostic.
  var slackPhotoRefs = {};
  var slackPhotosSkipped = 0;
  // Also by message id: where each one that Slack itself should be asked about is, for BentoSlackApi.arrived.
  var slackPlaces = {};

  // Collapse an exact doubled string: Slack renders the sender name and the
  // timestamp with an offscreen a11y copy alongside the visible one, so a naive
  // textContent read gives "gkochavigkochavi" / "2:47 PM2:47 PM". If the string
  // is its own first half twice, return one copy.
  function once(s) {
    if (!s) return s;
    var half = s.length / 2;
    if (s.length % 2 === 0 && s.slice(0, half) === s.slice(half)) {
      return s.slice(0, half);
    }
    return s;
  }

  // One-line preview from the full body text: collapse ALL whitespace (incl. the
  // "\n" that body_text now carries) to single spaces, then cap.
  function toSnippet(body) {
    var one = (body || "").replace(/\s+/g, " ").trim();
    return one.length > SLACK_SNIPPET_LEN ? one.slice(0, SLACK_SNIPPET_LEN) : one;
  }

  // Clean first non-empty line of the message text, for use as a per-item
  // subject so each thread/message has a distinguishable title.
  function firstLineOf(body) {
    var lines = (body || "").split("\n");
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i].replace(/\s+/g, " ").trim();
      if (ln) {
        return ln.length > SLACK_SNIPPET_LEN ? ln.slice(0, SLACK_SNIPPET_LEN) : ln;
      }
    }
    return "";
  }

  // Slack's data-ts is epoch seconds with a fractional part, e.g.
  // "1735241234.001200". Parse to a Number of seconds; null when unreadable so
  // the caller can fall back to its pre-ts behaviour (emit without a ts).
  function parseTs(s) {
    if (!s) return null;
    var n = parseFloat(s);
    return isFinite(n) ? n : null;
  }

  // Primary source of a message's epoch-seconds ts string: data-ts on the
  // container or on a timestamp element within it. "" when it isn't Slack's real id (digits.digits): a
  // message still on its way out carries a made-up one until Slack answers.
  function tsStringOf(box) {
    var tsEl = q(box, ".c-timestamp") || q(box, "[data-ts]");
    var ts = attr(box, "data-ts") || attr(tsEl, "data-ts");
    if (ts) return /^\d+\.\d+$/.test(ts) ? ts : "";
    // Fallback: the permalink encodes the same ts as /p<ts*1e6> (dot removed),
    // e.g. .../p1735241234001200. Reconstruct the dotted ts from the 16 digits.
    try {
      var a = q(box, 'a.c-timestamp[href]') || q(box, 'a[href*="/p1"]');
      var href = attr(a, "href");
      var m = href.match(/\/p(\d{16})(?:[/?#]|$)/);
      if (m) return m[1].slice(0, 10) + "." + m[1].slice(10);
    } catch (permErr) {
      console.warn("Bento: permalink ts parse failed", permErr);
      return "";
    }
    return "";
  }

  // body_text that PRESERVES paragraph and list-item breaks. Slack renders the
  // message as rich-text blocks: paragraphs are .p-rich_text_section and list
  // items are <li> inside .p-rich_text_list, as siblings within the blocks
  // container. A plain textContent read concatenates them with no separator, so
  // "1) ... 2) ..." runs together. Read each block in document order and join
  // with "\n". Fails soft to the old whole-container text.
  function blockText(box) {
    var container =
      q(box, ".c-message_kit__blocks") ||
      q(box, ".c-message__message_blocks") ||
      q(box, '[data-qa="message_text"]') ||
      q(box, ".c-message__body");
    if (!container) {
      // Last resort: a lone rich-text section somewhere in the box.
      container = q(box, ".p-rich_text_section");
      if (!container) return "";
    }
    var parts = [];
    try {
      // querySelectorAll de-dups elements that match more than one selector, so
      // overlapping selectors here never double-count a block.
      var nodes = container.querySelectorAll(
        ".p-rich_text_section, .p-rich_text_list li, li.p-rich_text_list__item," +
          " blockquote.p-rich_text_quote"
      );
      for (var i = 0; i < nodes.length; i++) {
        var line = emojiAwareText(nodes[i]);
        if (line) parts.push(line);
      }
    } catch (blockErr) {
      console.warn("Bento: block text read failed", blockErr);
      parts = [];
    }
    if (parts.length) return parts.join("\n");
    // No recognised blocks (system message, file-only, etc.): old behaviour.
    return emojiAwareText(container);
  }

  // The :shortcode: (or Unicode glyph) a Slack emoji <img> stands for. Slack draws every emoji as
  // an image whose textContent is empty, so a plain read loses it; the name lives in
  // data-stringify-emoji (":tada:") / alt / aria-label. Standard emoji often carry the glyph in
  // alt; custom ones carry the shortcode. "" when this isn't an emoji image.
  function emojiShortcode(img) {
    var s = (img.getAttribute("data-stringify-emoji") ||
      img.getAttribute("alt") || img.getAttribute("aria-label") || "").trim();
    if (!s) return "";
    if (s.charAt(0) === ":") return s;                       // already :name:
    if (/^[a-z0-9_+'\-]+$/i.test(s)) return ":" + s + ":";   // a bare name -> :name:
    return s;                                                 // a Unicode glyph in alt
  }

  // textContent that PRESERVES emoji images as their :shortcode:/glyph, so custom emoji survive the
  // scrape (standard Unicode emoji already live in text nodes). A shallow recursive walk: text nodes
  // contribute their text, emoji <img> contribute their shortcode, other elements recurse.
  function emojiAwareText(el) {
    if (!el) return "";
    var out = "";
    var kids = el.childNodes || [];
    for (var i = 0; i < kids.length; i++) {
      var node = kids[i];
      if (node.nodeType === 3) {
        out += node.nodeValue || "";
      } else if (node.nodeType === 1) {
        if (node.tagName === "IMG") {
          out += emojiShortcode(node);
        } else {
          out += emojiAwareText(node);
        }
      }
    }
    return out.trim();
  }

  // A reaction pill's ":name:", without any skin tone. "" when it isn't drawn as an image.
  function pillShortcode(pill) {
    var img = q(pill, "img.c-emoji") || q(pill, "img[data-stringify-emoji]") || q(pill, "img");
    return img ? emojiShortcode(img).replace(/::skin-tone-\d:$/, ":") : "";
  }

  // The emoji reactions under a message: each pill is an emoji (image shortcode/glyph, or a text
  // glyph) plus a count. Returns [{emoji, count}] ([] when none). The server demojizes shortcodes.
  function scrapeReactions(box) {
    var out = [];
    var reactionBar =
      q(box, '[data-qa="reactions"]') ||
      q(box, ".c-reaction_bar") ||
      q(box, ".c-message_kit__reactions");
    if (!reactionBar) return out;
    var pills = reactionBar.querySelectorAll('[data-qa="reaction"], .c-reaction');
    for (var i = 0; i < pills.length; i++) {
      var pill = pills[i];
      var emoji = pillShortcode(pill);
      if (!emoji) emoji = text(q(pill, ".c-emoji__sprite") || q(pill, ".c-emoji"));
      if (!emoji) continue;
      var count = parseInt(
        text(q(pill, ".c-reaction__count") || q(pill, '[data-qa="reaction_count"]')), 10);
      if (!count || isNaN(count)) count = 1;
      var entry = { emoji: emoji, count: count };
      if (attr(pill, "aria-pressed") === "true") entry.mine = true;
      out.push(entry);
    }
    return out;
  }

  // Slack's own stored config is the most reliable source of the workspace name — more than
  // DOM selectors, which shift between Slack versions. localStorage.localConfig_v2 is JSON with
  // { lastActiveTeamId, teams: { <id>: { name, domain, url } } }. Content scripts share the
  // page's origin, so window.localStorage is readable here. Returns {id,name,domain} or null.
  function workspaceFromConfig() {
    try {
      var raw = window.localStorage.getItem("localConfig_v2");
      if (!raw) return null;
      var cfg = JSON.parse(raw);
      var teams = cfg && cfg.teams;
      var id = cfg && cfg.lastActiveTeamId;
      if (teams && id && teams[id]) {
        return { id: id, name: teams[id].name || "", domain: teams[id].domain || "" };
      }
    } catch (e) {
      console.warn("Bento: slack localConfig read failed", e);
    }
    return null;
  }

  // The workspace team id: from Slack's config, else the URL (/client/T0ABC123/...). "" if
  // neither. Reported in the diag.
  function workspaceId() {
    var cfg = workspaceFromConfig();
    if (cfg && cfg.id) return cfg.id;
    var m = (location.pathname || "").match(/\/client\/(T[A-Z0-9]+)/i);
    return m ? m[1] : "";
  }

  // The human workspace name: Slack's config first, then the sidebar header selectors. ""
  // when nothing resolves. once() strips Slack's doubled a11y text.
  function workspaceName() {
    var cfg = workspaceFromConfig();
    if (cfg && cfg.name) return cfg.name;
    return once(
      text(q(document, '[data-qa="team-menu-trigger"]')) ||
        text(q(document, ".p-ia4_home_header_menu__team_name")) ||
        text(q(document, ".p-ia__nav__user__team-name")) ||
        text(q(document, '[data-qa="team_name"]'))
    );
  }

  // The open conversation's id from the URL (/client/<team>/<convId>). "" when not on a conversation.
  function conversationId() {
    var m = (location.pathname || "").match(/\/client\/[^/]+\/([A-Z0-9]+)/i);
    return m ? m[1] : "";
  }

  // What is known of a conversation: { type, chip }. Its id alone settles only a DM (D…): on Enterprise Grid
  // a group DM's id starts with C like a channel's. For any other the API's answer is needed, and until that
  // is in the type is "" and its messages are left alone: a group DM read as a channel splits into a thread
  // per message. The answer brings another scrape.
  var SETTLE_AGAIN_MS = 300000; // how long before Slack is asked again about one it wouldn't settle
  var askedAt = Object.create(null); // conversation id -> when
  function conversationKind(cid) {
    if (cid.charAt(0) === "D") return { type: "dm", chip: "DM" };
    var api = window.BentoSlackApi;
    var known = api && api.known(cid);
    if (known) return known;
    if (api && /^[CG][A-Z0-9]+$/.test(cid) && !(Date.now() - askedAt[cid] < SETTLE_AGAIN_MS)) {
      askedAt[cid] = Date.now();
      api.settleType(cid).then(function (type) {
        if (type) Bento.syncNow();
      }).catch(function (err) { console.warn("Bento: could not settle a Slack conversation's type", err); });
    }
    return { type: "", chip: "" };
  }

  // The logged-in user's display name, best-effort, for marking his OWN messages "self" so the server
  // can title a DM by the other party. The DOM has no reliable per-message "is-self" marker across Slack
  // versions, so compare each message's sender to this name. "" when it can't be read (then nothing is
  // marked self in the scrape; the web-API backfill still marks self authoritatively by user id).
  var _selfName = null;
  function loggedInUserName() {
    if (_selfName !== null) return _selfName;
    _selfName = "";
    try {
      var btn = q(document, '[data-qa="user-button"]') || q(document, ".p-ia4_top_nav__user button");
      var label = (btn && (btn.getAttribute("aria-label") || btn.getAttribute("aria-description"))) || "";
      // Slack labels it like "User: Scott McCarty, away" -> pull the name.
      var m = label.match(/User:\s*([^,]+)/i);
      if (m) _selfName = once(m[1].trim());
    } catch (e) { void e; }
    return _selfName;
  }

  // One privacy-safe diagnostic per scrape so we can see, server-side, whether the Slack
  // content script is running and what it resolved — no message content, only counts/flags.
  function sendSlackDiag(rows) {
    try {
      chrome.runtime.sendMessage(
        {
          type: "BENTO_DIAG",
          diag: {
            type: "slack-scrape",
            team_id: workspaceId(),
            has_name: !!workspaceName(),
            rows: rows,
            host: location.host
          }
        },
        function () { void chrome.runtime.lastError; }
      );
    } catch (e) {
      console.warn("Bento: slack diag emit failed", e);
    }
  }

  // A sidebar row's conversation id: Slack tags the row with data-qa-channel-sidebar-channel-id, else
  // the channel link's /client/<team>/<cid> href carries it. "" when neither is present.
  function sidebarConvId(row) {
    var holder = attr(row, "data-qa-channel-sidebar-channel-id")
      ? row
      : q(row, "[data-qa-channel-sidebar-channel-id]");
    var id = holder ? attr(holder, "data-qa-channel-sidebar-channel-id") : "";
    if (id) return id;
    var a = q(row, 'a[href*="/client/"]') || (row.tagName === "A" ? row : null);
    var m = String((a && attr(a, "href")) || "").match(/\/client\/[^/]+\/([A-Z0-9]+)/i);
    return m ? m[1] : "";
  }

  // Read Slack's own sidebar for per-conversation read state (the read-only web API doesn't expose it on
  // Enterprise Grid). Returns { rows: [{cid, unread}], complete }: complete is false when the sidebar
  // can't be found, so the server skips rather than clearing every dot on a missed scrape. Only the
  // conversations the sidebar actually lists are reported; the server leaves the rest untouched.
  function scrapeSlackSidebar() {
    var container =
      q(document, ".p-channel_sidebar__list") ||
      q(document, '[data-qa="slack_kit_list"]') ||
      q(document, '[role="tree"]');
    if (!container) return { rows: [], complete: false };
    var items = container.querySelectorAll(
      '[data-qa="virtual-list-item"], .p-channel_sidebar__channel, [role="treeitem"]'
    );
    var seen = Object.create(null);
    var rows = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var cid = sidebarConvId(it);
      if (!cid || seen[cid]) continue;
      seen[cid] = 1;
      var unread = bentoSlackRowUnread(it);
      // Slack draws the open conversation as read even when it has been marked unread, so its row only
      // counts when it says unread; what it really is shows once Scott moves on.
      if (!unread && cid === conversationId()) continue;
      rows.push({ cid: cid, unread: unread });
    }
    return { rows: rows, complete: true };
  }

  // Post the sidebar read state to the server (via the worker, which holds the loopback host permission),
  // which lights or clears the unread dot on each listed Slack conversation. Fire-and-forget; an
  // incomplete read is still sent so the server can see (and skip) it. Never throws.
  function sendSlackSidebarUnread() {
    try {
      var s = scrapeSlackSidebar();
      chrome.runtime.sendMessage(
        { type: "BENTO_SLACK_UNREAD", rows: s.rows, complete: s.complete },
        function () { void chrome.runtime.lastError; }
      );
    } catch (e) {
      void e; // fire-and-forget emit, like reportDiag/postEmailAvatars; a miss self-heals next scrape
    }
  }

  function scrapeSlack() {
    slackPhotoRefs = {}; // this pass's attachment refs, rebuilt from the open conversation (S14)
    slackPhotosSkipped = 0;
    slackPlaces = {};
    // Conversation name, tried from most to least specific.
    var channelName =
      text(q(document, '[data-qa="channel_name"]')) ||
      text(q(document, ".p-view_header__channel-title")) ||
      text(q(document, ".p-classic_nav__model__title__name")) ||
      (document.title || "").replace(/\s*\|.*$/, "").trim();

    // The conversation's id and type drive BOTH the chip and the grouping, matching the Slack web-API
    // backfill (slack-api.js): a DM/group DM is one conversation, a channel thread stays grouped by its
    // root, a standalone channel message stands alone.
    var convId = conversationId();
    var open = { domain: (workspaceFromConfig() || {}).domain || "", cid: convId };
    // A DM with yourself: every line in it is Scott's own, addressed to "me". Computed once per scrape
    // from the conversation title so every row of a self-DM carries the self signal, not just the one
    // row whose sender name the DOM happened to render (grouped follow-ons omit it). See the helper.
    var openSelfDmTo = bentoSlackSelfDmTo(convId.charAt(0) === "D" ? "dm" : "", channelName, loggedInUserName());

    // If the thread pane is open, its root plus replies are rendered as their
    // own message containers. The root's ts is the thread-parent ts: group every
    // message inside the pane under it so parent + replies collapse into ONE
    // Bento item (Gmail-style), instead of scattering.
    var threadPane =
      q(document, '[data-qa="threads_flexpane"]') ||
      q(document, '[data-qa="thread_messages_list"]') ||
      q(document, ".p-threads_flexpane");
    var threadRootTs = null;
    if (threadPane) {
      var rootBox = q(
        threadPane,
        '[data-qa="message_container"], .c-message_kit__message'
      );
      if (rootBox) threadRootTs = tsStringOf(rootBox) || null;
    }

    var boxes = document.querySelectorAll(
      '[data-qa="message_container"], .c-message_kit__message, .c-virtual_list__item'
    );
    var messages = [];
    for (var i = 0; i < boxes.length && messages.length < Bento.MAX_ROWS; i++) {
      var box = boxes[i];
      try {
        var fromName = once(
          text(q(box, '[data-qa="message_sender_name"]')) ||
            text(q(box, ".c-message__sender_button")) ||
            text(q(box, ".c-message__sender"))
        );
        // The message TEXT only, with paragraph/list breaks preserved.
        var bodyText = blockText(box);
        // What Slack drew of its files. GUESS (a2850): the selectors are confirmed against a real image post in the
        // manual-QA run.
        var blocks = box.querySelectorAll(
          '[data-qa="message_file"], [data-qa="file_image_thumbnail"], .p-file_image_thumbnail, .c-message_kit__attachments'
        );
        // Grouped follow-on messages omit the sender; keep them if they have
        // text or a file, skip a box that has none of these.
        if (!fromName && !bodyText && !blocks.length) continue;

        // Own ts: unique per message, the de-dup key and the message id. Without one the message isn't in
        // Slack yet; it is collected once it is.
        var tsStr = tsStringOf(box);
        if (!tsStr) continue;
        var tsNum = parseTs(tsStr);

        // The conversation this message is in, which its own link says: beside the open one, a thread pane
        // or Slack's Threads view shows messages from others.
        var paneRoot = (threadPane && threadPane.contains(box) && threadRootTs) || "";
        var permalink = bentoSlackPermalink(attr(q(box, "a.c-timestamp[href]"), "href"), tsStr, open, paneRoot);
        var place = bentoSlackLinkPlace(permalink);
        var cid = place.cid || convId;
        var kind = conversationKind(cid);
        if (!kind.type) continue; // not filed on a guess: it is collected once Slack has said what it is
        var selfDmTo = cid === convId ? openSelfDmTo : "";

        // Grouping (source_thread_id), matching slack-api.js:
        //  - DM / group DM: ONE conversation per channel -> its id alone, so the whole window's
        //    back-and-forth collapses into a single row (like Gmail, one thread per person).
        //  - channel thread: its root ts, so replies collapse onto the root.
        //  - standalone channel message: its own ts.
        var threadId = kind.type === "channel" ? paneRoot || place.root || tsStr : cid;

        var snippet = toSnippet(bodyText);
        // Scott's own, where the page says so: in a self-DM every line is, even one it left without a name.
        var own = selfDmTo === "me" || (!!fromName && fromName === loggedInUserName());
        var msg = {
          source: "slack",
          // Per-MESSAGE id = this message's own ts string (unique per message).
          source_message_id: tsStr || null,
          // Thread grouping id (see above).
          source_thread_id: threadId,
          from_name: fromName || (own ? loggedInUserName() : ""),
          // Best-effort "self" marker (so the server titles a DM by the other party); "" when the
          // sender is unknown (follow-on) or isn't the logged-in user.
          from_address: own ? "self" : "",
          // Recipient line: "me" for a self-DM (the signal that keeps a note-to-self in the inbox),
          // otherwise left for the web-API backfill / server to resolve from the conversation members.
          to: selfDmTo,
          // Subject = this message's own first line (the ROW title is the thread root's, server-side).
          subject: firstLineOf(bodyText) || channelName || snippet,
          // Conversation descriptor chip ("#channel" / "DM" / "Group DM"), as slack-api.js names it.
          chip: kind.chip,
          permalink: permalink,
          date: once(
            text(q(box, ".c-timestamp__label")) ||
              text(q(box, ".c-timestamp"))
          ) || tsStr,
          snippet: snippet,
          body_text: bodyText,
          body_html: "",
          eml: ""
        };
        // Real timestamp for canonical UTC + ordering on the server. Omit the
        // field entirely when data-ts can't be read, so the server falls back
        // exactly as it did before ts existed.
        if (tsNum !== null) msg.ts = tsNum;

        // The emoji reactions drawn under this message, all of them: none here means there are none.
        msg.reactions = scrapeReactions(box);
        msg.reactions_read = true;

        // Attachment capture (S14): the <img>s Slack drew inside this message's file blocks, keyed by the
        // message id for Bento.enrichPhotos to fetch and serve from /api/media. Scoped to the file blocks so
        // emoji and avatars (which live elsewhere) are never captured as attachments.
        var fileImgs = [];
        Array.prototype.forEach.call(blocks, function (b) {
          var imgs = b.tagName === "IMG" ? [b] : b.querySelectorAll("img");
          Array.prototype.forEach.call(imgs, function (img) {
            if (Bento.photoSrc(img, SLACK_CDN)) fileImgs.push(img);
            else slackPhotosSkipped++;
          });
        });
        if (fileImgs.length) slackPhotoRefs[tsStr] = fileImgs;
        // A channel can be busy and each of its messages is a read of its own, so there only for one with a file.
        var inDm = kind.type !== "channel";
        if (tsNum !== null && (inDm || blocks.length)) {
          var root = inDm ? place.root : threadId;
          slackPlaces[tsStr] = { cid: cid, root: root === tsStr && inDm ? "" : root, dm: inDm, ts: tsNum };
        }

        messages.push(msg);
      } catch (rowErr) {
        // Skip this single malformed message and keep scraping the rest. Not a
        // catch-all that would return an empty conversation.
        continue;
      }
    }
    sendSlackDiag(messages.length);
    // Report Slack's own sidebar read state so each conversation shows an unread dot like the other
    // sources. Independent of the open conversation (the sidebar knows every conversation's state).
    sendSlackSidebarUnread();
    // account = the stable team id (from Slack's config, reliable now); account_name = the
    // human workspace name for display. Fall back so the account is never blank.
    var teamId = workspaceId();
    var name = workspaceName();
    return {
      account: teamId || name || "Slack",
      account_name: name || teamId || "Slack",
      // The account URL this tab synced from, so the server can learn it onto the account (§3.5).
      account_url: bentoSlackUrlKey(location.href),
      messages: messages
    };
  }

  // --- Sending a Slack reply through the open tab's composer ---------------------------
  //
  // We send ONLY when (a) the open workspace matches the draft, (b) the draft's exact conversation or
  // thread is open, (c) its composer holds exactly the draft's text, and then (d) the composer CLEARS
  // (Slack clears it only on a real send). Any miss fails back so Bento keeps the draft -- never a post
  // to the wrong place, never a false "sent". And never while Slack holds an unsent draft of Scott's there:
  // the send would take its place and clear it, in every tab and device he has (a2904).

  function threadPaneEl() {
    return (
      q(document, '[data-qa="threads_flexpane"]') ||
      q(document, '[data-qa="thread_messages_list"]') ||
      q(document, ".p-threads_flexpane")
    );
  }

  function currentThreadRootTs() {
    var pane = threadPaneEl();
    if (!pane) return null;
    var rootBox = q(pane, '[data-qa="message_container"]') || q(pane, ".c-message_kit__message");
    return rootBox ? tsStringOf(rootBox) : null;
  }

  // The composer to type in. With a thread open Slack shows TWO: the conversation's own, first on the
  // page, and the thread's, inside the thread pane. A thread reply must use the pane's (the other posts
  // it to the whole channel) and a DM must use the one outside it, so neither ever stands in for the other.
  function slackComposer(wantsThread) {
    var pane = threadPaneEl();
    var boxes = document.querySelectorAll('[data-qa="message_input"] [contenteditable="true"]');
    for (var i = 0; i < boxes.length; i++) {
      if (!!(pane && pane.contains(boxes[i])) === wantsThread) return boxes[i];
    }
    return null;
  }

  // The send button belonging to one composer: the nearest one up the tree, so with two composers open
  // it is never the other's.
  function slackSendButton(box) {
    for (var el = box, hops = 0; el && hops < 8; el = el.parentElement, hops++) {
      var btn = q(el, '[data-qa="texty_send_button"]');
      if (btn) return btn;
    }
    return null;
  }

  function composerHasContent(box) {
    return !!((box.innerText || "").trim() || q(box, "img"));
  }

  // The workspace check. Enterprise Grid addresses the tab by org id while Slack's config names a member
  // team, so the tab's own /client/<id> counts as well as the config's id and name.
  function wrongWorkspace(account) {
    var ws = workspaceId();
    var name = workspaceName();
    var urlWs = ((location.pathname || "").match(/\/client\/([A-Z0-9]+)/i) || [])[1] || "";
    return !!(account && ws && name && account !== ws && account !== name && account !== urlWs);
  }

  // The one send in progress in this tab, so the worker can call it off.
  var activeSend = null;

  // When Scott last typed or clicked in this tab himself, and how often (Bento's own events are not trusted ones).
  var lastUsed = 0;
  var uses = 0;
  ["keydown", "pointerdown", "wheel"].forEach(function (type) {
    window.addEventListener(type, function (e) {
      if (!e.isTrusted) return;
      lastUsed = Date.now();
      uses++;
      if (type === "keydown") leftBehind.forEach(function (left) { left.typedThere(); });
    }, { capture: true, passive: true });
  });
  var IN_USE_MS = 30000;
  function inUse() {
    return document.hasFocus() && Date.now() - lastUsed < IN_USE_MS;
  }

  // Put ``value`` in a message box in place of what it holds, or empty it. The typing goes to whatever has the
  // focus, and a box Slack has taken off the page can't take it: so only once this box has it, checked in the same
  // step. False when it hasn't, and nothing was touched. After emptying one, the focus goes back to where it was.
  function replaceText(box, value) {
    var before = document.activeElement;
    box.focus();
    if (!box.isConnected || !box.contains(document.activeElement)) return false;
    document.execCommand("selectAll", false, null);
    document.execCommand(value ? "insertText" : "delete", false, value || null);
    if (!value && before && before !== box) before.focus();
    return true;
  }

  // Bento's words in message boxes Scott had moved away from before they could be taken out. Slack keeps them there
  // as his draft, so they are taken out when he next opens that conversation (``place``: its id, or a thread's root).
  // Not once he has typed there, or Bento sends there again, or after an hour: from then on such words are his.
  var LEFT_BEHIND_MS = 3600000;
  var LEFT_BEHIND_AGAIN_MS = 1000; // between tries: a dialog may be keeping the focus, and must not be fought for it
  var leftBehind = new Set();
  function leftAt(place) {
    return Array.from(leftBehind).find(function (left) { return left.place === place; }) || null;
  }
  // Whether a message box holds words that aren't ones Bento left there itself (``left``, or null).
  function holdsHisWords(box, left) {
    return composerHasContent(box) && !(left && bentoSlackTextLanded(left.body, box.innerText, true));
  }
  function takeOutLater(place, body) {
    var until = Date.now() + LEFT_BEHIND_MS;
    var nextTry = 0;
    var observer = new MutationObserver(look);
    function isOpen() { return !bentoSlackThreadGuard(place, currentThreadRootTs(), conversationId()); }
    function drop() {
      observer.disconnect();
      leftBehind.delete(left);
    }
    function look() {
      if (Date.now() > until) { drop(); return; }
      var box = isOpen() && slackComposer(bentoSlackWantsThread(place));
      if (!box || !composerHasContent(box)) return; // Slack may not have put the words back yet
      if (bentoSlackTextLanded(body, box.innerText, true)) {
        if (Date.now() < nextTry) return;
        nextTry = Date.now() + LEFT_BEHIND_AGAIN_MS;
        if (!replaceText(box, "") || composerHasContent(box)) return; // still there: the next change tries again
      }
      drop();
    }
    var left = { place: place, body: body, drop: drop, typedThere: function () { if (isOpen()) drop(); } };
    leftBehind.add(left);
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    look();
  }

  // --- Opening a conversation or thread in the page as it stands (a2955, a2964) -----------
  //
  // Loading Slack again takes it 4 to 9 seconds, can run out of time, and cuts off whatever Bento is reading there. So
  // a thread whose first message is drawn is opened from that message, as Scott would. Anything else is opened through
  // the browser's history, and failing that from the sidebar, which on Slack's search, Later and Activity pages is empty.
  var PAGE_OPEN_MS = 2000; // Slack takes about half a second; after this the page isn't going to
  var PANE_CLOSE_MS = 300;

  // The message ``ts`` as the open conversation shows it, not its copy in the thread pane. null when it isn't drawn.
  function messageInConversation(ts) {
    var pane = threadPaneEl();
    return Array.from(document.querySelectorAll('[data-qa="message_container"]')).find(function (box) {
      return !(pane && pane.contains(box)) && tsStringOf(box) === ts;
    }) || null;
  }

  // The view Slack is showing, by the id it gives each one in the browser's history; "" when it has none.
  function slackViewId() {
    return (window.history && window.history.state && window.history.state.id) || "";
  }

  // The ids Slack has given out in this page, as far as Bento has seen, and the one it last came back to.
  var viewIds = [];
  var cameBackTo = "";
  function noteView() {
    var id = slackViewId();
    if (id && viewIds.indexOf(id) === -1) viewIds.push(id);
  }
  noteView();
  window.addEventListener("popstate", function (e) {
    cameBackTo = (e.state && e.state.id) || "";
    noteView();
  });

  // An id Slack will act on, one other than ``not`` if there is a choice; "" when there is none.
  function usableViewId(not) {
    noteView();
    var usable = viewIds.filter(function (id) { return id !== cameBackTo; });
    return usable.find(function (id) { return id !== not; }) || usable[0] || "";
  }

  // Have the browser come back to an entry holding ``view``. The one showing now is the entry before it.
  function comeBackTo(view, url) {
    var here = window.history.state;
    var hereUrl = location.href;
    window.history.pushState(view, "", url);
    window.history.pushState(here, "", hereUrl);
    window.history.back();
  }

  // Opens conversation ``conv``, or its thread ``root``, a move each time ``step`` is called with the page ready for it.
  function pageOpener(conv, root) {
    var clicks = 0; // each is one view further on in the browser's history
    var atConversation = false;
    var hovered = null;
    var asked = false;
    var from = null; // what was showing before the history was used: { view, url, as: the id it went by }
    function press(el) {
      clicks++;
      el.click();
    }
    // Slack keeps a view's whole layout in its history entry, and draws what the entry holds when the browser comes back
    // to it. It was seen to ignore an entry whose id it didn't give out, or last came back to, or that says nothing new.
    // The address changes even then, so from here on it alone doesn't say what is showing.
    function throughHistory() {
      var here = window.history && window.history.state;
      var team = (/^\/client\/([A-Z0-9]+)/i.exec(location.pathname || "") || [])[1];
      var id = here && here.state && team ? usableViewId(here.id) : "";
      if (!id) return false;
      from = { view: here, url: location.href, as: id };
      var view = JSON.parse(JSON.stringify(here));
      view.id = id;
      view.activeTab = "home";
      view.state["v2::main::home::sidebar"] = { id: "ChannelList", viewType: "ChannelList" };
      // The visit makes it new: the Home tab may be holding this very conversation already.
      view.state["v2::main::home::primary"] = { id: conv, viewType: "Channel",
        params: { parentTab: conv, tabId: "channel", engagementEntryPointVisit: String(Date.now()) } };
      delete view.state["v2::main::home::secondary"];
      if (root) view.state["v2::main::home::secondary"] = { id: "thread", viewType: "Thread",
        params: { threadId: conv + "-" + root, highlightRoot: false, dangerouslyOverrideRouting: false, parentTab: conv } };
      comeBackTo(view, "/client/" + team + "/" + conv);
      return true;
    }
    function stillThere() { return slackViewId() === from.as && conversationId() === conv && !inUse(); }
    return {
      // Whether the address may name a conversation that isn't the one showing.
      addressUnsure: function () { return !!from; },
      // False when there is nothing in the page to open it with, and waiting won't change that.
      step: function () {
        if (asked || from) return true;
        var first = root && conversationId() === conv ? messageInConversation(root) : null;
        if (!first) {
          if (atConversation) return true; // on its way there, or just opened, so the message may yet be drawn
          if (throughHistory()) return true;
          var row = conversationId() !== conv && q(document, '[data-qa-channel-sidebar-channel-id="' + conv + '"]');
          if (!row) return false;
          atConversation = true;
          press(row);
          return true;
        }
        var control = q(first, '[data-qa="reply_bar_count"]') || q(first, '[data-qa="start_thread"]');
        if (control) {
          asked = true;
          press(control);
        } else if (hovered !== first) { // Slack draws a message's buttons once the pointer is over it
          hovered = first;
          (q(first, ".c-message_kit__gutter") || first).dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        }
        return true;
      },
      // Put Slack back where it was, unless it has moved on from ``view`` or Scott is using it there. False when only
      // loading that address will do it, which is for the worker.
      goBack: function (view) {
        if (!from) {
          if (clicks && view && slackViewId() === view && !inUse()) window.history.go(-clicks);
          return true;
        }
        if (!stillThere()) return true;
        if (!view || from.view.id !== cameBackTo) { // with no ``view`` Slack didn't follow: only the address has to go back
          window.history.go(-1);
          return true;
        }
        // Slack has given out one id so far, which was used to get here, and it would ignore the entry before this one.
        // Closing the thread is a step of Slack's own: after that it goes back to any entry again.
        var close = root && q(document, '[data-qa="close_flexpane"]');
        if (!close) return false;
        close.click();
        window.Bento.bgTick(PANE_CLOSE_MS).then(function () {
          noteView();
          if (slackViewId() !== from.as && conversationId() === conv && !inUse()) window.history.go(-2);
        });
        return true;
      }
    };
  }

  // Send one draft through the page's composer: open -> typed -> pressed -> cleared. Every step is taken
  // when Slack's DOM changes, never on a page timer: Chrome slows timers in a hidden tab, by up to a
  // minute, which could let a send the worker had already reported as failed go out afterwards. The worker
  // holds the clock and calls the send off (BENTO_CANCEL_SLACK); ``deadline`` is the backstop if the
  // worker itself is gone. Once called off, nothing can press Send.
  // ``inPage``: where it goes is to be opened in the page as it stands; if that can't be done the answer is
  // ``unopened``, nothing typed, and the worker loads its address and asks again. Then Slack opens it, with the same
  // moves to help if it hasn't. ``away`` in an answer: the page can't get back to where it was by itself.
  var UNSENT_TEXT = "that Slack conversation has unsent text in it; send or clear it in Slack first";
  var DRAFT_SETTLE_MS = 2000; // how long a box must stay empty first: Slack draws it, and only then puts a draft in
  var DRAFT_ANSWER_MS = 5000; // how long to wait for Slack's own list of drafts
  function runSlackSend(draft, deadline, inPage, respond) {
    var want = draft.slack_channel || "";
    var body = draft.body || "";
    var wantsThread = bentoSlackWantsThread(want);
    // Content-free per-stage flags, mirrored into the worker's slack-send diag.
    var diag = { openedInPage: 0, editorFound: 0, draftsListed: 0, textVerified: 0, sendClicked: 0, composerCleared: 0 };
    var stage = "open";
    var box = null;
    var place = want; // where it was typed: a draft from before ``want`` was filled in doesn't say
    var landed = false; // whether any of the text showed in the box
    var typed = ""; // what the box held right after Bento typed in it
    var left = leftAt(want);
    var watched = null; // the empty box being given time to fill in
    var settled = false; // and it has had it
    var asked = false;
    var hasDraft; // what Slack says of a draft there (null: it didn't), undefined until it has
    var usesBefore = 0; // Scott's own use of the tab, up to when Bento typed
    var conv = wantsThread ? draft.slack_conv_id || "" : want;
    var opener = conv ? pageOpener(conv, wantsThread ? want : "") : null;
    var mayOpen = inPage;
    var openedView = ""; // the view it was typed in
    var done = false;
    var stepping = false;
    var observer = new MutationObserver(function () { step(); });

    // ``maybe_sent``: Send may have been pressed, by Bento or by Scott, and nothing showed that it went. ``retry``:
    // nothing was typed, and it is to be tried again later.
    // ``unopened``: nor was the thread open.
    function finish(ok, error, retry, unopened) {
      if (done) return;
      done = true;
      observer.disconnect();
      if (activeSend === job) activeSend = null;
      var reply = { ok: ok, error: error, diag: diag };
      if (retry) reply.retry = true;
      if (unopened) reply.unopened = true;
      if (stage === "pressed" && !ok) reply.maybe_sent = true;
      if (stage === "typed") {
        // Take Bento's words back out, so they aren't left for Scott to send by accident. Never anything of his: the
        // box holds the whole text, or, if he hasn't touched the tab since, just what it held once Bento had typed.
        // Otherwise it has been changed or emptied, and he may have sent them.
        var has = composerHasContent(box);
        var his = !bentoSlackTextLanded(body, box.innerText, has) && (uses !== usesBefore || box.innerText !== typed);
        if (has ? his : landed) {
          reply.error = "Slack's message box changed before Bento could press Send; check Slack before retrying";
          reply.maybe_sent = true;
        } else if (has && !(replaceText(box, "") && !composerHasContent(box))) {
          reply.error = "Slack moved on while sending; nothing was sent, but its words may still be in that conversation's message box";
          takeOutLater(place, body);
        }
      }
      if (opener && inPage && !opener.goBack(openedView)) reply.away = true; // a page loaded for this is put back by the worker
      // The worker loads another address next, and must not do that while the browser is still on its way back.
      if (unopened && opener.addressUnsure()) window.Bento.bgTick(PANE_CLOSE_MS).then(function () { respond(reply); });
      else respond(reply);
    }

    // Why this isn't the place to type, or "". The address names the conversation, and so does the message box: the two
    // must agree, and the box must say so once the address can't be relied on.
    function wrongPlace() {
      var wrong = bentoSlackThreadGuard(want, currentThreadRootTs(), conversationId());
      if (wrong || !conv) return wrong;
      var typeIn = slackComposer(wantsThread);
      var named = attr(typeIn && typeIn.closest("[data-channel-id]"), "data-channel-id");
      return (named ? named !== conv : opener.addressUnsure()) ? "open the Slack conversation before sending" : "";
    }

    // Give the box time to fill in, and ask Slack whether it holds a draft there. Both are timed by the worker, and
    // whatever comes after the send is over changes nothing.
    function lookForDraft() {
      if (watched !== box) {
        watched = box;
        settled = false;
        var mine = box;
        window.Bento.bgTick(DRAFT_SETTLE_MS).then(function () { if (watched === mine) { settled = true; step(); } });
      }
      if (asked) return;
      asked = true;
      var heard = function (answer) {
        if (hasDraft !== undefined) return;
        hasDraft = answer;
        step();
      };
      var api = window.BentoSlackApi;
      if (!api || !api.hasDraft) { hasDraft = null; return; }
      api.hasDraft(conversationId(), wantsThread ? want : "").then(heard, function (err) {
        console.warn("Bento: couldn't ask Slack for its drafts", err);
        heard(null);
      });
      window.Bento.bgTick(DRAFT_ANSWER_MS).then(function () { heard(null); });
    }

    function advance() {
      if (Date.now() > deadline) { finish(false, bentoSlackStageError(stage)); return; }
      if (stage === "pressed") {
        // Slack empties the composer only when it accepts the message. If Slack redrew it, judge the one
        // now in its place, and only while the same conversation is open: a missing composer, or another
        // conversation's empty one, proves nothing.
        if (wrongPlace()) return;
        var shown = box.isConnected ? box : slackComposer(wantsThread);
        if (!shown || composerHasContent(shown)) return;
        diag.composerCleared = 1;
        finish(true, "");
        return;
      }
      if (wrongWorkspace(draft.account)) { finish(false, "a different Slack workspace is open"); return; }
      // Re-checked on every step, so the page moving between typing and sending stops the send.
      if (wrongPlace()) {
        if (stage === "open" && opener && mayOpen) {
          if (inUse()) { finish(false, "Slack is in use", true); return; }
          if (!opener.step() && inPage) finish(false, bentoSlackStageError(stage), false, true);
        }
        return;
      }
      if (stage === "open") {
        box = slackComposer(wantsThread);
        if (!box) return;
        diag.editorFound = 1;
        openedView = slackViewId();
        if (inPage) diag.openedInPage = 1;
        if (inUse()) { finish(false, "Slack is in use", true); return; }
        // Slack's list may still name the words Bento left there itself.
        if (holdsHisWords(box, left) || (hasDraft && !left)) { finish(false, UNSENT_TEXT); return; }
        lookForDraft();
        if (!settled || hasDraft === undefined) return;
        diag.draftsListed = hasDraft === null ? 0 : 1; // whether Slack said, or only the boxes could be judged by
        if (!replaceText(box, body)) return;
        leftBehind.forEach(function (words) { if (words.place === want) words.drop(); });
        stage = "typed";
        typed = box.innerText;
        place = want || conversationId();
        landed = composerHasContent(box);
        usesBefore = uses;
      }
      if (slackComposer(wantsThread) !== box) { finish(false, "Slack moved while sending; nothing was sent"); return; }
      if (!bentoSlackTextLanded(body, box.innerText, composerHasContent(box))) return;
      diag.textVerified = 1;
      // The button stays aria-disabled until Slack has registered the text.
      var btn = slackSendButton(box);
      if (!btn || btn.disabled || btn.getAttribute("aria-disabled") === "true") return;
      stage = "pressed";
      diag.sendClicked = 1;
      btn.click();
    }

    // Typing and clicking change the DOM themselves, so a step never runs inside another.
    function step() {
      if (done || stepping) return;
      stepping = true;
      try {
        advance();
      } catch (e) {
        finish(false, stage === "pressed" ? bentoSlackStageError(stage) : "could not type into Slack");
      } finally {
        stepping = false;
      }
    }

    var job = {
      id: draft.id,
      cancel: function () { finish(false, bentoSlackStageError(stage)); }
    };
    activeSend = job;
    observer.observe(document.documentElement, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ["aria-disabled", "disabled", "data-qa"]
    });
    step();
    if (opener && !done && !box) window.Bento.bgTick(PAGE_OPEN_MS).then(function () {
      if (stage !== "open" || box) return;
      if (inPage) { finish(false, bentoSlackStageError(stage), false, true); return; }
      mayOpen = true;
      step();
    });
  }

  // What the worker may have asked or changed in Slack for something done in Bento. Each goes through Slack's own API
  // (slack-api.js) and drives nothing in the page, so it waits for neither the tab nor whatever else is using it. What
  // one resolves to goes back with the answer.
  var SLACK_CHANGES = {
    BENTO_SLACK_REACT: function (api, want) { return api.react(want); },
    BENTO_SLACK_MARK: function (api, want) { return api.mark(want); },
    BENTO_SLACK_PEOPLE: function (api, want) { return api.findPeople(want); },
    BENTO_SLACK_DM: function (api, want) { return api.openDm(want); },
    BENTO_SLACK_ARCHIVE: function (api, want) {
      return api.setConversationOpen(want.cid, want.open === true, want.deadline).then(function (r) {
        // A channel is never closed: Bento's own archive stands, so that is a success with nothing done in Slack.
        if (!r.ok && r.reason !== "channel") throw new Error("Slack didn't confirm the conversation (" + r.reason + ")");
      });
    }
  };

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message) return;
    if (message.type === "BENTO_SLACK_LOOK") {
      noteView();
      // For a send: the message box of where it is going (``want``: a conversation, or a thread's root), if open here.
      var going = message.want && !bentoSlackThreadGuard(message.want, currentThreadRootTs(), conversationId())
        ? slackComposer(bentoSlackWantsThread(message.want)) : null;
      sendResponse({ open: conversationId() === message.cid,
        sized: window.innerWidth > 0 && window.innerHeight > 0, url_key: bentoSlackUrlKey(location.href),
        reading: !!window.BentoSlackApi && window.BentoSlackApi.reading(), busy: !!activeSend || inUse(),
        unsent: !!going && holdsHisWords(going, leftAt(message.want)),
        // Signed in (S8) = the API saw at least one workspace token; null (unknown) until the API is up.
        signedIn: window.BentoSlackApi && window.BentoSlackApi.allTeams
          ? window.BentoSlackApi.allTeams().some(function (t) { return !!t.token; }) : null });
      return;
    }
    if (Object.prototype.hasOwnProperty.call(SLACK_CHANGES, message.type)) {
      var api = window.BentoSlackApi;
      if (!api) {
        sendResponse({ ok: false, retry: true, error: "Slack is still loading" });
        return;
      }
      SLACK_CHANGES[message.type](api, message).then(function (got) { sendResponse(Object.assign({ ok: true, error: "" }, got)); }, function (err) {
        var final = err.refused === true && err.code !== "ratelimited"; // asking again won't change it
        sendResponse({ ok: false, retry: !final, error: String((err && err.message) || err).replace(/^Bento: /, "") });
      });
      return true; // async response
    }
    if (message.type === "BENTO_SEARCH") {
      // Platform phrase search (B9): run this account's own Slack search for Scott's EXACT phrase (slack-api's
      // search, grid-aware and scoped to message.account) and hand the matches back as ingest rows for the
      // "search" view; the server dedups them against the window Bento already holds. A failure answers empty
      // with an error -- never the phrase -- so a failed search is told apart from a genuine no-match, and the
      // worker is always answered or it waits out its timeout.
      var searchApi = window.BentoSlackApi;
      if (!searchApi || typeof searchApi.search !== "function") {
        sendResponse({ rows: [], truncated: false, error: "slack api not ready" });
        return;
      }
      searchApi.search(message.query || "", message.account || "").then(function (res) {
        sendResponse({ rows: (res && res.rows) || [], truncated: !!(res && res.truncated), error: "" });
      }, function (err) {
        console.warn("Bento: Slack search failed:", err); // the error, never the phrase
        sendResponse({ rows: [], truncated: false, error: String(err) });
      });
      return true; // async response
    }
    if (message.type === "BENTO_CANCEL_SLACK") {
      if (activeSend && activeSend.id === message.id) activeSend.cancel();
      return;
    }
    if (message.type !== "BENTO_SEND_SLACK") return;
    if (activeSend) {
      sendResponse({ ok: false, error: "another Slack send is still in progress; nothing was sent" });
      return;
    }
    runSlackSend(message.draft || {}, message.deadline || Infinity, message.inPage === true, sendResponse);
    return true; // async response
  });

  // Enrich hook: resolve "<@U…>" id-mentions (e.g. a Google Drive bot's "<@U0ABC123>") to
  // "@DisplayName" before the batch is sent, using slack-api.js's shared resolver (same content-script
  // world, its own users.info cache). Best-effort and always resolves: no API, no network, or a failed
  // lookup just leaves the row's text as-is. Runs only on real scrapes (common.js skips enrich on
  // sweep force-sends, which Slack never uses).
  function enrichSlack(rows) {
    var api = window.BentoSlackApi;
    if (api && typeof api.arrived === "function") {
      api.arrived(rows.map(function (row) { return slackPlaces[row.source_message_id]; }).filter(Boolean));
    }
    var canMentions = !!(api && typeof api.resolveMentionsInText === "function");
    function fix(row, field) {
      if (!canMentions || !row || !row[field] || row[field].indexOf("<@") < 0) return null;
      return api.resolveMentionsInText(row[field]).then(function (resolved) {
        row[field] = resolved;
      }).catch(function (err) { console.warn("Bento: resolving mentions failed", err); /* leave as-is */ });
    }
    var jobs = [];
    for (var i = 0; i < rows.length; i++) {
      var r = fix(rows[i], "body_text");
      if (r) jobs.push(r);
      var s = fix(rows[i], "snippet");
      if (s) jobs.push(s);
      var sub = fix(rows[i], "subject");
      if (sub) jobs.push(sub);
    }
    // After mentions resolve, capture this pass's attachment images (S14) and serve them from /api/media.
    return Promise.all(jobs).then(function () {
      return Bento.enrichPhotos(rows, {
        refs: slackPhotoRefs,
        mediaId: bentoSlackMediaId,
        maxPerMsg: SLACK_MAX_PHOTOS_PER_MSG,
        maxPerBatch: SLACK_MAX_PHOTOS_PER_BATCH,
        maxBytes: SLACK_MAX_PHOTO_BYTES,
        cdn: SLACK_CDN,
        diagType: "slack-photos",
        skipped: slackPhotosSkipped,
      });
    });
  }

  Bento.start("slack", scrapeSlack, enrichSlack);
})();

// Pure helpers for node:test (the browser wiring above is guarded off when there is no window).
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    selfDmTo: bentoSlackSelfDmTo,
    urlKey: bentoSlackUrlKey,
    threadGuard: bentoSlackThreadGuard,
    rowUnread: bentoSlackRowUnread,
    wantsThread: bentoSlackWantsThread,
    textLanded: bentoSlackTextLanded,
    stageError: bentoSlackStageError,
    permalink: bentoSlackPermalink,
    linkPlace: bentoSlackLinkPlace,
    mediaId: bentoSlackMediaId,
  };
}
