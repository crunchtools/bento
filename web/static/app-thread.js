// Bento web app — thread view: thread detail, Gmail-style message cards, Slack mrkdwn rendering. Split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js
// parts. Shared state is in app-state.js (loaded first).
"use strict";

  // --- Thread detail -------------------------------------------------------

  // Optimistic chat sends awaiting their harvested bubble, keyed by thread_id -> [{id, body, ts, failed}].
  // A Messenger/Slack reply shows at once as a pending bubble; bentoPendingToShow reconciles it away once the
  // real bubble (same body) turns up in the thread (a2795 live-QE #1/#14).
  const pendingByThread = {};
  // Drafts that have had a bubble on this page, so a stale Drafts list never brings back one he retried,
  // edited or dismissed.
  const bubbledDrafts = new Set();

  // The bubble a Messenger direct reply targets: {smid, snippet} (a2795 M04), or null for a plain reply. Set
  // by a message card's Reply; shows a "Replying to <snippet>" bar over the inline composer, drives Messenger's
  // own Reply on that bubble, and is cleared on send, cancel, or leaving the thread.
  let replyTarget = null;

  function setViewMode(mode) {
    // Switching tabs within the same thread keeps the scroll position and which messages are
    // expanded (Prime's spec); a fresh thread open (renderedThreadId differs) takes the defaults.
    const sameThread = currentThread && renderedThreadId === currentThread.thread_id;
    const prevOpen = sameThread ? captureCardOpenState() : null;
    const prevScroll = sameThread && detailContent ? detailContent.scrollTop : 0;
    viewMode = mode;
    const summarySelected = mode === "summary";
    toggleSummary.classList.toggle("pf-m-selected", summarySelected);
    toggleOriginal.classList.toggle("pf-m-selected", !summarySelected);
    toggleSummary.setAttribute("aria-pressed", String(summarySelected));
    toggleOriginal.setAttribute("aria-pressed", String(!summarySelected));
    renderDetailBody();
    renderedThreadId = currentThread ? currentThread.thread_id : "";
    if (prevOpen) restoreCardOpenState(prevOpen);
    if (sameThread && detailContent) detailContent.scrollTop = prevScroll;
    // Generate summaries lazily, only when Summary is shown and a message still lacks one — so a
    // conversation that opens on Original (e.g. Slack) never spends a model call it won't display.
    // Never for an account whose provider has no key (personal + no OpenRouter key): no AI call.
    if (summarySelected && currentThread && threadHasUnsummarizedMessage()
        && accountAiEnabled(currentThread.account)) {
      renderDetailSummary(currentThread.thread_id);
    }
  }

  // Which message cards are currently expanded, by order, so a re-render (tab toggle, summary
  // landing) can put them back exactly as the reader left them.
  function captureCardOpenState() {
    return Array.prototype.map.call(
      detailContent.querySelectorAll(".bento-msg"),
      function (card) { return card.classList.contains("is-open"); }
    );
  }
  function restoreCardOpenState(flags) {
    const cards = detailContent.querySelectorAll(".bento-msg");
    for (let i = 0; i < cards.length && i < flags.length; i++) {
      cards[i].classList.toggle("is-open", flags[i]);
      cards[i].classList.toggle("is-collapsed", !flags[i]);
    }
  }

  // The union of label objects across every message in the open thread.
  function threadLabelObjects(messages) {
    const seen = new Map();
    (messages || []).forEach(function (m) {
      (m.labels || []).forEach(function (l) {
        if (l && l.id != null && !seen.has(l.id)) seen.set(l.id, l);
      });
    });
    return Array.from(seen.values());
  }

  // Render the persistent labels bar at the top of the open thread (both view
  // modes). Chips reflect the thread's current labels; the button edits them.
  function renderDetailLabelsBar() {
    detailLabels.textContent = "";
    if (!currentThread) return;
    const messages = currentThread.messages || [];
    // Chips only: the duplicate "Labels" link that used to sit here above the toolbar is dropped;
    // label editing lives in the message toolbar's Labels action (in the ⋮ overflow on narrow).
    const chips = labelChipRow(threadLabelObjects(messages));
    detailLabels.appendChild(chips);
  }

  // --- Gmail-like thread detail ---------------------------------------------

  // A relative-age phrase for a date ("17 hours ago", "just now", "3 days ago"), or "" if the
  // date doesn't parse. Mirrors Gmail's parenthetical next to the absolute time.
  function relativeTime(timestamp, fallback) {
    const d = parseDate(timestamp) || parseDate(fallback);
    if (!d) return "";
    let secs = Math.round((Date.now() - d.getTime()) / 1000);
    const future = secs < 0;
    secs = Math.abs(secs);
    const units = [
      ["year", 31536000], ["month", 2592000], ["day", 86400],
      ["hour", 3600], ["minute", 60],
    ];
    for (let i = 0; i < units.length; i++) {
      const n = Math.floor(secs / units[i][1]);
      if (n >= 1) {
        const phrase = n + " " + units[i][0] + (n === 1 ? "" : "s");
        return future ? "in " + phrase : phrase + " ago";
      }
    }
    return "just now";
  }

  // The card's right-hand time: "6:05 AM (17 hours ago)". Absolute clock time (today) or a short
  // date (older), plus the relative age in parentheses.
  function cardTimeText(timestamp, fallback) {
    const abs = formatDetailDate(timestamp, fallback);
    const rel = relativeTime(timestamp, fallback);
    return rel ? abs + " (" + rel + ")" : abs;
  }

  // Message HTML is UNTRUSTED email. It is only ever rendered inside a sandboxed iframe whose
  // sandbox withholds allow-scripts, so no script in the email can run. allow-same-origin is set
  // ONLY so the parent can read the rendered body height to auto-size the frame (no inner
  // scrollbar); without scripts, same-origin grants the email nothing it can act on.
  function looksLikeEscapedWrapper(html) {
    const s = (html || "").trimStart();
    // The old "Original Message" wrapper stored escaped markup; treat "&lt;...", "&amp;" etc. as
    // not-real-HTML so we fall back to the plain-text body instead of showing escaped source.
    if (!s) return true;
    if (s.slice(0, 200).indexOf("&lt;") !== -1 && s.indexOf("<") === -1) return true;
    return false;
  }

  function wrapEmailHtml(html, allowImages, dark) {
    // Dark mode recolors the email like Gmail's app, in pure CSS (the sandbox runs no scripts):
    // invert the whole document (light bg -> dark, dark text -> light) with hue-rotate(180deg) to
    // keep hues recognisable, then re-invert image-only carriers so photos and logos keep their
    // colors. We do NOT re-invert background-image/`background=` elements: re-inverting a whole
    // element also un-inverts its own text, which would leave a cell with a background showing dark,
    // unreadable text -- losing the bg image's colors but keeping text readable is the right trade.
    // The iframe element's own backdrop is darkened in app.css (.pf-v6-theme-dark); the body default
    // color #151515 inverts to near-white so uncolored text stays readable.
    const darkStyle = dark
      ? "html{color-scheme:dark;filter:invert(1) hue-rotate(180deg);}" +
        "img,picture,video,svg image{filter:invert(1) hue-rotate(180deg);}"
      : "";
    const style =
      "<style>html,body{margin:0;padding:0;}" +
      "body{font:14px/1.5 Arial,Helvetica,sans-serif;color:#151515;" +
      "word-wrap:break-word;overflow-wrap:break-word;}" +
      "img{max-width:100%;height:auto;}" +
      "table{max-width:100%;}" +
      "*{max-width:100%;box-sizing:border-box;}" +
      darkStyle + "</style>";
    // Content-Security-Policy inside the srcdoc is the real image gate (defence-in-depth with the
    // script-free sandbox): remote images and trackers are refused unless Scott chose "Show images"
    // for this sender. Inline images (data:, cid:) always load; scripts are 'none' regardless.
    // Remote fetches (images AND fonts) are a tracking channel: a remote @font-face load phones
    // home just like a remote image and reveals the open. Gate BOTH on the per-sender "Show images"
    // consent -- only then may https: resources load; otherwise fonts, like images, stay local.
    const imgSrc = allowImages ? "https: data: cid:" : "data: cid:";
    const fontSrc = allowImages ? "data: https:" : "data:";
    const csp =
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; " +
      "img-src " + imgSrc + "; style-src 'unsafe-inline'; font-src " + fontSrc + "; " +
      "media-src data:; script-src 'none'\">";
    return "<!doctype html><html><head><meta charset=\"utf-8\">" + csp +
      "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
      "<base target=\"_blank\">" + style + "</head><body>" + (html || "") + "</body></html>";
  }

  // Remember Scott's "Show images" choice per sender address (local only).
  function imagesPrefKey(addr) { return "bentoShowImages:" + (addr || "").toLowerCase(); }
  function senderAllowsImages(addr) {
    try { return localStorage.getItem(imagesPrefKey(addr)) === "1"; } catch (e) { console.warn("Bento: reading image pref failed", e); return false; }
  }
  function rememberSenderImages(addr) {
    try { localStorage.setItem(imagesPrefKey(addr), "1"); } catch (e) { void e; }
  }
  // Whether the HTML references any remote image/background (so we only show the bar when relevant).
  function htmlHasRemoteImages(html) {
    return /\bsrc\s*=\s*["']?\s*https?:/i.test(html) ||
      /background(-image)?\s*[:=][^;"')]*https?:/i.test(html);
  }

  // Current detail iframes, so a window resize can re-measure their heights.
  let detailFrames = [];
  function measureFrame(iframe) {
    try {
      const doc = iframe.contentDocument;
      const h = doc && doc.body ? doc.body.scrollHeight : 0;
      if (h) iframe.style.height = Math.min(h + 16, 20000) + "px";
    } catch (e) {
      // Shouldn't happen (allow-same-origin), but never throw over a body we can't measure.
      console.warn("Bento: couldn't measure frame height", e);
    }
  }
  let resizeHooked = false;
  function hookFrameResize() {
    if (resizeHooked) return;
    resizeHooked = true;
    window.addEventListener("resize", function () {
      detailFrames.forEach(measureFrame);
    });
  }

  // Render one message's body into `host`: the HTML email in a sandboxed iframe (auto-sized), or
  // the plain-text body when there's no usable HTML. Never injects HTML anywhere but the iframe.
  function renderMessageBody(m, host) {
    // Once Bento renders the picture itself, the attachment placeholder ("One image attached") is redundant
    // noise above it, so drop it when the message carries photos -- show only the image (a2795 media). Guarded
    // by m.photos so a message without a captured image still shows its text, and by the KIND predicate so a
    // genuine caption is never hidden.
    if (m.photos && m.photos.length && bentoIsMediaPlaceholder(m.body_text)) return;
    const html = m.body_html || "";
    if (html && !looksLikeEscapedWrapper(html)) {
      const addr = (m.from_address || "").toLowerCase();
      const allowImages = senderAllowsImages(addr);
      // "Show images" bar: only when images are blocked AND the message actually has remote ones.
      if (!allowImages && htmlHasRemoteImages(html)) {
        const imagesBar = el("div", "bento-images-bar");
        imagesBar.appendChild(el("span", "bento-images-bar__text", "Images in this message are blocked."));
        const show = el("button", "pf-v6-c-button pf-m-link pf-m-inline", "Show images");
        show.type = "button";
        show.addEventListener("click", function () {
          if (addr) rememberSenderImages(addr);
          host.textContent = ""; // re-render this message's body with images enabled
          renderMessageBody(m, host);
        });
        imagesBar.appendChild(show);
        host.appendChild(imagesBar);
      }
      const iframe = document.createElement("iframe");
      iframe.className = "bento-message__frame";
      // NO allow-scripts: email JS never runs. allow-popups lets a link open (the srcdoc's base is
      // target=_blank), and escape-sandbox gives the opened page a normal tab, not this sandbox.
      iframe.setAttribute("sandbox", "allow-same-origin allow-popups allow-popups-to-escape-sandbox");
      iframe.setAttribute("title", "Message content");
      iframe.setAttribute("scrolling", "no");
      const dark = document.documentElement.classList.contains("pf-v6-theme-dark");
      iframe.srcdoc = wrapEmailHtml(html, allowImages, dark);
      iframe.addEventListener("load", function () { measureFrame(iframe); });
      host.appendChild(iframe);
      detailFrames.push(iframe);
      hookFrameResize();
      return;
    }
    // Plain-text fallback (pre-wrap keeps line breaks, proportional font).
    let text = (m.body_text || "").trim() || (m.snippet || "").trim();
    // Slack bodies carry mrkdwn: render it to safe DOM nodes (links/bold/italic/code), never innerHTML.
    if (m.source === "slack") {
      const body = el("div", "bento-message__body bento-message__body--mrkdwn");
      if (!text) text = "(no message text)";
      body.appendChild(mrkdwnFragment(text));
      host.appendChild(body);
      return;
    }
    const body = el("div", "bento-message__body");
    if (!text) text = m.files && m.files.length ? "(no message text)"
      : "Only the preview was captured; open Gmail to fetch the full message.";
    appendLinkified(text, body);
    host.appendChild(body);
  }

  // Append text to parent with every bare http(s) URL as a link that opens in a new tab. Text nodes
  // and a.href only, never innerHTML; the regex admits only http(s), so no javascript: href. A
  // trailing ) . , ; : ! ? or quote is left out of the link, the way mail clients do.
  function appendLinkified(text, parent) {
    const RE = /https?:\/\/[^\s<>"']+/g;
    let last = 0;
    let m;
    while ((m = RE.exec(text)) !== null) {
      const url = m[0].replace(/[).,;:!?\]]+$/, "");
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      const a = el("a", "bento-mrkdwn__link", url);
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      parent.appendChild(a);
      last = m.index + url.length;
      RE.lastIndex = last;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  // --- Slack mrkdwn -> safe DOM --------------------------------------------
  // Convert Slack's mrkdwn to a DocumentFragment of text/anchor/strong/em/code/pre nodes. NEVER uses
  // innerHTML on message-derived strings. Handles ```blocks```, `code`, <url|label>, <url>, <#C|name>,
  // <@U|name>, *bold*, _italic_. Newlines are preserved by CSS (white-space: pre-wrap on the body).
  function mrkdwnFragment(raw) {
    const frag = document.createDocumentFragment();
    const parts = String(raw == null ? "" : raw).split("```");
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 1) {
        // Odd segments sit between a pair of ``` fences: a code block.
        const pre = el("pre", "bento-mrkdwn__pre");
        pre.appendChild(el("code", null, slackUnescape(parts[i].replace(/^\n/, "").replace(/\n$/, ""))));
        frag.appendChild(pre);
      } else if (parts[i]) {
        parseMrkdwnInline(parts[i], frag);
      }
    }
    return frag;
  }

  // Slack escapes &, < and > in message text as &amp; &lt; &gt; (so a typed "<" can't pass for one
  // of its <...> entities). Decoded only in text that is already parsed, and always set as text.
  function slackUnescape(text) {
    return String(text).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  }

  // One Slack <...> entity -> a link node (URLs only) or plain text (channels/users/unknown).
  function mrkdwnEntity(inner) {
    const pipe = inner.indexOf("|");
    const head = slackUnescape(pipe >= 0 ? inner.slice(0, pipe) : inner);
    const label = slackUnescape(pipe >= 0 ? inner.slice(pipe + 1) : "");
    if (head.charAt(0) === "#") return document.createTextNode("#" + (label || head.slice(1)));
    if (head.charAt(0) === "@") return document.createTextNode("@" + (label || head.slice(1)));
    if (/^(https?:\/\/|mailto:)/i.test(head)) {
      const a = el("a", "bento-mrkdwn__link", label || head);
      a.href = head; // scheme already vetted; a.href never set to javascript:
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      return a;
    }
    return document.createTextNode(label || head); // unknown entity -> raw text, never a bad href
  }

  // Inline mrkdwn (outside code blocks). Recurses into bold/italic. Appends text nodes (with their
  // newlines intact) between tokens; a malformed token simply stays literal text.
  function parseMrkdwnInline(text, parent) {
    // Entities and `code` first (code is literal — never re-parsed for bold/italic). Then *bold*,
    // _italic_, ~strike~, but ONLY at word boundaries, Slack's rule: the marker can't be flanked by a
    // word character, so underscores/asterisks inside a token (5.14.0-427.el9_4.x86_64, PREEMPT_DYNAMIC)
    // stay literal. \w here includes '_', so a '_' mid-identifier never opens italics.
    const RE = new RegExp(
      "<([^>]+)>" +
      "|`([^`]+)`" +
      "|(?<![\\w])\\*(\\S(?:[^*\\n]*\\S)?)\\*(?![\\w])" +
      "|(?<![\\w])_(\\S(?:[^_\\n]*\\S)?)_(?![\\w])" +
      "|(?<![\\w])~(\\S(?:[^~\\n]*\\S)?)~(?![\\w])",
      "g"
    );
    let last = 0;
    let m;
    while ((m = RE.exec(text)) !== null) {
      if (m.index > last) appendLinkified(slackUnescape(text.slice(last, m.index)), parent);
      if (m[1] !== undefined) {
        parent.appendChild(mrkdwnEntity(m[1]));
      } else if (m[2] !== undefined) {
        parent.appendChild(el("code", "bento-mrkdwn__code", slackUnescape(m[2])));
      } else if (m[3] !== undefined) {
        const strong = el("strong");
        parseMrkdwnInline(m[3], strong);
        parent.appendChild(strong);
      } else if (m[4] !== undefined) {
        const em = el("em");
        parseMrkdwnInline(m[4], em);
        parent.appendChild(em);
      } else if (m[5] !== undefined) {
        const del = el("del");
        parseMrkdwnInline(m[5], del);
        parent.appendChild(del);
      }
      last = RE.lastIndex;
    }
    if (last < text.length) appendLinkified(slackUnescape(text.slice(last)), parent);
  }

  // The emoji reaction pills under a message (Slack reactions, Gmail reaction parts). Each pill is
  // an emoji glyph (or an unconverted custom :shortcode:) and its count. textContent-safe: every
  // value is set as text, never innerHTML. Renders nothing when the message has no reactions.
  // Queue a Messenger reaction add/removal for message ``m``: show the change on the pill at once, then POST,
  // rolling back if the queue refuses. Shared by the react picker and a click on a reaction pill, so both toggle
  // (a2795 C02). ``remove`` true removes the emoji, false adds Scott's.
  function sendReaction(m, emoji, remove) {
    if (!currentThread || !m || !bentoReactsHere(m.source) || !emoji) return;
    const smid = bareMessageId(m);
    if (!smid) return;
    const prev = m.reactions;
    m.reactions = remove ? bentoRemoveReaction(m.reactions, emoji)
      : bentoAddReaction(m.reactions, emoji, m.source === "slack" ? BENTO_REACTIONS.slack : null);
    renderDetailBody();
    postJSON("/api/messenger/react", { thread_id: currentThread.thread_id, source_message_id: smid, emoji: emoji, remove: remove })
      .then(watchReaction)
      .catch(function (err) {
        console.warn("Bento: react failed", err);
        m.reactions = prev;
        renderDetailBody();
        showToast(remove ? "Couldn't remove that reaction." : "Couldn't add that reaction.", "danger");
      });
  }

  // "Alice", "Alice and Bob", "Alice, Bob and Carol" \u2014 the reactor list for a reaction's hover tooltip.
  function reactorList(names) {
    if (names.length === 1) return names[0];
    if (names.length === 2) return names[0] + " and " + names[1];
    return names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
  }

  // Who reacted with what, the panel a tap on a reaction opens (like Messenger's Reactions sheet): one line per
  // emoji with the people who picked it where the source carries them, else just the count. Text only.
  function reactionDetails(m, panel) {
    const reactions = (m && m.reactions) || [];
    const showReactors = bentoReactionReactors(m.source);
    reactions.forEach(function (r) {
      if (!r || !r.emoji) return;
      const names = showReactors && Array.isArray(r.reactors)
        ? r.reactors.filter(function (n) { return typeof n === "string" && n; })
        : [];
      const count = parseInt(r.count, 10) || 1;
      let who = names.length ? reactorList(names) : "";
      if (!who) who = r.mine && count === 1 ? "You" : count + (count === 1 ? " person" : " people");
      const line = el("div", "bento-reactdetail__row");
      line.appendChild(el("span", "bento-reactdetail__emoji", String(r.emoji)));
      line.appendChild(el("span", "bento-reactdetail__who", who));
      panel.appendChild(line);
    });
  }

  // The reactions on a message, as one cluster tucked over the card's bottom-right corner (Messenger's
  // placement). A tap or click shows who reacted; adding or changing a reaction is the React menu's job (or a
  // long press on the message on a phone), never the cluster's. textContent-safe throughout.
  function renderReactions(m, host) {
    const reactions = (m && m.reactions) || [];
    if (!reactions.some(function (r) { return r && r.emoji; })) return;
    const row = el("div", "bento-msg__reactions");
    const pill = el("button", "bento-reaction" + (reactions.some(function (r) { return r && r.mine; }) ? " is-mine" : ""));
    pill.type = "button";
    let total = 0;
    reactions.forEach(function (r) {
      if (!r || !r.emoji) return;
      pill.appendChild(el("span", "bento-reaction__emoji", String(r.emoji)));
      total += parseInt(r.count, 10) || 1;
    });
    if (total > 1) pill.appendChild(el("span", "bento-reaction__count", String(total)));
    pill.setAttribute("aria-label", "Show who reacted");
    pill.setAttribute("aria-expanded", "false");
    const panel = el("div", "bento-overflow__menu bento-reactdetail");
    panel.hidden = true;
    reactionDetails(m, panel);
    function onDocClick() { close(); }
    function close() {
      panel.hidden = true;
      pill.setAttribute("aria-expanded", "false");
      document.removeEventListener("click", onDocClick);
    }
    pill.addEventListener("click", function (e) {
      e.stopPropagation();
      if (!panel.hidden) { close(); return; }
      panel.hidden = false;
      pill.setAttribute("aria-expanded", "true");
      document.addEventListener("click", onDocClick);
    });
    row.appendChild(pill);
    row.appendChild(panel);
    host.classList.add("has-reactions");
    host.appendChild(row);
  }

  // A long press on a message (touch only) opens its React menu, the phone's way to react (Messenger's
  // gesture). A move or an early lift cancels it, so scrolling never reacts.
  function bindLongPressReact(card, picker) {
    let timer = 0;
    let fired = false;
    function cancel() { clearTimeout(timer); timer = 0; }
    card.addEventListener("touchstart", function (e) {
      if (e.touches.length !== 1 || e.target.closest("button, a, input, textarea")) return;
      fired = false;
      cancel();
      timer = setTimeout(function () { timer = 0; fired = true; picker.bentoOpen(); }, 500);
    }, { passive: true });
    card.addEventListener("touchmove", cancel, { passive: true });
    card.addEventListener("touchcancel", cancel);
    card.addEventListener("touchend", function (e) {
      cancel();
      if (fired) { e.preventDefault(); fired = false; }
    });
    card.addEventListener("contextmenu", function (e) { if (fired || timer) e.preventDefault(); });
  }

  // One attachment tile: a link share's card with its picture, a video's still under a play badge, or a labelled placeholder.
  // Every string goes in as text, and the address was limited to http(s) before it got here.
  function mediaTile(tile) {
    const box = el(tile.url ? "a" : "div", "bento-msg__media bento-msg__media--" + tile.kind);
    if (tile.url) {
      box.href = tile.url;
      box.target = "_blank";
      box.rel = "noopener noreferrer";
    }
    const art = el("span", "bento-msg__media-art");
    if (tile.thumb) {
      const img = el("img", "bento-msg__media-thumb");
      img.src = tile.thumb;
      img.loading = "lazy";
      img.alt = "";
      art.appendChild(img);
    }
    if (!tile.thumb || tile.kind === "video") { // a link's picture speaks for itself
      const badge = el("span", "bento-msg__media-badge");
      badge.appendChild(svgIcon(tile.kind));
      art.appendChild(badge);
    }
    box.appendChild(art);
    const words = el("span", "bento-msg__media-words");
    words.appendChild(el("span", "bento-msg__media-label", tile.label));
    words.appendChild(el("span", "bento-msg__media-detail", tile.detail));
    box.appendChild(words);
    return box;
  }

  // Inline photos attached to a message (Google Messages SMS/RCS images). Each entry is
  // { id, mime, url } where url is a same-origin Bento endpoint serving the image bytes. The url is
  // set via img.src (a DOM property, never innerHTML) and the bytes stay private — never logged.
  // Renders nothing when the message has no photos.
  function renderPhotos(m, host) {
    const photos = (m && m.photos) || [];
    if (!photos.length) return;
    const gallery = el("div", "bento-msg__photos");
    for (let i = 0; i < photos.length; i++) {
      const p = photos[i] || {};
      if (!p.url) continue;
      const img = el("img", "bento-msg__photo");
      img.src = p.url; // same-origin media endpoint; set as a property, never innerHTML
      img.loading = "lazy";
      img.alt = "Photo"; // no caption text available
      gallery.appendChild(img);
    }
    if (gallery.childNodes.length) host.appendChild(gallery);
  }

  // The round avatar for a message's sender (coloured initial). Gmail-style: each PARTICIPANT gets a
  // stable colour hashed from their identity (account colours excluded), while Scott's own messages
  // take the account colour — so a conversation reads as a dialogue, not one flat colour.
  function messageAvatar(m) {
    const account = m.account || (currentThread && currentThread.account) || "";
    const bg = senderColor(m, account);
    // Scott's own cards take the configured self-avatar initial (his name/username, or a manual letter),
    // the same letter on every source; every other sender keeps their own first letter.
    let initial;
    if (isOwnMessage(m, account)) {
      initial = selfInitial();
    } else {
      const who = (m.from_name || m.from_address || "?").trim();
      initial = (who.replace(/^[^A-Za-z0-9]+/, "")[0] || "?").toUpperCase();
    }
    const av = el("span", "bento-avatar bento-msg__avatar", initial);
    av.style.backgroundColor = bg;
    // Pick dark/light text from the background's luminance so the initial stays readable on any account
    // colour -- a white Messenger account no longer shows a blank disc.
    av.style.color = bentoAvatarTextColor(bg);
    av.setAttribute("aria-hidden", "true");
    return addAvatarPhoto(av, m.avatar_url);
  }

  // An inert small icon button for a message card (emoji/⋮ etc.).
  function cardIcon(glyph, ariaLabel, onClick) {
    const btn = el("button", "pf-v6-c-button pf-m-plain pf-m-small bento-msg__icon");
    btn.type = "button";
    btn.setAttribute("aria-label", ariaLabel);
    btn.title = ariaLabel;
    // glyph may be an SVG node (preferred) or a legacy text glyph string.
    if (glyph && glyph.nodeType) {
      btn.appendChild(glyph);
    } else {
      const g = el("span", "bento-icon", glyph);
      g.setAttribute("aria-hidden", "true");
      btn.appendChild(g);
    }
    if (onClick) btn.addEventListener("click", function (e) { e.stopPropagation(); onClick(e); });
    else btn.addEventListener("click", function (e) { e.stopPropagation(); });
    return btn;
  }

  // The six quick reactions per source, matching the server's *_REACTIONS and the extension's menu (the heart
  // is the bare U+2764, no VS16). Kept in step with both so a picked emoji matches a live menu item.
  const BENTO_REACTIONS = {
    messenger: ["❤", "😆", "😮", "😢", "😡", "👍"],
    messages: ["👍", "❤", "😂", "😮", "😢", "😡"],
    slack: ["👍", "❤️", "😂", "🎉", "👀", "✅"],
    linkedin: ["👍", "❤", "👏", "😂", "😮", "😊"],
  };

  // Whether Bento can offer a react picker for this source: a fixed quick set (the chat sources) or a free
  // single-emoji input where the source takes any emoji (Gmail, reaction_set "any"). A source declaring react
  // native but neither is left without a button (bentoReactionSet off the declaration, never a source name).
  function bentoReactsHere(source) {
    return !!BENTO_REACTIONS[source] || bentoReactionSet(source) === "any";
  }

  // A message's id as its own service knows it, without Bento's "<source>:" in front.
  function bareMessageId(m) {
    return String(m.message_id || "").replace(m.source + ":", "");
  }

  // The react menu for a source that takes any single emoji (Gmail): a free emoji input, validated with
  // is_single_emoji (the same rule as the server, which stays the authority on the POST). Enter or the Add
  // button submits; a non-emoji is refused inline rather than sent. Gmail reactions are add-only, so this
  // never toggles one off (the server refuses a remove with 409). Built into the open/close menu like the
  // quick set, so a message, a close, and the outside-click behaviour all match.
  function anyEmojiMenu(m, menu, close) {
    const smid = bareMessageId(m);
    const row = el("div", "bento-react__anyrow");
    const input = el("input", "bento-react__anyinput");
    input.type = "text";
    input.setAttribute("aria-label", "Type an emoji to react with");
    input.setAttribute("maxlength", "16"); // one emoji grapheme, with room for VS16/ZWJ sequences
    const add = el("button", "bento-overflow__item bento-react__anyadd", "Add");
    add.type = "button";
    const err = el("div", "bento-react__anyerr");
    err.hidden = true;
    function submit() {
      const emoji = (input.value || "").trim();
      if (!bentoIsSingleEmoji(emoji)) { err.textContent = "Pick a single emoji."; err.hidden = false; return; }
      close();
      if (!currentThread || !smid) return;
      sendReaction(m, emoji, false); // add-only; never a toggle-off for Gmail
    }
    add.addEventListener("click", function (e) { e.stopPropagation(); submit(); });
    input.addEventListener("keydown", function (e) {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); submit(); }
    });
    input.addEventListener("click", function (e) { e.stopPropagation(); });
    row.appendChild(input);
    row.appendChild(add);
    menu.appendChild(row);
    menu.appendChild(err);
  }

  // The per-message react control. For a source with a fixed quick set (Messenger, a text, Slack, LinkedIn)
  // the icon opens a small menu of the six quick reactions; picking one POSTs it, and the extension mirrors
  // it (into the source, dry-run until confirmed). For a source that takes any single emoji (Gmail) it opens
  // a free emoji input instead. Any other source is greyed with its reason before this is reached. Mirrors
  // overflowMenu's open/outside-click close.
  function reactionPicker(m) {
    const wrap = el("div", "bento-overflow bento-msg__react");
    const btn = cardIcon(svgIcon("react"), "React", null);
    const menu = el("div", "bento-overflow__menu");
    menu.hidden = true;
    function onDocClick() { close(); }
    function close() { menu.hidden = true; document.removeEventListener("click", onDocClick); }
    const smid = bareMessageId(m);
    if (!BENTO_REACTIONS[m.source] && bentoReactionSet(m.source) === "any") {
      anyEmojiMenu(m, menu, close);
    } else BENTO_REACTIONS[m.source].forEach(function (emoji) {
      const mi = el("button", "bento-overflow__item bento-react__emoji");
      mi.type = "button";
      mi.setAttribute("aria-label", "React " + emoji);
      mi.appendChild(el("span", "bento-icon", emoji));
      mi.addEventListener("click", function (e) {
        e.stopPropagation();
        close();
        if (!currentThread || !smid) return;
        // Clicking an emoji Scott himself reacted with toggles it OFF (matches Messenger); any other adds it.
        // Ownership is the store's "mine" flag, NOT mere presence, so a scraped aggregate pill adds his rather
        // than removing a shared one (bentoReactionIsMine, gatehouse r5089059478). sendReaction does
        // the optimistic update, POST and rollback; the pill click shares it.
        sendReaction(m, emoji, bentoReactionIsMine(m.reactions, emoji));
      });
      menu.appendChild(mi);
    });
    function open() { menu.hidden = false; document.addEventListener("click", onDocClick); }
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (menu.hidden) open();
      else close();
    });
    wrap.bentoOpen = function () { if (menu.hidden) setTimeout(open, 0); };
    wrap.appendChild(btn);
    wrap.appendChild(menu);
    return wrap;
  }

  // A control that can't work here: greyed, with the reason on hover and for screen readers.
  function greyedIcon(icon, label, reason) {
    const btn = cardIcon(svgIcon(icon), label + " — " + reason, null);
    btn.disabled = true;
    return btn;
  }

  // One message card. Earlier messages in a multi-message thread start collapsed (a single line:
  // sender · snippet · date) and expand on click; the newest stays open.
  function renderMessageCard(m, expanded, summaryMode) {
    // A chat message (Slack/Messages/Messenger/LinkedIn) always renders expanded: a chat log reads as
    // a run of open bubbles, not a stack of collapsed preview lines. Keyed off the source predicate,
    // never a single source literal, so every chat mirror behaves the same (bento#48 is the fuller view).
    if (bentoIsChatSource(m.source)) expanded = true;
    const card = el("div", "bento-msg" + (expanded ? " is-open" : " is-collapsed"));

    const head = el("div", "bento-msg__head");
    head.appendChild(messageAvatar(m));

    const idblock = el("div", "bento-msg__idblock");
    const nameRow = el("div", "bento-msg__namerow");
    const name = (m.from_name || "").trim();
    const addr = (m.from_address || "").trim();
    nameRow.appendChild(el("span", "bento-msg__name", name || addr || "(unknown sender)"));
    // Chat sources have no email addresses; from_address is only ever the internal "self" marker (or
    // a phone number for Messages), so never render it as an address (it would show "<self>" on
    // Scott's own messages).
    if (addr && name && !bentoIsChatSource(m.source)) {
      nameRow.appendChild(el("span", "bento-msg__addr", "<" + addr + ">"));
    }
    idblock.appendChild(nameRow);

    // "to me ▾" — Gmail's recipients line, toggling the From/To/Date/Subject detail rows. The To/Cc
    // addresses are the recipients; CSS hides the line (and the action icons) while the card is
    // collapsed and shows the lot on the open card. It renders only when there is a recipient to name
    // (recipientHint → "" otherwise), and NOT on Messages (text) bubbles: a text to "me" is just noise
    // there, the contact already names the conversation. Gmail and Slack keep it (the shared email-shaped
    // presentation, a2769); only Google Messages omits it.
    const isChat = bentoIsChatSource(m.source);
    const hint = recipientHint(m);
    if (hint && m.source !== "messages") {
      const meta = el("button", "bento-msg__meta");
      meta.type = "button";
      meta.setAttribute("aria-expanded", "false");
      meta.appendChild(el("span", "bento-msg__to", "to " + hint));
      meta.appendChild(el("span", "bento-msg__caret", " ▾"));
      idblock.appendChild(meta);

      const metaDetail = el("dl", "bento-msg__metadetail");
      metaDetail.hidden = true;
      // Chat senders have no email address (from_address is the internal "self" marker or a phone
      // number), so the From row is just the name there — never "<self>".
      addMetaRow(metaDetail, "From",
        isChat ? name : (name ? name + " " : "") + (addr ? "<" + addr + ">" : ""));
      const rec = m.recipients || {};
      const fullList = function (list) {
        return list.map(function (p) { return p.name ? p.name + " <" + p.address + ">" : p.address; }).join(", ");
      };
      if ((rec.to || []).length) addMetaRow(metaDetail, "To", fullList(rec.to));
      else if (m.to) addMetaRow(metaDetail, "To", m.to);
      if ((rec.cc || []).length) addMetaRow(metaDetail, "Cc", fullList(rec.cc));
      addMetaRow(metaDetail, "Date", formatDetailDate(m.timestamp, m.date));
      if (m.subject) addMetaRow(metaDetail, "Subject", m.subject);
      idblock.appendChild(metaDetail);
      meta.addEventListener("click", function (e) {
        e.stopPropagation();
        const open = metaDetail.hidden;
        metaDetail.hidden = !open;
        meta.setAttribute("aria-expanded", String(open));
      });
    }

    head.appendChild(idblock);

    const right = el("div", "bento-msg__right");
    let picker = null;
    right.appendChild(el("span", "bento-msg__time", cardTimeText(m.timestamp, m.date)));
    const starred = !!m.starred;
    right.appendChild(cardIcon(svgIcon(starred ? "star" : "starOutline"),
      starred ? "Starred" : "Star", function () {
        if (currentThread) doThreadAction("star", [currentThread.thread_id], !starred);
      }));
    // React where the source declares the action AND Bento can offer a picker for it: either a fixed quick
    // set (the chat sources) or a free single-emoji input where the source takes any emoji (Gmail, reaction_set
    // "any"). A source that declares react native but offers neither stays hidden. A bubble Bento can't yet
    // react to (a list preview) is greyed with its reason (bentoControlReason, runtime).
    if (bentoCapability(m.source, "react").tier !== "n/a" && bentoReactsHere(m.source)) {
      const noReact = bentoControlReason(m.source, "react", m.message_id);
      if (noReact) right.appendChild(greyedIcon("react", "React", noReact));
      else {
        picker = reactionPicker(m);
        right.appendChild(picker);
      }
    }
    // Reply where the source can send; greyed with the reason where it can't. Messenger and Messages reply to THIS bubble inline
    // (a2795 M04): target the bubble and focus the composer's quote bar; Gmail/Slack open the email editor.
    const noReply = bentoControlReason(m.source, "reply", m.message_id, m.sms);
    if (noReply) right.appendChild(greyedIcon("reply", "Reply", noReply));
    else if (bentoCapability(m.source, "reply").tier !== "n/a") {
      right.appendChild(cardIcon(svgIcon("reply"), "Reply", function () {
        if (!currentThread) return;
        if (m.source === "messenger" || m.source === "messages" || m.source === "linkedin") {
          replyTarget = { tid: currentThread.thread_id,
            smid: bareMessageId(m),
            snippet: (m.snippet || (m.body_text || "").slice(0, 80) || "").trim() };
          renderDetailBody();
          focusChatComposer();
        } else {
          openEditor("reply", currentThread.thread_id);
        }
      }));
    }
    right.appendChild(greyedIcon("more", "More", "Bento has no other actions for a single message"));
    head.appendChild(right);

    card.appendChild(head);

    // Collapsed preview line (sender · snippet · date), shown only when collapsed.
    const preview = el("div", "bento-msg__preview");
    preview.textContent = (m.snippet || (m.body_text || "").slice(0, 140) || "").trim();
    card.appendChild(preview);

    const bodyWrap = el("div", "bento-msg__bodywrap");
    if (m.labels && m.labels.length) {
      const chips = labelChipRow(m.labels);
      chips.classList.add("bento-msg__chips");
      bodyWrap.appendChild(chips);
    }
    // A small quote above the reply when this message replies to another (Messenger "Replied to …"), so the
    // conversation reads with its context (a2795 live-QE #19). textContent-safe (set as text, never innerHTML).
    if (m.reply_to) {
      const quote = el("div", "bento-msg__replyquote");
      quote.appendChild(el("span", "bento-msg__replyquote-text", String(m.reply_to)));
      bodyWrap.appendChild(quote);
    }
    const tiles = bentoMediaTiles(m, bentoMessengerThreadUrl(currentThread));
    if (!tiles.length || !bentoIsAttachmentLine(m.body_text)) {
      if (summaryMode) renderSummaryBody(m, bodyWrap);
      else renderMessageBody(m, bodyWrap);
    }
    if (tiles.length) tiles.forEach(function (tile) { bodyWrap.appendChild(mediaTile(tile)); });
    else renderPhotos(m, bodyWrap);
    // Each attached file by name; a PDF or picture opens in a new tab, anything else downloads.
    if (m.files && m.files.length) {
      const files = el("div", "bento-msg__files");
      m.files.forEach(function (f) {
        if (!f.url && f.link) { // Bento hasn't this Slack file's contents (yet, or it is too big or kept elsewhere)
          const there = el("a", "bento-msg__file", f.name + " (opens in Slack)");
          there.href = f.link;
          there.target = "_blank";
          there.rel = "noopener noreferrer";
          files.appendChild(there);
          return;
        }
        if (!f.url) { // the message was too big for Bento to hold its files
          files.appendChild(el("span", "bento-msg__file", f.name + " (too big for Bento; open in " + (m.source === "slack" ? "Slack" : "Gmail") + ")"));
          return;
        }
        const link = el("a", "bento-msg__file", f.name);
        link.href = f.url;
        link.target = "_blank";
        link.rel = "noopener";
        files.appendChild(link);
      });
      bodyWrap.appendChild(files);
    }
    card.appendChild(bodyWrap);
    // Reaction pills sit OUTSIDE the collapsible body, directly on the card, so a reaction still shows on a
    // collapsed older bubble -- Messenger shows the pill on every message, and the body (which hides on
    // collapse) was swallowing it (batch 11 #3).
    renderReactions(m, card);
    if (picker) bindLongPressReact(card, picker);

    // Click the head (or preview) to toggle collapse, except on interactive controls.
    function toggleCard() {
      const open = card.classList.toggle("is-open");
      card.classList.toggle("is-collapsed", !open);
    }
    head.addEventListener("click", function (e) {
      if (e.target.closest("button")) return; // let buttons do their thing
      toggleCard();
    });
    preview.addEventListener("click", toggleCard);

    return card;
  }

  function addMetaRow(dl, term, value) {
    if (!value) return;
    dl.appendChild(el("dt", "bento-msg__dt", term));
    dl.appendChild(el("dd", "bento-msg__dd", value));
  }

  // A short recipient hint for the "to …" line: "me" when it's the thread's own account, the
  // first name of the To address otherwise, or "" when unknown.
  // Gmail's collapsed recipients line: everyone on To and Cc in header order, the account's own
  // address as "me", first names, two shown and the rest as "+N" ("me, Steffen, +3").
  function recipientHint(m) {
    const rec = m.recipients || {};
    const people = (rec.to || []).concat(rec.cc || []);
    const acct = (m.account || currentThread && currentThread.account || "").toLowerCase();
    if (people.length) {
      const names = people.map(function (p) {
        if ((p.address || "").toLowerCase() === acct) return "me";
        return (p.name || (p.address || "").split("@")[0]).trim().split(/\s+/)[0];
      });
      return names.slice(0, 2).join(", ") + (names.length > 2 ? ", +" + (names.length - 2) : "");
    }
    const to = (m.to || "").trim();
    if (!to) return "";
    // A Slack channel post's stored recipient is its own #chip ("#forum"), which already labels the
    // conversation in the list and header; rendering "to #forum" under it is noise. So a channel chip
    // yields no "to" line (recipientHint → ""), as the thread-card comment above promises (a2792/a2793).
    if (to.charAt(0) === "#") return "";
    if (acct && to.toLowerCase().indexOf(acct) !== -1) return "me";
    const first = to.split(",")[0].trim();
    const nameMatch = first.match(/^"?([^"<]+?)"?\s*</);
    if (nameMatch) return nameMatch[1].trim().split(/\s+/)[0];
    return first.split("@")[0];
  }

  // The Gmail message toolbar: archive / spam / delete / unread / snooze / tasks / move / labels /
  // overflow on the left; "N of M" with ‹ › plus print / open-in-new on the right.
  // An overflow (⋮) menu holding the secondary actions on narrow screens. Each item is {icon, label,
  // fn}. Shown only on narrow via CSS; the same actions also sit inline (hidden on narrow).
  function overflowMenu(items) {
    const wrap = el("div", "bento-overflow bento-mtoolbar__overflow");
    const btn = cardIcon(svgIcon("more"), "More actions");
    const menu = el("div", "bento-overflow__menu");
    menu.hidden = true;
    // Close on an outside click, but only subscribe to document WHILE the menu is open and
    // unsubscribe on close. The old code added a fresh document listener on every toolbar render
    // and never removed it, so each closure pinned a detached menu node -- a leak that grew with
    // every thread opened over a long session.
    function onDocClick() { closeMenu(); }
    function closeMenu() {
      menu.hidden = true;
      document.removeEventListener("click", onDocClick);
    }
    items.forEach(function (it) {
      const mi = el("button", "bento-overflow__item");
      mi.type = "button";
      mi.appendChild(svgIcon(it.icon));
      mi.appendChild(el("span", "bento-overflow__label", it.label));
      // Capability contract (#10): an inert item (no fn) is greyed with its SPECIFIC reason on the
      // narrow-screen overflow path too, matching the inline toolbar -- never a live item that eats the click.
      if (!it.fn) {
        const why = it.label + " — " + (it.reason || "not available");
        mi.disabled = true;
        mi.title = why;
        mi.setAttribute("aria-label", why);
      }
      mi.addEventListener("click", function (e) {
        e.stopPropagation();
        closeMenu();
        if (it.fn) it.fn();
      });
      menu.appendChild(mi);
    });
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (menu.hidden) {
        menu.hidden = false;
        document.addEventListener("click", onDocClick);
      } else {
        closeMenu();
      }
    });
    wrap.appendChild(btn);
    wrap.appendChild(menu);
    return wrap;
  }

  // An in-page confirm modal for an irreversible action (Delete chat / Report spam). NEVER window.confirm:
  // a native dialog blocks the Chrome automation that drives Messenger (and any embedded viewer) until a human
  // dismisses it. Names the conversation and the effect; Cancel takes default focus and Escape or an outside
  // click cancels, so the destructive confirm is never one stray Enter away. opts: {title, body, confirmLabel,
  // onConfirm}. onConfirm is what sets confirm_live (a2795 M24/M25, Prime live-QE).
  function bentoConfirmDialog(opts) {
    opts = opts || {};
    const existing = document.getElementById("bento-confirm");
    if (existing) existing.remove();
    const overlay = el("div", "bento-confirm");
    overlay.id = "bento-confirm";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", opts.title || "Confirm");
    const panel = el("div", "bento-confirm__panel");
    panel.appendChild(el("h2", "bento-confirm__title", opts.title || "Are you sure?"));
    panel.appendChild(el("p", "bento-confirm__body", opts.body || ""));
    const actions = el("div", "bento-confirm__actions");
    function close() { document.removeEventListener("keydown", onKey); overlay.remove(); }
    function onKey(e) { if (e.key === "Escape") { e.preventDefault(); close(); } }
    const cancel = el("button", "pf-v6-c-button pf-m-secondary");
    cancel.type = "button";
    cancel.appendChild(el("span", "pf-v6-c-button__text", "Cancel"));
    cancel.addEventListener("click", function () { close(); });
    const confirmBtn = el("button", "pf-v6-c-button pf-m-danger");
    confirmBtn.type = "button";
    confirmBtn.appendChild(el("span", "pf-v6-c-button__text", opts.confirmLabel || "Confirm"));
    confirmBtn.addEventListener("click", function () { close(); if (opts.onConfirm) opts.onConfirm(); });
    actions.appendChild(cancel);
    actions.appendChild(confirmBtn);
    panel.appendChild(actions);
    overlay.appendChild(panel);
    overlay.addEventListener("click", function (e) { if (e.target === overlay) close(); });
    document.body.appendChild(overlay);
    document.addEventListener("keydown", onKey);
    if (cancel.focus) cancel.focus(); // default focus on Cancel, not the destructive button
    return overlay;
  }

  function messageToolbar() {
    const toolbar = el("div", "bento-mtoolbar");
    const left = el("div", "bento-mtoolbar__left");
    // Gmail-style: the back arrow leads the action row (bare icon, round tap target).
    const back = el("button", "bento-back-btn");
    back.type = "button";
    back.setAttribute("aria-label", "Back to list");
    back.title = "Back to list";
    back.appendChild(el("span", "bento-icon", "←"));
    back.addEventListener("click", function () { exitThread(); });
    left.appendChild(back);
    const tid = currentThread && currentThread.thread_id;
    function act(icon, label, fn, cls, reason) {
      // cardIcon(svgIcon(...)) is the shared button builder the list bulk toolbar (app-inbox.js) also uses;
      // both draw their icon + wording from the shared BENTO_ACTIONS descriptors so the two can't drift (a2885).
      const b = cardIcon(svgIcon(icon), label, fn);
      // Capability contract (#10): an inert action (fn == null) is shown greyed with a SPECIFIC reason,
      // never as a live button that silently swallows the click. PatternFly styles [disabled] as greyed,
      // so the title/aria-label carry the "why" on hover and to screen readers.
      if (!fn) {
        const why = label + " — " + (reason || "not available");
        b.disabled = true;
        b.title = why;
        b.setAttribute("aria-label", why);
      }
      if (cls) b.classList.add(cls);
      return b;
    }
    function openLabels(e) {
      const anchor = e && (e.currentTarget || (e.target && e.target.closest("button")));
      if (!currentThread) return;
      // One target: the open conversation, seeded from the labels already on screen. The picker
      // redraws the row and the chips here as soon as a change is applied.
      openLabelPicker([{
        thread_id: currentThread.thread_id,
        account: currentThread.account || "",
        labels: threadLabelObjects(currentThread.messages || []),
      }], { anchor: anchor, account: currentThread.account || "" });
    }
    // One email-shaped toolbar for every source. Archive, Delete (trash), Mark unread, Snooze, Move to
    // and Labels all apply to Slack and Messages too — Bento applies them locally and (for Gmail)
    // mirrors them out. The only Slack-specific affordance is the web permalink, folded into the
    // right-hand "Open in …" button below; Messages has no link out.
    const slackPermalink = currentThread && (currentThread.source === "slack" ||
      (currentThread.messages || []).some(function (m) { return m && m.source === "slack"; }))
      ? (currentThread.messages || []).map(function (m) { return m && m.permalink; }).find(Boolean)
      : null;
    // The thread's source decides which actions are real: spam and Open-in-Gmail are Gmail (email) only.
    const threadSource = (currentThread && (currentThread.source
      || (currentThread.messages || []).map(function (m) { return m && m.source; }).find(Boolean))) || "gmail";
    const isGmailThread = !bentoIsChatSource(threadSource);
    // A Slack CHANNEL thread (chip "#…"): Slack reports read state to Bento only for DMs and group DMs
    // (via the sidebar), never per channel, so Bento can't keep a channel's unread in step with Slack.
    // Mark-unread is therefore greyed with that reason for channels, rather than setting a local-only
    // unread Slack would never confirm (item 6: grey with a reason, don't fake it).
    const threadChip = (currentThread && (currentThread.chip
      || (currentThread.messages || []).map(function (m) { return m && m.chip; }).find(Boolean))) || "";
    const isSlackChannel = threadSource === "slack" && threadChip.charAt(0) === "#";
    // Primary actions: always visible, even on the narrowest phone (Gmail-app style).
    left.appendChild(act(BENTO_ACTIONS.archive.icon, BENTO_ACTIONS.archive.label, function () {
      if (tid) { doThreadAction("archive", [tid]); exitThread(); }
    }));
    // ``appSettings`` is a cross-file global in the browser; guard with typeof so the toolbar also renders
    // under the Node unit tests (which load this module alone, where the identifier is undeclared).
    const settings = typeof appSettings !== "undefined" ? appSettings : null;
    // The conversation's display name, to name it in the confirm modal ("Delete chat with <name> …").
    const threadTitle = ((currentThread && (currentThread.title || currentThread.subject)) || "").trim();
    const del = bentoDeleteControl(threadSource, bentoMirrorOn(threadSource, settings), threadTitle);
    left.appendChild(act(BENTO_ACTIONS.delete.icon, del.label, function () {
      if (!tid) return;
      // A reversible local trash goes straight through; the irreversible Messenger "Delete chat" takes an
      // in-page confirm whose red button arms this one mirror to run live (M24).
      if (!del.confirm) { doThreadAction(del.verb, [tid]); exitThread(); return; }
      bentoConfirmDialog({
        title: del.label, body: del.confirm, confirmLabel: del.label,
        onConfirm: function () { doThreadAction(del.verb, [tid], undefined, { confirmLive: true }); exitThread(); },
      });
    }));
    // One button, for whichever change applies: opening a Messenger or LinkedIn chat doesn't mark it read, so an
    // open thread can still be unread. The list row knows best (it changes on the click); a thread opened from
    // outside the loaded list has only its own copy. A search's rows come first: they are fresh, while the
    // list behind it can still be the device's saved copy when the search began before it reloaded.
    const listRow = searchResults.concat(allThreads).find(function (t) { return t.thread_id === tid; });
    const readVerb = (listRow || currentThread || {}).unread && !isSlackChannel ? "read" : "unread";
    // Mark unread is live on everything except a Slack channel: Slack reports read state only for DMs and
    // group DMs, so a channel's unread can't be driven back (item 6) -- grey it with a reason, never hide it.
    left.appendChild(act(BENTO_ACTIONS[readVerb].icon, BENTO_ACTIONS[readVerb].label,
      isSlackChannel ? null : function () {
        if (tid) { doThreadAction(readVerb, [tid]); exitThread(); }
      },
      "", isSlackChannel ? "Slack only reports read state for DMs and group DMs, so Bento can't mark a channel unread" : ""));
    // Report spam: live only on a Messenger e2ee chat; greyed (with a reason tooltip) on a non-e2ee
    // Messenger thread, never hidden; inert elsewhere. See bentoReportSpamControl.
    // Report spam: live on Gmail (mirrors ^s / drops ^i) and on a Messenger e2ee chat (drives the report
    // flow, behind a confirm); greyed with a source-specific reason on a non-e2ee Messenger chat or any
    // other chat source, never hidden. bentoReportSpamControl owns the per-source decision.
    const rawSpamCtl = bentoReportSpamControl(currentThread && currentThread.source, currentThread && currentThread.e2ee, threadTitle);
    const isSelfChat = !!(currentThread && currentThread.self_chat);
    // Report spam is also off on Scott's self-chat: Messenger's self-chat menu has no Report (a2795 M23b).
    const spamCtl = isSelfChat
      ? { active: false, reason: "Messenger has no spam report for your own self-chat" }
      : rawSpamCtl;
    // Labels and Move-to apply Bento's Gmail-backed labels/folders; a source whose label action is n/a
    // (Messenger, LinkedIn) is greyed with the plugin's own reason rather than offering the picker. The reason
    // is "" for a source that does take labels, so the controls stay live (spec 003 §4.3, S10/D2).
    const orgReason = bentoCapability(threadSource, "label").reason;
    // "Move to Inbox" (unarchive) shows only in the Archived and Trash views, for a source whose unarchive action is
    // not n/a (every source today), reading the declaration, never a source list (spec 003 §4.3, S10/D2).
    const canUnarchive = (isArchivedView() || isTrashView()) && bentoCapability(threadSource, "unarchive").tier !== "n/a";
    // Secondary actions: inline on wide screens, collapsed into the ⋮ menu on narrow (CSS-driven).
    const secondary = [
      ...(canUnarchive ? [{ icon: "inbox", label: "Move to Inbox", fn: function () {
        if (tid) { doThreadAction("unarchive", [tid]); exitThread(); }
      } }] : []),
      { icon: BENTO_ACTIONS.spam.icon, label: BENTO_ACTIONS.spam.label, reason: spamCtl.reason,
        fn: spamCtl.active ? function () {
          if (!tid) return;
          // Gmail's spam is reversible and goes straight through; the Messenger e2ee report takes the in-page
          // confirm whose red button arms this one mirror to run live (M25).
          if (!spamCtl.confirm) { doThreadAction("spam", [tid]); exitThread(); return; }
          bentoConfirmDialog({
            title: "Report spam", body: spamCtl.confirm, confirmLabel: "Report spam",
            onConfirm: function () { doThreadAction("spam", [tid], undefined, { confirmLive: true }); exitThread(); },
          });
        } : null },
      { icon: BENTO_ACTIONS.snooze.icon, label: BENTO_ACTIONS.snooze.label, fn: function () { if (tid) openSnoozePicker([tid]); } },
      // Add to tasks is not built yet: greyed with the specific reason, not a bare "not available".
      { icon: "tasks", label: "Add to tasks", fn: null, reason: "Gmail Tasks isn't connected to Bento" },
      { icon: BENTO_ACTIONS.move.icon, label: BENTO_ACTIONS.move.label, reason: orgReason,
        fn: orgReason ? null : function () { if (tid) doMoveTo([tid]); } },
      { icon: BENTO_ACTIONS.label.icon, label: BENTO_ACTIONS.label.label, reason: orgReason, fn: orgReason ? null : openLabels }
    ];
    secondary.forEach(function (it) {
      left.appendChild(act(it.icon, it.label, it.fn, "bento-mtoolbar__secondary", it.reason));
    });
    left.appendChild(overflowMenu(secondary));
    toolbar.appendChild(left);

    const right = el("div", "bento-mtoolbar__right");
    const idx = currentThreadIndex();
    const total = Array.isArray(allThreads) ? allThreads.length : 0;
    if (total > 0 && idx >= 0) {
      right.appendChild(el("span", "bento-mtoolbar__count", (idx + 1) + " of " + total));
      const prev = act("prev", "Newer", function () { stepThread(-1); });
      const next = act("next", "Older", function () { stepThread(1); });
      if (idx <= 0) prev.disabled = true;
      if (idx >= total - 1) next.disabled = true;
      right.appendChild(prev);
      right.appendChild(next);
    }
    right.appendChild(act("print", "Print", function () { window.print(); }, "bento-mtoolbar__secondary"));
    // Open-in-new: Gmail opens the thread in Gmail itself, Slack opens its web permalink, Messenger opens
    // the conversation on messenger.com (/e2ee/t/<id> for an encrypted chat, /t/<id> otherwise), LinkedIn
    // opens the conversation on linkedin.com (/messaging/thread/<id>/); Google Messages has no
    // link to give (a second tab can break its pairing), so the extension brings the open one forward.
    const gmailUrl = isGmailThread ? gmailThreadUrl(currentThread) : "";
    const messengerUrl = bentoMessengerThreadUrl(currentThread);
    const linkedinUrl = bentoLinkedinThreadUrl(currentThread);
    right.appendChild(
      slackPermalink
        ? act("openNew", "Open in Slack", function () { window.open(slackPermalink, "_blank", "noopener"); },
          "bento-mtoolbar__secondary")
        : gmailUrl
          ? act("openNew", "Open in Gmail", function () { window.open(gmailUrl, "_blank", "noopener"); },
            "bento-mtoolbar__secondary")
          : messengerUrl
            ? act("openNew", "Open in Messenger",
              function () { window.open(messengerUrl, "_blank", "noopener"); }, "bento-mtoolbar__secondary")
            : linkedinUrl
              ? act("openNew", "Open in LinkedIn",
                function () { window.open(linkedinUrl, "_blank", "noopener"); }, "bento-mtoolbar__secondary")
              : threadSource === "messages"
                ? act("openNew", "Open in Google Messages", function () { showInGoogleMessages(tid); }, "bento-mtoolbar__secondary")
                : act("openNew", "Open in new window", null, "bento-mtoolbar__secondary", "this source has no web link")
    );
    toolbar.appendChild(right);
    return toolbar;
  }

  function currentThreadIndex() {
    if (!currentThread || !Array.isArray(allThreads)) return -1;
    return allThreads.findIndex(function (t) { return t.thread_id === currentThread.thread_id; });
  }
  function stepThread(delta) {
    const idx = currentThreadIndex();
    if (idx < 0) return;
    const next = allThreads[idx + delta];
    // Stepping swaps the history entry rather than pushing, so one browser-back always returns to
    // the list (not step-by-step back through every thread read).
    if (next) openThread(next.thread_id, { replace: true });
  }

  // The bottom reply pills, Gmail-style. Reply all only when there's more than one recipient. Slack
  // replies post back into the one thread, so it gets Reply alone — Reply all and Forward are email
  // concepts with no Slack equivalent.
  function bottomReplyPills(source) {
    const row = el("div", "bento-replypills");
    const tid = currentThread && currentThread.thread_id;
    function pill(glyph, label, kind) {
      const b = el("button", "pf-v6-c-button pf-m-secondary bento-replypills__btn");
      b.type = "button";
      b.appendChild(el("span", "pf-v6-c-button__text", glyph + " " + label));
      b.addEventListener("click", function () { if (tid) openEditor(kind, tid); });
      return b;
    }
    row.appendChild(pill("↩", "Reply", "reply"));
    if (!bentoIsChatSource(source)) {
      if (threadHasMultipleRecipients()) row.appendChild(pill("↩", "Reply all", "reply_all"));
      row.appendChild(pill("↪", "Forward", "forward"));
    }
    return row;
  }

  function threadHasMultipleRecipients() {
    const msgs = (currentThread && currentThread.messages) || [];
    if (msgs.length > 1) return true;
    const to = (msgs[0] && msgs[0].to) || "";
    return to.indexOf(",") !== -1;
  }

  // Render the body of the detail panel. Both tabs share the SAME chrome -- one card per message
  // with its full header, chips and reply pills; only the card BODY differs. In Summary mode each
  // card shows a summary of THAT message (renderSummaryBody), falling back to the verbatim body
  // when none exists yet; in Original mode each shows the real body (renderMessageBody).
  // The "Load older" control at the top of a paged thread. Shows how many older messages remain
  // (total minus what's loaded) when the count is known, and fetches the next older page on click.
  function loadOlderControl() {
    const wrap = el("div", "bento-load-older");
    const btn = el("button", "pf-v6-c-button pf-m-link");
    btn.type = "button";
    setLoadOlderLabel(btn);
    btn.addEventListener("click", function () { loadOlderMessages(btn, wrap); });
    wrap.appendChild(btn);
    return wrap;
  }

  function setLoadOlderLabel(btn) {
    const total = currentThread && currentThread.message_count;
    const loaded = (currentThread && currentThread.messages && currentThread.messages.length) || 0;
    const remaining = typeof total === "number" && total > loaded ? total - loaded : 0;
    btn.textContent = "";
    btn.appendChild(el("span", "pf-v6-c-button__text",
      remaining ? "Load older messages (" + remaining + ")" : "Load older messages"));
  }

  // Fetch the page of messages just older than the ones on screen and insert them above the existing
  // cards, WITHOUT re-rendering the cards already on screen — so paging a long thread stays linear and
  // the reader's expanded cards and scroll position are kept. Guarded against a stale response: a view
  // generation (threadLoadSeq, bumped on every open/close) and the cursor identity both have to still
  // match, so leaving and reopening the thread, or a double click, can't prepend a page twice.
  function loadOlderMessages(btn, control) {
    if (!currentThread || !currentThread.older_cursor) return;
    const threadId = currentThread.thread_id;
    const cursor = currentThread.older_cursor;
    const seq = threadLoadSeq;
    btn.disabled = true;
    btn.textContent = "";
    btn.appendChild(el("span", "pf-v6-c-button__text", "Loading…"));
    const prevHeight = detailContent.scrollHeight;
    const prevTop = detailContent.scrollTop;
    getJSON("/api/threads/" + encodeURIComponent(threadId) + "?before=" + encodeURIComponent(cursor))
      .then(function (res) {
        // Drop a response from a view since left/reopened, or whose cursor has already advanced.
        if (seq !== threadLoadSeq || !currentThread || currentThread.thread_id !== threadId) return;
        if (currentThread.older_cursor !== cursor) return;
        const older = (res && res.messages) || [];
        currentThread.messages = older.concat(currentThread.messages || []);
        currentThread.older_cursor = (res && res.older_cursor) || "";
        if (typeof (res && res.message_count) === "number") currentThread.message_count = res.message_count;
        // Render only the new cards (older ones collapsed) and splice them in above the first existing
        // card; the existing cards keep their DOM, expanded state and iframes untouched.
        const summaryMode = viewMode === "summary";
        const frag = document.createDocumentFragment();
        older.forEach(function (m) { frag.appendChild(renderMessageCard(m, false, summaryMode)); });
        detailContent.insertBefore(frag, detailContent.querySelector(".bento-msg"));
        // Keep the reader anchored on the same message; drop or relabel the control.
        detailContent.scrollTop = detailContent.scrollHeight - prevHeight + prevTop;
        if (currentThread.older_cursor) {
          btn.disabled = false;
          setLoadOlderLabel(btn);
        } else {
          control.remove();
        }
      })
      .catch(function (err) {
        console.warn("Bento: load older messages failed", err);
        if (seq === threadLoadSeq && currentThread && currentThread.thread_id === threadId) {
          btn.disabled = false;
          setLoadOlderLabel(btn);
        }
        showToast("Couldn't load older messages.", "danger");
      });
  }

  // The actions on the open conversation that its site hasn't taken yet, above the messages so they stay in view.
  function renderHeld() {
    const box = document.getElementById("detail-held");
    if (!box) return;
    const descriptor = currentThread && (BENTO_SOURCES || {})[currentThread.source];
    const label = (descriptor && descriptor.label) || "the site";
    const lines = currentThread ? bentoHeldLines(heldActions, currentThread.thread_id, label) : [];
    box.textContent = "";
    lines.forEach(function (line) { box.appendChild(el("p", "bento-held__line", line)); });
    box.hidden = !lines.length;
  }

  function renderDetailBody() {
    renderHeld();
    // The box is drawn anew below: he keeps typing where he was, whatever made the thread redraw.
    const typing = textArea && document.activeElement === textArea.input
      ? { tid: textArea.tid, from: textArea.input.selectionStart, to: textArea.input.selectionEnd } : null;
    detailContent.textContent = "";
    detailFrames = [];
    if (!currentThread) return;

    const messages = currentThread.messages || [];
    if (messages.length === 0) {
      detailContent.appendChild(el("p", "bento-note", "This thread has no messages."));
      return;
    }

    // One card per message, oldest first (newest at the bottom), drawn the same email shape for every
    // source. On mail, only the newest message passed here stays expanded and the rest collapse to a
    // preview line; a chat conversation overrides that in renderMessageCard and keeps every message
    // expanded (a2890), reading as a run of bubbles. Slack's channel/DM members ride each message's
    // "to …" header line, so there is no separate participants row above the thread.
    const summaryMode = viewMode === "summary";
    // Long threads load the newest page; a "Load older" control at the top pages the rest in on
    // demand (older messages collapsed, like Gmail), keeping the reader's scroll position put.
    if (currentThread.older_cursor) detailContent.appendChild(loadOlderControl());
    const lastIndex = messages.length - 1;
    messages.forEach(function (m, i) {
      detailContent.appendChild(renderMessageCard(m, i === lastIndex, summaryMode));
    });

    // Footer. Messenger and LinkedIn get an INLINE chat composer at the bottom of the thread, plus any
    // optimistic pending bubbles not yet reconciled with a harvested one (a2795 live-QE #14/#1, a2820). Gmail
    // and Slack keep the email-shaped Reply/Forward pills (Slack still posts via its own tab through the
    // overlay, and shows the same bubble until the message comes back: a2805). Google Messages has its own message box (app-texts.js).
    const source = (messages[0] && messages[0].source) || currentThread.source;
    if (source === "messenger" || source === "linkedin") {
      restoreFailedSends(currentThread.thread_id);
      drawPending(source, messages);
      detailContent.appendChild(chatComposer());
    } else if (source === "messages") {
      detailContent.appendChild(textComposer(currentThread.thread_id, messages));
      if (typing && typing.tid === currentThread.thread_id) {
        textArea.input.focus();
        textArea.input.setSelectionRange(typing.from, typing.to);
      }
    } else if (bentoCapability(source, "reply").tier !== "n/a") {
      drawPending(source, messages); // a Slack reply on its way
      detailContent.appendChild(bottomReplyPills(source));
    }
  }

  // The open thread's sends that aren't among its messages yet, drawn after them; the others are done with.
  function drawPending(source, messages) {
    const stillPending = bentoPendingToShow(pendingByThread[currentThread.thread_id] || [], messages);
    pendingByThread[currentThread.thread_id] = stillPending;
    stillPending.forEach(function (p) { detailContent.appendChild(pendingBubble(p, source)); });
  }

  // A reply sent from the full editor, shown in its thread at once (a2805).
  function showSendingReply(draft) {
    const entry = { id: "pending:draft-" + draft.id, draftId: draft.id, body: draft.body, ts: Date.now() / 1000 };
    const others = (pendingByThread[draft.thread_id] || []).filter(function (p) { return p.draftId !== draft.id; });
    pendingByThread[draft.thread_id] = others.concat(entry); // sent again after a failure: one bubble, not two
    if (!currentThread || currentThread.thread_id !== draft.thread_id) return;
    renderDetailBody();
    detailContent.scrollTop = detailContent.scrollHeight;
  }

  // A just-sent chat message, shown before its real bubble is harvested: Scott's own line, dimmed, with a
  // "Sending…" (or "Not sent" on failure) status. message_id is a "pending:" sentinel so nothing else keys on
  // it. Deliberately minimal -- it is replaced by the real card once the harvest brings it in.
  function pendingBubble(p, source) {
    const card = el("div", "bento-msg is-open bento-msg--pending" + (p.failed ? " bento-msg--failed" : ""));
    const head = el("div", "bento-msg__head");
    head.appendChild(messageAvatar({ source: source, from_name: "me", from_address: "self",
      account: currentThread && currentThread.account }));
    const idblock = el("div", "bento-msg__idblock");
    const nameRow = el("div", "bento-msg__namerow");
    nameRow.appendChild(el("span", "bento-msg__name", "me"));
    nameRow.appendChild(el("span", "bento-msg__pending-tag", p.failed ? bentoSendTrouble(p.maybeSent, p.why) : "Sending…"));
    idblock.appendChild(nameRow);
    head.appendChild(idblock);
    card.appendChild(head);
    const body = el("div", "bento-msg__body");
    body.appendChild(el("div", "bento-msg__text", p.body));
    // A failed send keeps its draft (never orphaned): offer Retry (re-send it), Edit (open it in the editor),
    // and Dismiss (delete it). Only when we know the draft id -- a failure before the draft was created has
    // nothing to act on, so it just reads "Not sent" (a2795 M19). A maybeSent one labels Retry with the warning,
    // and pressing it confirms the re-arm (a2828).
    if (p.failed && p.draftId) {
      const actions = el("div", "bento-msg__pending-actions");
      actions.appendChild(pendingSendAction(p.maybeSent ? "Try again (may arrive twice)" : "Retry",
        function () { retryPendingSend(p); }));
      actions.appendChild(pendingSendAction("Edit", function () {
        openDraftById(p.draftId);
        removePending(p); // the editor owns the draft now
        renderDetailBody();
      }));
      actions.appendChild(pendingSendAction("Dismiss", function () {
        discardChatDraft(p.draftId).catch(function (e) { console.warn("Bento: draft discard failed", e); });
        removePending(p);
        renderDetailBody();
      }));
      body.appendChild(actions);
    }
    card.appendChild(body);
    return card;
  }

  function pendingSendAction(label, fn) {
    const b = el("button", "pf-v6-c-button pf-m-link pf-m-inline bento-msg__pending-action");
    b.type = "button";
    b.appendChild(el("span", "pf-v6-c-button__text", label));
    b.addEventListener("click", fn);
    return b;
  }

  // A queued chat send the extension later failed to deliver (pollSendFailures): flip its still-showing
  // pending bubble to "Not sent" so the failure shows ON the message, not only as a toast, and the bubble's
  // Retry/Edit/Dismiss become available (a2795 M19). No-op if the bubble was already reconciled or dismissed.
  function markPendingSendFailed(draftId, why, maybeSent) {
    if (!draftId) return;
    let hit = false;
    Object.keys(pendingByThread).forEach(function (tid) {
      (pendingByThread[tid] || []).forEach(function (e) {
        if (e.draftId === draftId) { e.failed = true; e.why = why || ""; e.maybeSent = !!maybeSent; hit = true; }
      });
    });
    if (hit && currentThread) renderDetailBody();
  }

  // Put a thread's failed replies back on it after a reload, so the failure stays on the conversation and not only
  // in Drafts. True when any were added.
  function restoreFailedSends(tid) {
    const lost = bentoFailedSends(draftsNeeding, tid, bubbledDrafts);
    lost.forEach(function (p) { bubbledDrafts.add(p.draftId); });
    if (lost.length) pendingByThread[tid] = lost.concat(pendingByThread[tid] || []);
    return lost.length > 0;
  }

  // Drop a pending bubble from its thread's list (after Edit/Dismiss, or a successful Retry harvest).
  function removePending(p) {
    Object.keys(pendingByThread).forEach(function (tid) {
      pendingByThread[tid] = (pendingByThread[tid] || []).filter(function (e) { return e !== p; });
    });
  }

  // Re-send a failed pending bubble's draft: show it "Sending…" again, then re-arm + send. A second failure
  // flips it back to "Not sent" with the actions again (a2795 M19).
  function retryPendingSend(p) {
    p.failed = false;
    p.ts = Date.now() / 1000;
    renderDetailBody();
    // maybeSent means the labelled Retry he pressed confirms the resend, so the re-arm carries confirm_resend (a2828).
    retryChatDraft(p.draftId, p.maybeSent).catch(function (err) {
      console.warn("Bento: chat resend failed", err);
      p.failed = true;
      showToast("Still couldn't send that message.", "danger");
      renderDetailBody();
    });
  }

  // The inline chat composer at the bottom of a Messenger/Slack thread: a growing textarea and Send. Enter
  // sends, Shift+Enter makes a newline. On send it shows the text at once as a pending bubble, then drives the
  // draft send; a failure marks that bubble "Not sent". (a2795 live-QE #14.)
  // Focus the inline composer's textarea (after a message's Reply set a target, a2795 M04).
  function focusChatComposer() {
    const ta = detailContent && detailContent.querySelector(".bento-chatcompose__input, .bento-textbox__input");
    if (ta && typeof ta.focus === "function") ta.focus();
  }

  // Put the "Replying to <snippet>" bar in a composer when a bubble is targeted (a2795 M04): shows the quoted
  // bubble and an × to cancel back to a plain thread reply. Only shown for the thread the target belongs to.
  function addReplyBar(wrap, tid) {
    if (replyTarget && replyTarget.tid === tid) {
      const replyBar = el("div", "bento-chatcompose__replybar");
      replyBar.appendChild(el("span", "bento-chatcompose__replylabel", "Replying to"));
      replyBar.appendChild(el("span", "bento-chatcompose__replysnippet", replyTarget.snippet || "message"));
      const cancel = el("button", "bento-chatcompose__replycancel");
      cancel.type = "button";
      cancel.setAttribute("aria-label", "Cancel reply");
      cancel.appendChild(el("span", "bento-icon", "×"));
      cancel.addEventListener("click", function () { replyTarget = null; renderDetailBody(); });
      replyBar.appendChild(cancel);
      wrap.appendChild(replyBar);
    }
  }

  // The bubble this send replies to, if one is targeted in this thread. Taking it clears the bar.
  function takeReplyTarget(tid) {
    const target = (replyTarget && replyTarget.tid === tid) ? replyTarget : null;
    if (target) replyTarget = null;
    return target;
  }

  function chatComposer() {
    const wrap = el("div", "bento-chatcompose");
    const tid = currentThread && currentThread.thread_id;
    addReplyBar(wrap, tid);
    const inputRow = el("div", "bento-chatcompose__row");
    const ta = el("textarea", "bento-chatcompose__input");
    ta.rows = 1;
    ta.placeholder = "Message…";
    const send = el("button", "pf-v6-c-button pf-m-primary bento-chatcompose__send");
    send.type = "button";
    send.appendChild(el("span", "pf-v6-c-button__text", "Send"));
    function submit() {
      const text = ta.value.trim();
      if (!text || !tid) return;
      ta.value = "";
      const target = takeReplyTarget(tid);
      const entry = { id: "pending:" + Date.now(), body: text, ts: Date.now() / 1000 };
      (pendingByThread[tid] = pendingByThread[tid] || []).push(entry);
      renderDetailBody();
      detailContent.scrollTop = detailContent.scrollHeight;
      sendChatReply(tid, text, target && target.smid).then(function (draftId) {
        // Keep the draft id on the pending bubble: a delivery failure that comes back later (pollSendFailures)
        // is matched to this bubble by it, and Retry/Edit act on it (a2795 M19).
        entry.draftId = draftId;
        bubbledDrafts.add(draftId);
      }, function (err) {
        console.warn("Bento: chat send failed", err);
        entry.failed = true;
        entry.draftId = err && err.draftId;
        if (entry.draftId) bubbledDrafts.add(entry.draftId);
        showToast("Couldn't send that message.", "danger");
        renderDetailBody();
      });
    }
    send.addEventListener("click", submit);
    ta.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
    });
    inputRow.appendChild(ta);
    inputRow.appendChild(send);
    wrap.appendChild(inputRow);
    return wrap;
  }

  // The Summary tab's body for ONE message: a summary of this message plus a one-line note of its
  // attachments ("2 images, 1 PDF"). Falls back to the verbatim body when there is no summary yet
  // (never blank) or when the original is already no longer than its summary (a one-liner is shown
  // as-is rather than "expanded"). The note shows only for a message whose files aren't listed by name.
  function renderSummaryBody(m, host) {
    const digest = m.newsletter && m.newsletter.digest;
    const senderToggle = m.source === "gmail" && m.newsletter && m.newsletter.sender ? newsletterSenderToggle(m) : null;
    if (digest && (digest.summary || "").trim()) {
      // A newsletter's context-aware summary, then its golden nuggets: each a fact, why it matters
      // to Scott, and what became of it in his memory server. All of it goes in through textContent.
      host.appendChild(el("div", "bento-message__body", digest.summary));
      const nuggets = digest.nuggets || [];
      if (nuggets.length) {
        const list = el("ul", "bento-nuggets");
        nuggets.forEach(function (n) { list.appendChild(nuggetItem(n)); });
        host.appendChild(list);
      }
      if (digest.note) host.appendChild(el("div", "bento-message__attnote", digest.note));
      host.appendChild(senderToggle);
      return;
    }
    const summary = (m.summary || "").trim();
    const bodyText = (m.body_text || "").trim() || (m.snippet || "").trim();
    if (!summary || bodyText.length <= summary.length) {
      renderMessageBody(m, host); // no summary yet, or already short: show the real message
    } else {
      const body = el("div", "bento-message__body");
      body.textContent = summary; // model-derived text: textContent-safe, CSS preserves wrapping
      host.appendChild(body);
      const note = m.files && m.files.length ? "" : (m.attachments || "").trim(); // the names say it better
      if (note) host.appendChild(el("div", "bento-message__attnote", note));
    }
    if (senderToggle) host.appendChild(senderToggle);
  }

  // One nugget: the fact, why it matters, a link to its article, and a Save / Unsave toggle for
  // Scott's memory server (nothing is saved until he presses Save, unless auto-save is on).
  function nuggetItem(n) {
    const saved = !!n.saved_at && !n.undone_at;
    const li = el("li", "bento-nugget" + (saved ? " bento-nugget--saved" : ""));
    const text = el("div", "bento-nugget__text");
    if (/^https?:\/\//i.test(n.url || "")) {
      // The nugget itself opens its article (the real address once saved).
      const link = el("a", "bento-nugget__link", n.text);
      link.href = n.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      text.appendChild(link);
    } else {
      text.textContent = n.text;
    }
    li.appendChild(text);
    if (n.why) li.appendChild(el("div", "bento-nugget__why", n.why));
    const state = el("div", "bento-nugget__state");
    if (saved && !n.memory_ref) {
      state.appendChild(document.createTextNode("Saved (the memory server gave no id, so it can't be unsaved)"));
      li.appendChild(state);
      return li;
    }
    if (saved) state.appendChild(document.createTextNode("Saved · "));
    else if (n.error) state.appendChild(document.createTextNode(n.error + " · "));
    const toggle = el("button", "pf-v6-c-button pf-m-link pf-m-inline", saved ? "Unsave" : "Save");
    toggle.type = "button";
    toggle.addEventListener("click", function () {
      toggle.disabled = true;
      postJSON("/api/nuggets/" + encodeURIComponent(n.id) + (saved ? "/undo" : "/save"), {})
        .then(function (resp) {
          if (saved) {
            n.undone_at = new Date().toISOString();
          } else {
            n.saved_at = resp.saved_at;
            n.memory_ref = resp.memory_ref;
            n.url = resp.url || n.url;
            n.undone_at = "";
            n.error = "";
          }
          li.replaceWith(nuggetItem(n));
        })
        .catch(function (err) {
          console.warn("Bento: nugget " + (saved ? "unsave" : "save") + " failed", err);
          toggle.disabled = false;
          showToast(saved ? "Couldn't remove that nugget from memory." : "Couldn't save that nugget to memory.", "danger");
        });
    });
    state.appendChild(toggle);
    li.appendChild(state);
    return li;
  }

  // Scott's per-sender newsletter override: Auto (detected from the list headers), Always, Never.
  function newsletterSenderToggle(m) {
    const wrap = el("label", "bento-newsletter-sender");
    wrap.appendChild(document.createTextNode("Newsletter nuggets for " + m.newsletter.sender + ":"));
    const sel = el("select");
    [["auto", "Auto"], ["on", "Always"], ["off", "Never"]].forEach(function (pair) {
      const opt = el("option", null, pair[1]);
      opt.value = pair[0];
      sel.appendChild(opt);
    });
    sel.value = m.newsletter.mode || "auto";
    sel.addEventListener("change", function () {
      postJSON("/api/newsletter-senders", {
        account: currentThread && currentThread.account, sender: m.newsletter.sender, mode: sel.value,
      }).then(function () {
        m.newsletter.mode = sel.value === "auto" ? "" : sel.value;
        if (currentThread) openThread(currentThread.thread_id); // re-read detection and digests
      }).catch(function (err) {
        console.warn("Bento: newsletter override failed", err);
        showToast("Couldn't change that sender.", "danger");
      });
    });
    wrap.appendChild(sel);
    return wrap;
  }

  // True when any message in the open thread has a body but no summary yet (so a Summary-tab open
  // should ask the server to fill the gaps). Used to avoid a doomed request on a fully-summarised
  // thread or one with nothing but empty shells.
  function threadHasUnsummarizedMessage() {
    const msgs = (currentThread && currentThread.messages) || [];
    return msgs.some(function (m) {
      const awaitingDigest = m.newsletter && m.newsletter.detected && !m.newsletter.digest;
      return (m.body_text || m.snippet) && (!(m.summary || "").trim() || awaitingDigest);
    });
  }

  // Opening a Gmail, Messages, Slack or Messenger conversation marks it read, like the app itself: fire the read
  // action and drop the unread indicators at once (no undo toast -- opening isn't destructive). For Messenger the
  // server keeps the read Bento-local, sending no "Seen", unless Scott turned its read mirror on; that keeps the
  // a2795/a2820 "no Seen on a mere open" protection for the mirror-off default while making an opened chat read
  // (a2859). LinkedIn (and any other chat source) stays untouched: its read always goes live, so opening one
  // would always show "Seen" -- that waits for an explicit Mark as read.
  function markThreadReadOnOpen(threadId) {
    // Drop the flag on EVERY copy of the row -- a chat opened from search has a fresh row in searchResults as well
    // as (maybe) one in allThreads, and the toolbar's read/unread verb reads the search copy first; updating only
    // allThreads left a search-opened chat showing Mark read and a bold row after the read had already landed.
    const rows = searchResults.concat(allThreads).filter(function (x) { return x.thread_id === threadId; });
    const t = rows[0];
    if (!t || !t.unread
      || (bentoIsChatSource(t.source) && t.source !== "messages" && t.source !== "slack" && t.source !== "messenger")) return;
    rows.forEach(function (r) { r.unread = false; });
    const acct = (nav.accounts || []).find(function (a) { return a.address === t.account; });
    if (acct && Number(acct.unread) > 0) acct.unread = Number(acct.unread) - 1;
    renderSidebar();      // account unread badge drops now
    applyCurrentView();   // the row un-bolds now
    fetch("/api/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "read", thread_ids: [threadId] }),
    }).catch(function (err) { console.warn("Bento: marking read on open failed", err); /* a later sweep reconciles; opening never toasts */ });
  }

// The deep link that opens a Gmail thread in Gmail itself. authuser=<address> selects the right
// mailbox regardless of its /u/<n> index, and the thread is addressed by its Gmail id (our thread_id
// minus the "gmail:" prefix) under #all. Returns "" when there is no usable id.
function gmailThreadUrl(thread) {
  if (!thread) return "";
  const id = String(thread.thread_id || "").replace(/^gmail:/, "");
  if (!id) return "";
  const acct = thread.account;
  const query = acct ? ("?authuser=" + encodeURIComponent(acct)) : "";
  return "https://mail.google.com/mail/u/0/" + query + "#all/" + id;
}

// Test-only surface (node). In the browser this is a classic script sharing one global scope with the
// other app-*.js parts; under node the thread renderers are exported so tests/js can give them a tiny
// fake DOM and assert on the nodes they build (the capability-contract gating in #10). The browser
// never sees this -- `module` is undefined there, same guard as app.js / app-helpers.js.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { renderMessageCard, messageToolbar, gmailThreadUrl, bentoConfirmDialog, markThreadReadOnOpen };
}

