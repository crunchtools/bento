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

// Whether a sidebar conversation row is UNREAD, pure so it can be unit-tested without a DOM. Slack
// marks an unread row with a "--unread"/"--mention"/"--highlight" class modifier, an aria-label naming
// it unread / a mention / new items, or a visible mention/unread badge (``hasMarker``). Best-effort and
// UNVERIFIED on the live client (selectors shift between Slack versions); a miss only costs a dot, never
// correctness -- the same bar the Messenger/Messages row-unread reads meet.
function bentoSlackRowUnread(className, ariaLabel, hasMarker) {
  if (hasMarker) return true;
  if (/--unread\b|--mention\b|--highlight\b/.test(String(className || ""))) return true;
  var label = String(ariaLabel || "").toLowerCase();
  return label.indexOf("unread") >= 0 || label.indexOf("new item") >= 0 || label.indexOf("mention") >= 0;
}

(function () {
  "use strict";

  // Needs common.js; guard against double-start on re-injection. ``typeof window`` so node:test can
  // require this file for the pure helpers above without the browser wiring running.
  if (typeof window === "undefined" || !window.Bento || window.__bentoSlackStarted) return;
  window.__bentoSlackStarted = true;

  var Bento = window.Bento;
  var q = Bento.q;
  var attr = Bento.attr;
  var text = Bento.text;

  // Max chars for a one-line body preview and for a subject line.
  var SLACK_SNIPPET_LEN = 200;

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
  // container or on a timestamp element within it.
  function tsStringOf(box) {
    var tsEl = q(box, ".c-timestamp") || q(box, "[data-ts]");
    var ts = attr(box, "data-ts") || attr(tsEl, "data-ts");
    if (ts) return ts;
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
      var img = q(pill, "img.c-emoji") || q(pill, "img[data-stringify-emoji]") || q(pill, "img");
      var emoji = img ? emojiShortcode(img) : "";
      if (!emoji) emoji = text(q(pill, ".c-emoji__sprite") || q(pill, ".c-emoji"));
      if (!emoji) continue;
      var count = parseInt(
        text(q(pill, ".c-reaction__count") || q(pill, '[data-qa="reaction_count"]')), 10);
      if (!count || isNaN(count)) count = 1;
      out.push({ emoji: emoji, count: count });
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

  // "dm" (D…), "mpim" (G…, legacy group DM), "channel" (C…), or "" when the id prefix is unknown.
  function conversationType(cid) {
    var id = String(cid || "");
    if (id.charAt(0) === "D") return "dm";
    if (id.charAt(0) === "G") return "mpim";
    if (id.charAt(0) === "C") return "channel";
    return "";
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
      q(document, '[data-qa="slack_kit_list"]') ||
      q(document, ".p-channel_sidebar__list") ||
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
      var marker = !!(
        q(it, '[data-qa="mention_badge"]') ||
        q(it, ".c-mention_badge") ||
        q(it, ".p-channel_sidebar__channel--unread") ||
        q(it, ".p-channel_sidebar__channel--mention")
      );
      rows.push({ cid: cid, unread: bentoSlackRowUnread(it.className, attr(it, "aria-label"), marker) });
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
    // Conversation name, tried from most to least specific.
    var channelName =
      text(q(document, '[data-qa="channel_name"]')) ||
      text(q(document, ".p-view_header__channel-title")) ||
      text(q(document, ".p-classic_nav__model__title__name")) ||
      (document.title || "").replace(/\s*\|.*$/, "").trim();

    // The open conversation's id and type drive BOTH the subject and the grouping, matching the
    // Slack web-API backfill (slack-api.js): a DM/group DM is one conversation bucketed per day, a
    // channel thread stays grouped by its root, a standalone channel message stands alone.
    var convId = conversationId();
    var convType = conversationType(convId);
    // A DM with yourself: every line in it is Scott's own, addressed to "me". Computed once per scrape
    // from the conversation title so every row of a self-DM carries the self signal, not just the one
    // row whose sender name the DOM happened to render (grouped follow-ons omit it). See the helper.
    var selfDmTo = bentoSlackSelfDmTo(convType, channelName, loggedInUserName());
    // Conversation chip (the row descriptor, matching slack-api.js): "#channel" for a channel, "DM"
    // for a 1:1, "Group DM" for an mpim. The row TITLE comes from the thread's root message text
    // (server-side), so the per-message subject stays the message's own first line.
    var convChip = "";
    if (convType === "channel") {
      convChip = channelName ? "#" + channelName : "#channel";
    } else if (convType === "dm") {
      convChip = "DM";
    } else if (convType === "mpim") {
      convChip = "Group DM";
    }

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
        // Grouped follow-on messages omit the sender; keep them if they have
        // text, skip a box that has neither.
        if (!fromName && !bodyText) continue;

        // Own ts: unique per message, the de-dup key and the message id.
        var tsStr = tsStringOf(box);
        var tsNum = parseTs(tsStr);

        // Grouping (source_thread_id), matching slack-api.js:
        //  - DM / group DM: ONE conversation per channel -> the convId alone, so the whole window's
        //    back-and-forth collapses into a single row (like Gmail, one thread per person).
        //  - channel thread (pane open): the pane root ts, so replies collapse onto the root.
        //  - standalone channel message: its own ts.
        //  - unknown conversation type (no usable id): fall back to the old pane-root-or-own-ts.
        var inThread = !!(threadPane && threadPane.contains(box));
        var threadId;
        if ((convType === "dm" || convType === "mpim") && convId) {
          threadId = convId;
        } else if (convType === "channel") {
          threadId = (inThread && threadRootTs) || tsStr || null;
        } else {
          threadId = (inThread && threadRootTs) || tsStr || null;
        }

        var snippet = toSnippet(bodyText);
        var msg = {
          source: "slack",
          // Per-MESSAGE id = this message's own ts string (unique per message).
          source_message_id: tsStr || null,
          // Thread grouping id (see above).
          source_thread_id: threadId,
          from_name: fromName,
          // Best-effort "self" marker (so the server titles a DM by the other party); "" when the
          // sender is unknown (follow-on) or isn't the logged-in user. In a self-DM EVERY line is
          // Scott's own, so mark it self even on a follow-on the DOM left without a sender name.
          from_address: (selfDmTo === "me" || (fromName && fromName === loggedInUserName())) ? "self" : "",
          // Recipient line: "me" for a self-DM (the signal that keeps a note-to-self in the inbox),
          // otherwise left for the web-API backfill / server to resolve from the conversation members.
          to: selfDmTo,
          // Subject = this message's own first line (the ROW title is the thread root's, server-side).
          subject: firstLineOf(bodyText) || channelName || snippet,
          // Conversation descriptor chip ("#channel" / "DM" / "Group DM"); "" when type unknown.
          chip: convChip,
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

        // Emoji reactions under this message (empty array when none; the server preserves any
        // stored reactions when a re-scrape carries none, so this never wipes them).
        msg.reactions = scrapeReactions(box);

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
      messages: messages
    };
  }

  // --- Sending a Slack reply through the open tab's composer ---------------------------
  //
  // Built carefully, per spec: we send ONLY when (a) the open workspace matches the draft and
  // (b) the exact thread is open in the thread pane, (c) the body lands in the composer, and
  // (d) after Enter the composer CLEARS (Slack clears it only on a real send). Any miss fails
  // back so Bento keeps the draft -- never a post to the wrong place, never a false "sent".

  function currentThreadRootTs() {
    var pane =
      q(document, '[data-qa="threads_flexpane"]') ||
      q(document, '[data-qa="thread_messages_list"]') ||
      q(document, ".p-threads_flexpane");
    if (!pane) return null;
    var rootBox = q(pane, '[data-qa="message_container"]') || q(pane, ".c-message_kit__message");
    return rootBox ? tsStringOf(rootBox) : null;
  }

  function slackComposer() {
    return (
      q(document, '[data-qa="message_input"] .ql-editor[contenteditable="true"]') ||
      q(document, '[data-qa="message_input"] [contenteditable="true"]') ||
      q(document, ".ql-editor[contenteditable='true']")
    );
  }

  // Wait until the draft's conversation is open AND its composer is rendered, then call ready(). The
  // worker navigates the tab to the conversation just before this, and Slack paints it asynchronously,
  // so we watch the DOM with a MutationObserver -- NOT a page setTimeout, which Chrome throttles to once
  // a minute in a tab hidden more than five minutes (what stalled Messenger). The worker caps the whole
  // send at SLACK_SEND_TIMEOUT_MS, so if the conversation never settles this observer simply never fires
  // ready and the worker fails the send honestly. An onMiss() short-circuits a definite mismatch
  // (a different workspace) so we fail fast rather than wait out the cap.
  function waitForSlackReady(draft, ready, onMiss) {
    function badWorkspace() {
      var ws = workspaceId();
      var name = workspaceName();
      return !!(draft.account && ws && name && draft.account !== ws && draft.account !== name);
    }
    function isReady() {
      if (!slackComposer()) return false;
      // The guard passing means the open page is the draft's conversation (thread-pane root ts, or the
      // open conversation id); "" == safe to type here.
      return bentoSlackThreadGuard(draft.slack_channel || "", currentThreadRootTs(), conversationId()) === "";
    }
    if (badWorkspace()) { onMiss("a different Slack workspace is open"); return; }
    if (isReady()) { ready(); return; }
    var obs = new MutationObserver(function () {
      if (badWorkspace()) { obs.disconnect(); onMiss("a different Slack workspace is open"); return; }
      if (isReady()) { obs.disconnect(); ready(); }
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
  }

  function composeAndSend(draft, resolve) {
      // Content-free per-stage counters mirrored into the worker's slack-send diag (flags only, never any
      // message text): they show exactly which DOM stage a send reached when it stalls.
      var diag = { editorFound: 0, textVerified: 0, sendClicked: 0, bubbleSeen: 0 };
      // Re-verify the open conversation immediately before typing: the DOM can move between the observer
      // firing ready and this running, so the guard is the last line of defence against a wrong-place post.
      var guardErr = bentoSlackThreadGuard(
        draft.slack_channel || "", currentThreadRootTs(), conversationId());
      if (guardErr) { resolve({ ok: false, error: guardErr, diag: diag }); return; }
      var box = slackComposer();
      if (!box) { resolve({ ok: false, error: "Slack composer not found", diag: diag }); return; }
      diag.editorFound = 1;
      var body = draft.body || "";
      box.focus();
      try {
        document.execCommand("selectAll", false, null);
        document.execCommand("insertText", false, body);
      } catch (e) {
        resolve({ ok: false, error: "could not type into Slack", diag: diag });
        return;
      }
      setTimeout(function () {
        var got = box.innerText || box.textContent || "";
        if (body.trim() && got.indexOf(body.trim().slice(0, 24)) === -1) {
          resolve({ ok: false, error: "text did not land in the Slack composer", diag: diag });
          return;
        }
        diag.textVerified = 1;
        ["keydown", "keypress", "keyup"].forEach(function (type) {
          box.dispatchEvent(new KeyboardEvent(type, {
            bubbles: true, cancelable: true, key: "Enter", code: "Enter", keyCode: 13, which: 13
          }));
        });
        diag.sendClicked = 1;
        // Post-condition: Slack clears the composer only when it actually sent.
        setTimeout(function () {
          var after = (slackComposer() || {}).innerText || "";
          if (after.trim()) {
            resolve({ ok: false, error: "Slack did not accept the send (composer not cleared)", diag: diag });
          } else {
            diag.bubbleSeen = 1;
            resolve({ ok: true, error: "", diag: diag });
          }
        }, 900);
      }, 400);
  }

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_SEND_SLACK") return;
    // Wait for Bento's own navigation to land the draft's conversation + composer (observer-driven),
    // then type. waitForSlackReady + composeAndSend's re-check are the backstop: we only ever type once
    // the open page IS the draft's conversation, so a mis-navigation can never post to the wrong place.
    var draft = message.draft || {};
    waitForSlackReady(draft,
      function () { composeAndSend(draft, function (r) { sendResponse(r); }); },
      function (err) { sendResponse({ ok: false, error: err, diag: { editorFound: 0, textVerified: 0, sendClicked: 0, bubbleSeen: 0 } }); });
    return true; // async response
  });

  // Enrich hook: resolve "<@U…>" id-mentions (e.g. a Google Drive bot's "<@U05959XB14Y>") to
  // "@DisplayName" before the batch is sent, using slack-api.js's shared resolver (same content-script
  // world, its own users.info cache). Best-effort and always resolves: no API, no network, or a failed
  // lookup just leaves the row's text as-is. Runs only on real scrapes (common.js skips enrich on
  // sweep force-sends, which Slack never uses).
  function enrichSlack(rows) {
    var api = window.BentoSlackApi;
    if (!api || typeof api.resolveMentionsInText !== "function") return Promise.resolve();
    function fix(row, field) {
      if (!row || !row[field] || row[field].indexOf("<@") < 0) return null;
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
    return Promise.all(jobs);
  }

  Bento.start("slack", scrapeSlack, enrichSlack);
})();

// Pure helpers for node:test (the browser wiring above is guarded off when there is no window).
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    selfDmTo: bentoSlackSelfDmTo,
    bentoSlackThreadGuard: bentoSlackThreadGuard,
    bentoSlackRowUnread: bentoSlackRowUnread,
  };
}
