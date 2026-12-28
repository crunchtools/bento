// Bento web app — shell: overlay/sync wiring, event hookup and initial load (the boot tail).
// Split from app.js (a2773); loaded LAST so every area function it wires is already defined.
"use strict";

  // --- Thread detail -------------------------------------------------------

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

  function wrapEmailHtml(html, allowImages) {
    const style =
      "<style>html,body{margin:0;padding:0;}" +
      "body{font:14px/1.5 Arial,Helvetica,sans-serif;color:#151515;" +
      "word-wrap:break-word;overflow-wrap:break-word;}" +
      "img{max-width:100%;height:auto;}" +
      "table{max-width:100%;}" +
      "*{max-width:100%;box-sizing:border-box;}</style>";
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
      iframe.srcdoc = wrapEmailHtml(html, allowImages);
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
    if (!text) text = "Only the preview was captured; open Gmail to fetch the full message.";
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
  function renderReactions(m, host) {
    const reactions = (m && m.reactions) || [];
    if (!reactions.length) return;
    const row = el("div", "bento-msg__reactions");
    for (let i = 0; i < reactions.length; i++) {
      const r = reactions[i] || {};
      if (!r.emoji) continue;
      const pill = el("span", "bento-reaction");
      pill.appendChild(el("span", "bento-reaction__emoji", String(r.emoji)));
      const count = parseInt(r.count, 10);
      if (count && count > 1) pill.appendChild(el("span", "bento-reaction__count", String(count)));
      row.appendChild(pill);
    }
    if (row.childNodes.length) host.appendChild(row);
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
    const who = (m.from_name || m.from_address || "?").trim();
    const initial = (who.replace(/^[^A-Za-z0-9]+/, "")[0] || "?").toUpperCase();
    const av = el("span", "bento-avatar bento-msg__avatar", initial);
    const account = m.account || (currentThread && currentThread.account) || "";
    av.style.backgroundColor = senderColor(m, account);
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

  // One message card. Earlier messages in a multi-message thread start collapsed (a single line:
  // sender · snippet · date) and expand on click; the newest stays open.
  function renderMessageCard(m, expanded, summaryMode) {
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

    // "to me ▾" — the same Gmail recipients line on every source, toggling the From/To/Date/Subject
    // detail rows. For email the recipients are the To/Cc addresses; for Slack they are the channel or
    // DM members; for a text they are the contact or me. A chat mirror has no email address or subject,
    // so those rows are simply omitted, but the line and its layout are identical.
    const isChat = bentoIsChatSource(m.source);
    const meta = el("button", "bento-msg__meta");
    meta.type = "button";
    meta.setAttribute("aria-expanded", "false");
    meta.appendChild(el("span", "bento-msg__to", "to " + (recipientHint(m) || "…")));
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

    head.appendChild(idblock);

    const right = el("div", "bento-msg__right");
    right.appendChild(el("span", "bento-msg__time", cardTimeText(m.timestamp, m.date)));
    const starred = !!m.starred;
    right.appendChild(cardIcon(svgIcon(starred ? "star" : "starOutline"),
      starred ? "Starred" : "Star", function () {
        if (currentThread) doThreadAction("star", [currentThread.thread_id], !starred);
      }));
    right.appendChild(cardIcon(svgIcon("react"), "React (coming soon)")); // inert
    // Reply only where the source can send (Gmail, Slack); a read-only text source shows none.
    if (bentoSourceCanSend(m.source)) {
      right.appendChild(cardIcon(svgIcon("reply"), "Reply", function () {
        if (currentThread) openEditor("reply", currentThread.thread_id);
      }));
    }
    right.appendChild(cardIcon(svgIcon("more"), "More")); // inert overflow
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
    if (summaryMode) renderSummaryBody(m, bodyWrap);
    else renderMessageBody(m, bodyWrap);
    renderPhotos(m, bodyWrap);
    renderReactions(m, bodyWrap);
    card.appendChild(bodyWrap);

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
    function act(icon, label, fn, cls) {
      const b = cardIcon(svgIcon(icon), label, fn);
      if (cls) b.classList.add(cls);
      return b;
    }
    function openLabels(e) {
      const anchor = e && (e.currentTarget || (e.target && e.target.closest("button")));
      if (currentThread) openLabelPicker(currentThread.messages || [], function () {
        renderDetailLabelsBar(); renderDetailBody();
      }, { anchor: anchor });
    }
    // One email-shaped toolbar for every source. Archive, Delete (trash), Mark unread, Snooze, Move to
    // and Labels all apply to Slack and Messages too — Bento applies them locally and (for Gmail)
    // mirrors them out. The only Slack-specific affordance is the web permalink, folded into the
    // right-hand "Open in …" button below; Messages has no link out.
    const slackPermalink = currentThread && (currentThread.source === "slack" ||
      (currentThread.messages || []).some(function (m) { return m && m.source === "slack"; }))
      ? (currentThread.messages || []).map(function (m) { return m && m.permalink; }).find(Boolean)
      : null;
    // Primary actions: always visible, even on the narrowest phone (Gmail-app style).
    left.appendChild(act("archive", "Archive", function () {
      if (tid) { doThreadAction("archive", [tid]); exitThread(); }
    }));
    left.appendChild(act("delete", "Delete", function () {
      if (tid) { doThreadAction("trash", [tid]); exitThread(); }
    }));
    left.appendChild(act("unread", "Mark unread", function () {
      if (tid) { doThreadAction("unread", [tid]); exitThread(); }
    }));
    // Secondary actions: inline on wide screens, collapsed into the ⋮ menu on narrow (CSS-driven).
    const secondary = [
      { icon: "spam", label: "Report spam", fn: null },
      { icon: "snooze", label: "Snooze", fn: function () { if (tid) openSnoozePicker([tid]); } },
      { icon: "tasks", label: "Add to tasks", fn: null },
      { icon: "move", label: "Move to", fn: function () { if (tid) doMoveTo([tid]); } },
      { icon: "label", label: "Labels", fn: openLabels }
    ];
    secondary.forEach(function (it) {
      left.appendChild(act(it.icon, it.label, it.fn, "bento-mtoolbar__secondary"));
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
    // Open-in-new: inert for mail (no per-thread web URL), but a real link out for Slack threads.
    right.appendChild(slackPermalink
      ? act("openNew", "Open in Slack", function () { window.open(slackPermalink, "_blank", "noopener"); },
        "bento-mtoolbar__secondary")
      : act("openNew", "Open in new window", null, "bento-mtoolbar__secondary"));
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

  function renderDetailBody() {
    detailContent.textContent = "";
    detailFrames = [];
    if (!currentThread) return;

    const messages = currentThread.messages || [];
    if (messages.length === 0) {
      detailContent.appendChild(el("p", "bento-note", "This thread has no messages."));
      return;
    }

    // One card per message, oldest first (newest at the bottom), drawn the same email shape for every
    // source: only the newest message stays expanded, the rest collapse to their preview line. Slack's
    // channel/DM members ride each message's "to …" header line, so there is no separate participants
    // row above the thread. (A chat-log view that expands the whole history is later work, bento#48.)
    const summaryMode = viewMode === "summary";
    // Long threads load the newest page; a "Load older" control at the top pages the rest in on
    // demand (older messages collapsed, like Gmail), keeping the reader's scroll position put.
    if (currentThread.older_cursor) detailContent.appendChild(loadOlderControl());
    const lastIndex = messages.length - 1;
    messages.forEach(function (m, i) {
      detailContent.appendChild(renderMessageCard(m, i === lastIndex, summaryMode));
    });

    // Reply pills only where the thread's source can send (Gmail, Slack); a read-only text source
    // shows none. bottomReplyPills itself drops Reply all / Forward for Slack (thread replies only).
    const source = (messages[0] && messages[0].source) || currentThread.source;
    if (bentoSourceCanSend(source)) detailContent.appendChild(bottomReplyPills(source));
  }

  // The Summary tab's body for ONE message: a summary of this message plus a one-line note of its
  // attachments ("2 images, 1 PDF"). Falls back to the verbatim body when there is no summary yet
  // (never blank) or when the original is already no longer than its summary (a one-liner is shown
  // as-is rather than "expanded"). Images/attachments collapse to the note only in the summary path.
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
      const note = (m.attachments || "").trim();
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

  // Opening a Gmail conversation marks it read, like Gmail itself. Fire the existing read action
  // (it mirrors to Gmail through the extension and flips Bento's unread at once, so the badge stays
  // dropped after the next nav refresh) and drop the unread indicators immediately -- no undo toast,
  // because opening isn't a destructive action. Chat (Slack, Messages) has no read state Bento can
  // mirror, so it's left untouched.
  function markGmailThreadReadOnOpen(threadId) {
    const t = allThreads.find(function (x) { return x.thread_id === threadId; });
    if (!t || bentoIsChatSource(t.source) || !t.unread) return;
    t.unread = false;
    const acct = (nav.accounts || []).find(function (a) { return a.address === t.account; });
    if (acct && Number(acct.unread) > 0) acct.unread = Number(acct.unread) - 1;
    renderSidebar();      // account unread badge drops now
    applyCurrentView();   // the row un-bolds now
    fetch("/api/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "read", thread_ids: [threadId] }),
    }).catch(function (err) { console.warn("Bento: summarize-on-open failed", err); /* a later sweep reconciles; opening never toasts */ });
  }

  // ---- List + thread routing (Gmail-style) ------------------------------------
  //
  // The hash fully describes the view so browser-back and reload restore it: the list selection
  // (All inboxes / a folder / a label) and the page always ride in the hash as `v=<view>&p=<n>`,
  // and an open thread prefixes `thread/<id>`. The list entry is kept current with replaceState as
  // the page/selection change; opening a thread pushState's over it, so one back returns to the
  // same list page (and restores scroll + selection). Phone keeps its full-screen overlay; routing
  // is identical. On desktop the detail REPLACES the list pane (CSS keys on .is-detail-open).
  let listScrollTop = 0;
  // The thread id currently rendered in the detail pane, so setViewMode can tell a tab toggle
  // (same thread -> preserve scroll/expanded) from a fresh open (new thread -> defaults).
  let renderedThreadId = "";
  // True once we pushState'd a thread entry this session, so exitThread knows a history.back() will
  // land on the list (vs a reload that opened straight onto a thread, with no list entry behind it).
  let threadPushed = false;

  // selection <-> compact hash token. Colons separate fields; emails/ids/paths carry no colon.
  function encodeView(sel) {
    sel = sel || selection;
    if (sel.kind === "folder") {
      return "folder:" + encodeURIComponent(sel.account || "") + ":" + encodeURIComponent(sel.folder || "");
    }
    if (sel.kind === "label") {
      return "label:" + encodeURIComponent(sel.account || "") + ":" + (sel.id == null ? "" : sel.id) +
        ":" + encodeURIComponent(sel.path || "");
    }
    return "inbox";
  }
  function parseView(str) {
    if (!str) return null;
    const parts = str.split(":");
    if (parts[0] === "inbox") return { kind: "allinboxes" };
    if (parts[0] === "folder") {
      return { kind: "folder", account: decodeURIComponent(parts[1] || ""), folder: decodeURIComponent(parts[2] || "") };
    }
    if (parts[0] === "label") {
      const id = parts[2] === "" ? null : Number(parts[2]);
      return { kind: "label", account: decodeURIComponent(parts[1] || ""), id: id, path: decodeURIComponent(parts[3] || "") };
    }
    return null;
  }
  function sameSelection(a, b) {
    if (!a || !b || a.kind !== b.kind) return false;
    if (a.kind === "folder") return a.account === b.account && a.folder === b.folder;
    if (a.kind === "label") return a.account === b.account && String(a.id) === String(b.id) && (a.path || "") === (b.path || "");
    return true; // allinboxes
  }

  // Parse the current hash into {threadId, view, page}.
  function hashState() {
    const raw = (location.hash || "").replace(/^#/, "");
    const parts = raw.split("&");
    let threadId = "", view = null, page = 0;
    const mh = /^thread\/(.+)$/.exec(parts[0] || "");
    if (mh) threadId = decodeURIComponent(mh[1]);
    for (let i = 0; i < parts.length; i++) {
      const eq = parts[i].indexOf("=");
      if (eq < 0) continue;
      const k = parts[i].slice(0, eq), val = parts[i].slice(eq + 1);
      if (k === "v") view = parseView(val);
      else if (k === "p") { const n = parseInt(val, 10); if (!isNaN(n)) page = n; }
    }
    return { threadId: threadId, view: view, page: page };
  }
  function viewTail() { return "v=" + encodeView() + "&p=" + pageIndex; }
  function listHash() { return "#" + viewTail(); }
  function threadHash(id) { return "#thread/" + encodeURIComponent(id) + "&" + viewTail(); }

  // Keep the list history entry in step with the current selection + page (replaceState, no new
  // entry). A no-op while a thread is routed, so it never clobbers the thread hash.
  function syncListHash() {
    if (searchMode) return; // server-search is transient; leave the underlying view's hash alone
    if (hashState().threadId) return; // a thread is routed; don't clobber its hash
    const h = listHash();
    if (location.hash !== h) history.replaceState(null, "", h);
  }

  // User action from a row: push a history entry (so browser-back returns to the list) and render.
  // ``opts.replace`` (prev/next stepping) swaps the entry instead, so one back always lands on the list.
  function openThread(threadId, opts) {
    if (!threadId) return;
    const replace = !!(opts && opts.replace);
    if (!replace && detailView.hidden) {
      const sec = document.querySelector(".bento-list-section");
      listScrollTop = sec ? sec.scrollTop : 0;
    }
    const hash = threadHash(threadId);
    if (location.hash === hash) return renderThread(threadId);
    if (replace) {
      history.replaceState(null, "", hash);
    } else {
      history.pushState(null, "", hash);
      threadPushed = true;
    }
    return renderThread(threadId);
  }

  // Leave the detail. If we pushed a thread entry, step back (so the URL clears and the browser-back
  // button stays consistent); otherwise (reloaded straight onto a thread) close in place and restore
  // the list hash. Used by the back arrow, Escape and every action that closes the detail.
  function exitThread() {
    if (hashState().threadId && threadPushed) { history.back(); return; }
    closeThreadPane();
    history.replaceState(null, "", listHash());
  }

  function closeThreadPane() {
    // Invalidate any in-flight thread open: a cached paint may have opened the pane and
    // the user closed it before the network copy landed — bumping the token makes that
    // slower network paint bail instead of re-opening the pane the user just closed.
    threadLoadSeq++;
    renderedThreadId = "";
    threadPushed = false;
    if (detailView.hidden) return;
    closeOverlay(detailView);
    if (pageEl) pageEl.classList.remove("is-detail-open");
    const sec = document.querySelector(".bento-list-section");
    if (sec) sec.scrollTop = listScrollTop;
  }

  // Reconcile the whole view to the URL: restore the list selection + page (reloading the list when
  // the selection changed), then open/close the thread the hash names. Drives reload and browser-back.
  function applyRoute() {
    const st = hashState();
    if (st.view) {
      if (!sameSelection(st.view, selection)) {
        selection = st.view;
        renderSidebar();
        loadThreads(st.page); // async; page clamped in applyCurrentView
      } else if (!st.threadId) {
        // Same view, returning to the list: restore the page in place (don't refetch).
        pageIndex = st.page || 0;
        applyCurrentView();
      }
    }
    if (st.threadId) {
      if (!currentThread || currentThread.thread_id !== st.threadId) renderThread(st.threadId);
    } else {
      closeThreadPane();
    }
  }

  async function renderThread(threadId) {
    if (!threadId) return;
    const seq = ++threadLoadSeq;
    markGmailThreadReadOnOpen(threadId);

    // Apply a thread-detail object to the detail UI. Called for the instant cached
    // paint and again for the fresh server copy; the overlay is opened only once, so
    // a second (network) paint updates content without re-pushing it on the stack.
    function show(threadDetail) {
      if (seq !== threadLoadSeq) return;
      currentThread = threadDetail;

      const title = threadDetail.title || threadDetail.subject || "(no subject)";
      detailTitle.textContent = bentoIsChatSource(threadDetail.source) ? slackUnescape(title) : title;

      // Subtitle: From / date, drawn from the first message when available.
      const first = (threadDetail.messages && threadDetail.messages[0]) || {};
      const who = (first.from_name || first.from_address || "").trim();
      const when = formatDetailDate(first.timestamp, first.date);
      const parts = [];
      if (who) parts.push(who);
      if (when) parts.push(when);
      detailSubtitle.textContent = parts.join("  ·  ");

      // The action toolbar (back + actions + N of M) is the top row, above the subject.
      detailActionRow.textContent = "";
      detailActionRow.appendChild(messageToolbar());
      renderDetailLabelsBar();
      // Open on the account's preferred tab (Gmail→Summary, Slack→Original by default). setViewMode
      // kicks off summary generation itself when Summary is the shown tab, so no extra call here.
      // When the account has no AI (personal + no OpenRouter key), Summary can't work: disable that
      // toggle and open on Original so we never show an empty tab or fire a doomed model call.
      const aiOn = accountAiEnabled(threadDetail.account);
      toggleSummary.disabled = !aiOn;
      toggleSummary.title = aiOn ? "" : "Add an OpenRouter key to enable summaries.";
      currentThread._summaryRequested = false;
      setViewMode(aiOn ? accountDefaultTab(threadDetail.account) : "original");
      if (detailView.hidden) {
        openOverlay(detailView, detailPanel);
        if (pageEl) pageEl.classList.add("is-detail-open");
      }
    }

    // Instant paint from the local cache when we have this thread (the <100 ms open).
    let paintedSig = null;
    if (bentoCache) {
      // Instant detail paint from cache. getDetail swallows and logs its own
      // failures (returning null), so a cache fault just falls through to fetch.
      const cached = await bentoCache.getDetail(threadId);
      if (seq === threadLoadSeq && cached) { paintedSig = JSON.stringify(cached); show(cached); }
    }
    try {
      const threadDetail = await getJSON("/api/threads/" + encodeURIComponent(threadId));
      // A slower earlier open must not clobber a thread the user has since switched to.
      if (seq !== threadLoadSeq) return;
      if (bentoCache) bentoCache.putDetail(threadId, threadDetail);
      // Repaint only when we hadn't painted from cache or the server copy actually
      // differs — avoids a redundant re-render and a second summary request.
      if (paintedSig === null || JSON.stringify(threadDetail) !== paintedSig) show(threadDetail);
    } catch (err) {
      // Don't show a stale error over a thread the user has since switched to.
      if (seq !== threadLoadSeq) return;
      // If the cached paint already put this thread on screen, keep it rather than
      // covering it with an error — stale-but-readable beats a blank failure.
      const painted = currentThread && String(currentThread.thread_id) === String(threadId);
      if (!painted) showError("Couldn't open that thread.");
    }
  }

  // Ask the server to summarise any of the open thread's messages that lack a per-message summary
  // (open threads are summarised on demand; the rest are backfilled by the daemon). Cached ones
  // already render via renderDetailBody; when new summaries land, fold them into the messages and
  // re-render the Summary tab in place. Degrades silently (no model -> bodies stay verbatim).
  function renderDetailSummary(threadId) {
    // One request per open thread, even if the user toggles to Summary more than once.
    if (currentThread && currentThread.thread_id === threadId) {
      if (currentThread._summaryRequested) return;
      currentThread._summaryRequested = true;
    }
    postJSON("/api/threads/" + encodeURIComponent(threadId) + "/summarize", {})
      .then(function (res) {
        // Ignore a stale response if the user already moved to another thread.
        if (!currentThread || currentThread.thread_id !== threadId) return;
        const items = (res && res.messages) || [];
        const newsletters = (res && res.newsletters) || [];
        if (!items.length && !newsletters.length) return;
        const byId = {};
        (currentThread.messages || []).forEach(function (m) { byId[m.message_id] = m; });
        let changed = false;
        items.forEach(function (it) {
          const m = byId[it.message_id];
          if (m && it.summary && m.summary !== it.summary) { m.summary = it.summary; changed = true; }
        });
        newsletters.forEach(function (it) {
          const m = byId[it.message_id];
          if (m && it.newsletter && it.newsletter.digest) { m.newsletter = it.newsletter; changed = true; }
        });
        // Re-render through setViewMode so scroll position and expanded cards are preserved; the
        // _summaryRequested guard above keeps this from firing a second request.
        if (changed && viewMode === "summary") setViewMode("summary");
      })
      .catch(function (err) { console.warn("Bento: best-effort summarize failed", err); /* best effort */ });
  }

  // --- Compose / reply editor ----------------------------------------------
  // A draft is created server-side at once and autosaved as Scott types. It only ever LEAVES by
  // the Send button, which arms a one-time token and posts it to the single send path.

  let currentDraft = null;
  let editorSaveTimer = null;

  const EDITOR_TITLES = {
    reply: "Reply", reply_all: "Reply all", forward: "Forward", compose: "New message",
  };

  async function populateEditorFrom(selected) {
    editorFrom.textContent = "";
    let accounts = [];
    try {
      const res = await getJSON("/api/accounts");
      accounts = ((res && res.accounts) || []).filter(function (a) { return a.enabled; });
    } catch (err) { console.warn("Bento: name lookup failed, using selected address", err); }
    if (!accounts.length && selected) accounts = [{ address: selected }];
    accounts.forEach(function (a) {
      const opt = document.createElement("option");
      opt.value = a.address;
      opt.textContent = a.display_name ? a.display_name + " <" + a.address + ">" : a.address;
      if (a.address === selected) opt.selected = true;
      editorFrom.appendChild(opt);
    });
  }

  function fillEditorFields(d) {
    editorTo.value = d.to || "";
    editorCc.value = d.cc || "";
    editorSubject.value = d.subject || "";
    editorBody.value = d.body || "";
    document.getElementById("editor-title").textContent = EDITOR_TITLES[d.kind] || "New message";
    // Chat (Slack, Messages) has no email recipient/subject fields. Bento never opens the editor for
    // a read-only Messages thread, but hide the fields for any chat draft defensively.
    const chat = bentoIsChatSource(d.source);
    // Slack posts into the open thread via the Slack tab; Messages is read-only and never sends.
    editorStatus.textContent = d.source === "slack"
      ? "Open this Slack thread in your Slack tab, then Send."
      : d.source === "messages"
        ? "Messages is read-only — you can't send texts from Bento."
        : "";
    editorTo.closest(".bento-editor__row").hidden = chat;
    editorCc.closest(".bento-editor__row").hidden = chat;
    editorSubject.closest(".bento-editor__row").hidden = chat;
  }

  async function openEditor(kind, threadId) {
    try {
      const d = await postJSON("/api/drafts", { kind: kind, thread_id: threadId || "" });
      await showEditorFor(d);
    } catch (err) {
      showError("Couldn't open the editor.");
    }
  }

  // Reopen an existing draft in the editor (used by the send-failure Retry).
  async function openDraftById(draftId) {
    try {
      const d = await getJSON("/api/drafts/" + encodeURIComponent(draftId));
      await showEditorFor(d);
    } catch (err) {
      showError("Couldn't reopen that draft.");
    }
  }

  async function showEditorFor(d) {
    currentDraft = d;
    await populateEditorFrom(d.account);
    fillEditorFields(d);
    openOverlay(editorView, editorPanel);
  }

  function scheduleEditorSave() {
    if (!currentDraft) return;
    editorStatus.textContent = "Saving…";
    if (editorSaveTimer) clearTimeout(editorSaveTimer);
    editorSaveTimer = setTimeout(saveEditor, 700);
  }

  async function saveEditor() {
    if (!currentDraft) return null;
    try {
      const d = await postJSON2("PATCH", "/api/drafts/" + currentDraft.id, {
        account: editorFrom.value,
        to: editorTo.value,
        cc: editorCc.value,
        subject: editorSubject.value,
        body: editorBody.value,
      });
      currentDraft = d;
      editorStatus.textContent = "Saved";
      return d;
    } catch (err) {
      editorStatus.textContent = "Not saved";
      return null;
    }
  }

  async function aiDraft() {
    if (!currentDraft) return;
    // Persist the user's latest subject/recipients so the model drafts against them, not stale
    // server content. If that save failed, don't draft against the old state -- stop and say so.
    const saved = await saveEditor();
    if (saved === null) {
      showToast("Couldn't save your changes — try again before drafting.", "danger");
      return;
    }
    editorStatus.textContent = "Drafting…";
    editorAi.disabled = true;
    try {
      const d = await postJSON("/api/drafts/" + currentDraft.id + "/ai", {});
      currentDraft = d;
      if (d.unavailable) {
        showToast("AI drafting needs the model configured.", "danger");
        editorStatus.textContent = "";
      } else {
        editorBody.value = d.body || editorBody.value;
        editorStatus.textContent = "Drafted — review before sending";
      }
    } catch (err) {
      showToast("Couldn't draft that.", "danger");
      editorStatus.textContent = "";
    } finally {
      editorAi.disabled = false;
    }
  }

  // THE send action: save, arm a one-time token, then post it to the single send path.
  async function sendEditor() {
    if (!currentDraft) return;
    // Messages is a read-only mirror: Bento never sends a text. Nothing opens the editor for a
    // Messages thread, so this only ever guards a stray draft, but refuse it outright.
    if (currentDraft.source === "messages") {
      showToast("Messages is read-only — you can't send texts from Bento.", "danger");
      return;
    }
    if (!editorTo.value.trim() && editorFrom.value && currentDraft.source !== "slack") {
      showToast("Add a recipient first.", "danger");
      return;
    }
    editorSend.disabled = true;
    try {
      // Never arm/send against stale server content: if the save of the user's latest edits
      // failed, saveEditor returns null -- stop here rather than send what the server last had.
      const saved = await saveEditor();
      if (saved === null) {
        showToast("Couldn't save your changes — not sent.", "danger");
        return;
      }
      const armed = await postJSON("/api/drafts/" + currentDraft.id + "/arm", {});
      await postJSON("/api/drafts/" + currentDraft.id + "/send", { token: armed.token });
      showToast("Send queued — your browser will deliver it.", "success");
      closeEditor();
    } catch (err) {
      showToast("Couldn't queue that send.", "danger");
    } finally {
      editorSend.disabled = false;
    }
  }

  async function discardEditor() {
    if (currentDraft) {
      try { await fetch("/api/drafts/" + currentDraft.id, { method: "DELETE" }); } catch (e) { console.warn("Bento: draft delete failed", e); }
    }
    closeEditor();
  }

  function closeEditor() {
    if (editorSaveTimer) { clearTimeout(editorSaveTimer); editorSaveTimer = null; }
    currentDraft = null;
    closeOverlay(editorView);
    loadDrafts();
  }

  // --- Label picker --------------------------------------------------------

  function showPickerStatus(kind, message) {
    pickerStatus.textContent = "";
    if (message) pickerStatus.appendChild(buildAlert(kind, "status", message));
  }

  // Apply (add/remove) one label to every target message. Each POST returns the
  // message's full label_ids, which we map back to label objects locally.
  async function applyLabelToTargets(labelId, add) {
    const body = add ? { add: [labelId] } : { remove: [labelId] };
    for (let i = 0; i < pickerMessages.length; i++) {
      const m = pickerMessages[i];
      if (!m || m.message_id == null) continue;
      const res = await postJSON(
        "/api/messages/" + encodeURIComponent(m.message_id) + "/labels",
        body
      );
      const ids = (res && res.label_ids) || [];
      m.labels = ids
        .map(function (id) { return labelsById.get(id); })
        .filter(function (l) { return !!l; });
    }
    pickerDirty = true;
    // Track the session's net adds (for undo) and a name for the toast.
    if (add) {
      labelUndoAdded.add(labelId);
      // labelsById is built from the per-account nav tree; a global/customer label (e.g. JPMC) lives
      // in the picker's own `labels` list but not there, so fall back to it to name the undo toast.
      const lab = labelsById.get(labelId) || labels.find(function (l) { return l.id === labelId; });
      if (lab) labelUndoName = lab.name || lab.path || "";
    } else {
      labelUndoAdded.delete(labelId);
    }
  }

  // Restore every target message to its pre-picker labels: re-add the originals (incl. the @-labels
  // the server stripped on a customer-label apply) and remove the labels added this session. Customer
  // labels are left out of the add set so re-adding never re-triggers the server's @-label strip; a
  // pre-existing customer label is untouched (it was never removed), so it stays.
  async function undoLabelChange(snap, addedIds) {
    const CUSTOMER = "organizations/customers/";
    try {
      for (let i = 0; i < snap.length; i++) {
        const s = snap[i];
        const snapSet = new Set(s.labels);
        const remove = addedIds.filter(function (id) { return !snapSet.has(id); });
        const add = s.labels.filter(function (id) {
          const l = labelsById.get(id);
          return !(l && String(l.path || "").toLowerCase().indexOf(CUSTOMER) === 0);
        });
        await postJSON("/api/messages/" + encodeURIComponent(s.id) + "/labels",
          { add: add, remove: remove });
      }
    } catch (e) {
      showToast("Couldn't undo the label change.", "danger");
    }
    loadLabels();
    loadFolders(); // restore sidebar label counts (undo re-adds the stripped @-labels)
    loadThreads();
  }

  // After the picker closes with changes, offer an undo of the whole session's label edits.
  function showLabelUndoToast() {
    if (!labelUndoSnapshot) return;
    const snap = labelUndoSnapshot;
    const added = Array.from(labelUndoAdded);
    const msg = labelUndoName ? ("Labeled “" + labelUndoName + "”") : "Labels updated";
    showToast(msg, "success", { label: "Undo", onClick: function () { undoLabelChange(snap, added); } });
  }

  // The tri-state of a label across the picker's targets: "on" (every target has it), "off" (none
  // do), "some" (a subset -> the checkbox shows a dash). Drives the Gmail-style indeterminate state.
  function labelTriState(labelId) {
    let have = 0;
    for (let i = 0; i < pickerMessages.length; i++) {
      const m = pickerMessages[i];
      if ((m.labels || []).some(function (l) { return l && l.id === labelId; })) have++;
    }
    if (have === 0) return "off";
    if (have === pickerMessages.length) return "on";
    return "some";
  }

  // Whether the user has toggled any label away from its initial state (so the footer swaps the
  // Create-new / Manage-labels links for a single Apply, Gmail-style).
  function pickerTouched() {
    let touched = false;
    pickerDesiredState.forEach(function (desired, id) {
      if (desired !== pickerInitialState.get(id)) touched = true;
    });
    return touched;
  }

  function renderPicker() {
    pickerListEl.textContent = "";
    showPickerStatus("success", "");

    // Order by path so nested labels (Parent/Child) read sensibly; filter by the search box
    // (case-insensitive substring on the full path, so "jpmc" finds organizations/Customers/JPMC).
    const q = pickerFilter.trim().toLowerCase();
    const ordered = labels
      .filter(function (l) {
        return !q || String(l.path || l.name || "").toLowerCase().indexOf(q) !== -1;
      })
      .sort(function (a, b) {
        return String(a.path || a.name || "").localeCompare(String(b.path || b.name || ""));
      });

    if (!labels.length) {
      pickerListEl.appendChild(el("p", "bento-note", "No labels yet. Create one below."));
    } else if (q && !ordered.length) {
      pickerListEl.appendChild(el("p", "bento-note", "No labels match “" + pickerFilter + "”."));
    }

    ordered.forEach(function (label) {
      const name = label.path || label.name || "";
      // "Move to" mode: each label is a single click that applies it AND archives, Gmail-style.
      if (pickerMoveHandler) {
        const rowBtn = el("button", "bento-picker__row bento-picker__row--move");
        rowBtn.type = "button";
        rowBtn.appendChild(el("span", "bento-picker__name", name));
        rowBtn.addEventListener("click", function () { pickMoveLabel(label); });
        pickerListEl.appendChild(rowBtn);
        return;
      }
      // Label mode: a plain-name checklist, deferred. Toggling only updates local state; the dash
      // (indeterminate) means only some targets carry the label, and a click resolves it to "on".
      const desired = pickerDesiredState.get(label.id) || "off";
      const row = el("label", "bento-picker__row");
      row.setAttribute("for", "pick-" + label.id);
      const input = el("input", "bento-picker__check");
      input.type = "checkbox";
      input.id = "pick-" + label.id;
      input.checked = desired === "on";
      input.indeterminate = desired === "some";
      input.addEventListener("change", function () {
        const cur = pickerDesiredState.get(label.id);
        const next = cur === "on" ? "off" : "on"; // a click from "some" lands on "on" (now checked)
        pickerDesiredState.set(label.id, next);
        input.indeterminate = false;
        input.checked = next === "on";
        renderPickerFooter();
      });
      row.appendChild(input);
      row.appendChild(el("span", "bento-picker__name", name));
      pickerListEl.appendChild(row);
    });
    renderPickerFooter();
  }

  function pickerFootLink(text, fn) {
    const b = el("button", "pf-v6-c-button pf-m-link pf-m-inline bento-picker__footlink");
    b.type = "button";
    b.appendChild(el("span", "pf-v6-c-button__text", text));
    b.addEventListener("click", fn);
    return b;
  }

  // The footer mirrors Gmail: Create-new / Manage-labels until a toggle, then a single Apply.
  // (Move mode applies on one click, so it never shows Apply.)
  function renderPickerFooter() {
    pickerFooter.textContent = "";
    if (!pickerMoveHandler && pickerTouched()) {
      const apply = el("button", "pf-v6-c-button pf-m-link pf-m-inline bento-picker__apply");
      apply.type = "button";
      apply.appendChild(el("span", "pf-v6-c-button__text", "Apply"));
      apply.addEventListener("click", applyPickerChanges);
      pickerFooter.appendChild(apply);
      return;
    }
    pickerFooter.appendChild(pickerFootLink("Create new", showPickerCreate));
    pickerFooter.appendChild(pickerFootLink("Manage labels", openManageLabels));
  }

  function showPickerCreate() {
    pickerCreateForm.hidden = false;
    pickerNewName.focus();
  }

  // There is no dedicated label manager; that footer button opens Settings (where labels live),
  // falling back to the inline create row if Settings isn't wired here.
  function openManageLabels() {
    if (typeof openSettings === "function") { closeOverlay(labelPickerView); openSettings(); }
    else showPickerCreate();
  }

  // Commit the deferred toggles: add labels turned on and remove labels turned off, across every
  // target. Nothing was written before now. applyLabelToTargets sets pickerDirty, so closing then
  // shows the undo toast and reconciles counts.
  async function applyPickerChanges() {
    const changes = [];
    pickerDesiredState.forEach(function (desired, id) {
      if (desired === pickerInitialState.get(id)) return;
      if (desired === "on") changes.push({ id: id, add: true });
      else if (desired === "off") changes.push({ id: id, add: false });
    });
    if (!changes.length) { closeOverlay(labelPickerView); return; }
    showPickerStatus("success", "");
    try {
      for (let i = 0; i < changes.length; i++) {
        await applyLabelToTargets(changes[i].id, changes[i].add);
      }
    } catch (err) {
      showPickerStatus("danger", "Couldn't update those labels.");
      return;
    }
    if (typeof pickerOnApplied === "function") pickerOnApplied();
    closeOverlay(labelPickerView);
  }

  // Anchor the dropdown just under its trigger on desktop; the phone sheet ignores this (CSS makes
  // it full-screen). A null anchor (keyboard/swipe) centres it near the top.
  function positionPicker() {
    const panel = labelPickerPanel;
    panel.style.transform = "";
    if (narrowMQ.matches) { panel.style.top = panel.style.left = ""; return; }
    if (!pickerAnchor || typeof pickerAnchor.getBoundingClientRect !== "function") {
      panel.style.top = "12vh";
      panel.style.left = "50%";
      panel.style.transform = "translateX(-50%)";
      return;
    }
    const r = pickerAnchor.getBoundingClientRect();
    const width = panel.offsetWidth || 320;
    const maxLeft = window.innerWidth - width - 8;
    let left = r.left;
    if (left > maxLeft) left = Math.max(8, maxLeft);
    panel.style.top = (r.bottom + 4) + "px";
    panel.style.left = left + "px";
  }

  // Move-to pick: apply the one chosen label to the picker's targets, then hand off to the move
  // handler (which archives them). A failure is reported in the picker and leaves it open.
  async function pickMoveLabel(label) {
    showPickerStatus("success", "");
    try {
      await applyLabelToTargets(label.id, true);
    } catch (err) {
      showPickerStatus("danger", "Couldn't move to that label.");
      return;
    }
    const move = {
      snap: labelUndoSnapshot,
      added: Array.from(labelUndoAdded),
      name: labelUndoName || label.name || label.path || "",
    };
    const handler = pickerMoveHandler;
    pickerDirty = false;      // suppress the generic label-undo toast; the move shows its own combined one
    pickerMoveHandler = null;
    closeOverlay(labelPickerView);
    if (handler) handler(move);
  }

  // Gmail's "Move to": pick ONE label, apply it, and archive — as a single undoable step (one toast
  // reverts BOTH). Works from the detail view, the list bulk bar, the keyboard (v) and the phone swipe,
  // and on multi-select. The label mirror rule still runs server-side (a customer label strips @-labels).
  // ---- Snooze (Bento-local: the thread leaves the inbox until it's due; Gmail's own snooze is
  // not mirrored). Presets as Gmail offers them, plus a date & time picker.
  function snoozeWhenText(when, short) {
    // Short (the menu's right column) is weekday + time, unless it's 6+ days out, when a bare
    // weekday would read as this week's: then the date shows too ("Mon, Jan 4, 8:00 AM").
    const soon = when.getTime() - Date.now() < 6 * 86400000;
    const opts = short && soon
      ? { weekday: "short", hour: "numeric", minute: "2-digit" }
      : { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
    return when.toLocaleString([], opts);
  }
  function snoozePresets(now) {
    const at = function (base, hour) { const when = new Date(base); when.setHours(hour, 0, 0, 0); return when; };
    const day = function (n) { const date = new Date(now); date.setDate(date.getDate() + n); return date; };
    const dow = now.getDay(); // 0 Sun .. 6 Sat
    const out = [];
    if (now.getHours() < 17) out.push({ label: "Later today", when: at(now, 18) });
    out.push({ label: "Tomorrow", when: at(day(1), 8) });
    if (dow >= 1 && dow <= 4) out.push({ label: "This weekend", when: at(day(6 - dow), 8) });
    // Next week = next Monday; on a Sunday that's tomorrow, so it means the Monday after instead.
    out.push({ label: "Next week", when: at(day(dow === 0 ? 8 : (8 - dow) % 7 || 7), 8) });
    // "Last", as Gmail offers it: the time the previous snooze was set to, while it's still ahead and
    // isn't already one of the presets above. Remembered per device.
    const last = uiState.lastSnooze ? new Date(uiState.lastSnooze) : null;
    const isPreset = last && out.some(function (p) { return p.when.getTime() === last.getTime(); });
    if (last && !isNaN(last.getTime()) && last > now && !isPreset) out.push({ label: "Last", when: last });
    return out;
  }
  function localInputValue(d) {
    const p = function (n) { return String(n).padStart(2, "0"); };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
      "T" + p(d.getHours()) + ":" + p(d.getMinutes());
  }
  function closeSnoozePicker() {
    const old = document.getElementById("bento-snooze");
    if (old) old.remove();
  }
  function openSnoozePicker(threadIds) {
    const ids = (threadIds || []).slice();
    if (!ids.length) return;
    closeSnoozePicker();
    const backdrop = el("div", "bento-snooze");
    backdrop.id = "bento-snooze";
    backdrop.addEventListener("click", function (e) { if (e.target === backdrop) closeSnoozePicker(); });
    backdrop.addEventListener("keydown", function (e) { if (e.key === "Escape") closeSnoozePicker(); });
    const panel = el("div", "bento-snooze__panel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Snooze until");
    panel.appendChild(el("div", "bento-snooze__title", "Snooze until…"));
    snoozePresets(new Date()).forEach(function (p) {
      const b = el("button", "bento-snooze__item");
      b.type = "button";
      b.appendChild(el("span", "bento-snooze__label", p.label));
      b.appendChild(el("span", "bento-snooze__when", snoozeWhenText(p.when, true)));
      b.addEventListener("click", function () { doSnooze(ids, p.when); });
      panel.appendChild(b);
    });
    const pick = el("form", "bento-snooze__pick");
    pick.appendChild(el("span", "bento-snooze__label", "Pick date & time"));
    const input = el("input", "bento-snooze__input");
    input.type = "datetime-local";
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(8, 0, 0, 0);
    input.value = localInputValue(tomorrow);
    input.min = localInputValue(new Date());
    pick.appendChild(input);
    const go = el("button", "pf-v6-c-button pf-m-primary bento-snooze__go", "Snooze");
    go.type = "submit";
    pick.appendChild(go);
    pick.addEventListener("submit", function (e) {
      e.preventDefault();
      const when = new Date(input.value);
      if (isNaN(when.getTime()) || when <= new Date()) {
        showToast("Pick a time in the future.", "danger");
        return;
      }
      doSnooze(ids, when);
    });
    panel.appendChild(pick);
    const snoozed = allThreads.some(function (t) { return ids.indexOf(t.thread_id) >= 0 && t.snoozed_until; });
    if (snoozed) {
      const un = el("button", "bento-snooze__item bento-snooze__unsnooze");
      un.type = "button";
      un.appendChild(el("span", "bento-snooze__label", "Unsnooze"));
      un.addEventListener("click", function () { doUnsnooze(ids); });
      panel.appendChild(un);
    }
    backdrop.appendChild(panel);
    document.body.appendChild(backdrop);
    const first = panel.querySelector("button");
    if (first) first.focus();
  }
  function doSnooze(ids, when) {
    closeSnoozePicker();
    uiState.lastSnooze = when.toISOString();
    persistUiState();
    postJSON("/api/snooze", { thread_ids: ids, until: when.toISOString() }).then(function () {
      const set = new Set(ids);
      allThreads = allThreads.filter(function (t) { return !set.has(t.thread_id); });
      applyCurrentView();
      if (currentThread && set.has(currentThread.thread_id)) exitThread();
      loadFolders();
      showToast("Snoozed until " + snoozeWhenText(when), "success",
        { label: "Undo", onClick: function () { doUnsnooze(ids); } });
    }).catch(function (err) {
      console.warn("Bento: snooze failed", err);
      showToast("Couldn't snooze that conversation.", "danger");
    });
  }
  function doUnsnooze(ids) {
    closeSnoozePicker();
    postJSON("/api/snooze", { thread_ids: ids, until: "" }).then(function () {
      if (currentThread && ids.indexOf(currentThread.thread_id) >= 0) exitThread();
      loadFolders();
      loadThreads(pageIndex);
      showToast(ids.length === 1 ? "Conversation unsnoozed" : ids.length + " conversations unsnoozed", "success");
    }).catch(function (err) {
      console.warn("Bento: unsnooze failed", err);
      showToast("Couldn't unsnooze that conversation.", "danger");
    });
  }

  async function doMoveTo(threadIds) {
    const ids = (threadIds || []).slice();
    if (!ids.length) return;
    // Gather each target thread's messages (id + current labels) so the label applies across the whole
    // conversation, as the label picker does.
    let messages = [];
    if (currentThread && ids.length === 1 && currentThread.thread_id === ids[0]) {
      messages = currentThread.messages || [];
    } else {
      for (let i = 0; i < ids.length; i++) {
        try {
          const d = await getJSON("/api/threads/" + encodeURIComponent(ids[i]));
          messages = messages.concat(d.messages || []);
        } catch (e) { console.warn("Bento: skipping a thread that could not be loaded", e); }
      }
    }
    if (!messages.length) { showToast("Couldn't move that conversation.", "danger"); return; }
    openLabelPicker(messages, null, {
      moveTo: function (move) {
        // The label is already applied; refresh the sidebar counts, then archive as one undoable
        // action whose undo also reverts the label.
        loadLabels();
        loadFolders();
        const n = ids.length;
        const toastText = "Moved " + n + " " + (n === 1 ? "conversation" : "conversations") +
          (move.name ? " to “" + move.name + "”" : "");
        doThreadAction("archive", ids, null, {
          toastText: toastText,
          onUndoExtra: function () { undoLabelChange(move.snap, move.added); },
        });
        if (currentThread) exitThread();
      },
    });
  }

  // Open the picker for an explicit set of message objects (each needs a
  // message_id and a .labels array). onApplied refreshes the caller's chips.
  function openLabelPicker(messages, onApplied, opts) {
    opts = opts || {};
    pickerMessages = messages || [];
    pickerOnApplied = onApplied || null;
    pickerMoveHandler = opts.moveTo || null;
    pickerAnchor = opts.anchor || null;
    const pickerTitleEl = document.getElementById("picker-title");
    if (pickerTitleEl) pickerTitleEl.textContent = pickerMoveHandler ? "Move to:" : "Label as:";
    pickerDirty = false;
    // Snapshot each target's original labels so an undo can restore them (incl. @-labels the server
    // strips when a customer label is applied).
    labelUndoSnapshot = pickerMessages.map(function (m) {
      return { id: m.message_id, labels: (m.labels || []).map(function (l) { return l.id; }) };
    });
    labelUndoAdded = new Set();
    labelUndoName = "";
    // Seed the deferred tri-state for every label; desired starts equal to the initial state so
    // nothing counts as touched until the user clicks a checkbox.
    pickerInitialState = new Map();
    pickerDesiredState = new Map();
    labels.forEach(function (l) {
      const st = labelTriState(l.id);
      pickerInitialState.set(l.id, st);
      pickerDesiredState.set(l.id, st);
    });
    pickerNewName.value = "";
    pickerCreateForm.hidden = true;
    pickerFilter = "";
    if (pickerFilterInput) pickerFilterInput.value = "";
    renderPicker();
    openOverlay(labelPickerView, labelPickerPanel);
    positionPicker();
    // Focus the search field on desktop so type-ahead works at once (phone sheet skips autofocus to
    // avoid popping the keyboard over the list).
    if (pickerFilterInput && !narrowMQ.matches) {
      setTimeout(function () { pickerFilterInput.focus(); }, 0);
    }
  }

  // From a list row: fetch the thread's messages (ids + current labels) so edits
  // apply across the whole thread, Gmail-style.
  async function openLabelPickerForThreadRow(thread, anchor) {
    let detail;
    try {
      detail = await getJSON("/api/threads/" + encodeURIComponent(thread.thread_id));
    } catch (err) {
      showError("Couldn't load that thread's labels.");
      return;
    }
    const messages = (detail && detail.messages) || [];
    openLabelPicker(messages, function () {
      // Reflect the change on the row immediately from the edited messages.
      thread.labels = threadLabelObjects(messages);
      applyCurrentView();
    }, { anchor: anchor || null });
  }

  // Add a brand-new label, then apply it to the current target.
  async function createLabelAndApply(name) {
    showPickerStatus("success", "");
    let created;
    try {
      created = await postJSON("/api/labels", { name: name });
    } catch (err) {
      showPickerStatus("danger", "Couldn't create that label.");
      return;
    }
    if (!created || created.id == null) {
      showPickerStatus("danger", "Couldn't create that label.");
      return;
    }
    labels.push(created);
    labelsById.set(created.id, created);
    renderSidebar();
    pickerNewName.value = "";
    pickerCreateForm.hidden = true;
    if (pickerMoveHandler) {
      // Move mode applies on pick: creating a label chooses it (apply + archive) in one step.
      await pickMoveLabel(created);
      return;
    }
    // Label mode is deferred: the new label starts off with desired "on", so it shows checked and
    // the footer offers Apply — nothing is written until the user confirms.
    pickerInitialState.set(created.id, "off");
    pickerDesiredState.set(created.id, "on");
    renderPicker();
  }

  // --- Settings ------------------------------------------------------------

  // PatternFly form-control: a wrapper span draws the border, the input lives
  // inside it. Returns { wrap, input } so callers can read the value back.
  function textField(id, labelText, value, type) {
    const field = el("div", "bento-field");
    const label = el("label", null, labelText);
    label.setAttribute("for", id);
    field.appendChild(label);

    const control = el("span", "pf-v6-c-form-control");
    const input = el("input");
    input.id = id;
    input.type = type || "text";
    if (value != null) input.value = String(value);
    control.appendChild(input);
    field.appendChild(control);

    return { field: field, input: input };
  }

  // Like textField, but a <select> (for the model-picker role dropdowns). Same {field, input}
  // shape so callers read input.value exactly as a text field.
  function selectField(id, labelText) {
    const field = el("div", "bento-field");
    const label = el("label", null, labelText);
    label.setAttribute("for", id);
    field.appendChild(label);
    const control = el("span", "pf-v6-c-form-control pf-m-select");
    const input = document.createElement("select");
    input.id = id;
    control.appendChild(input);
    field.appendChild(control);
    return { field: field, input: input };
  }

  // A per-million price string for a model option, when /api/models supplies pricing. Accepts either a
  // ready-made `price` string ("$0.10/$0.50 per M") or numeric `price_in`/`price_out` (USD per million
  // input/output tokens). Returns "" when no price is available (e.g. Vertex models).
  function modelPrice(m) {
    if (m && typeof m.price === "string" && m.price.trim()) return m.price.trim();
    const pin = m && m.price_in, pout = m && m.price_out;
    if (pin != null && pout != null) {
      const fmt = function (v) { return "$" + Number(v).toFixed(2); };
      return fmt(pin) + "/" + fmt(pout) + " per M";
    }
    return "";
  }

  // "<name> · <tier> · <price> · <status>" label for a model option from /api/models. Price only when
  // the provider supplies it; "no access" only when the probe says the model isn't callable.
  function modelOptionLabel(m) {
    const tier = m.tier ? " · " + m.tier : "";
    const price = modelPrice(m);
    const priceStr = price ? " · " + price : "";
    const status = m.status === "available" ? "" : " · no access";
    return (m.name || m.id) + tier + priceStr + status;
  }

  // Fill a role <select> from the /api/models list: a "Default" option first, then every model
  // (unavailable ones shown but disabled). Keeps the currently-selected id selected; if that id
  // isn't in the list, adds it as a visible "(saved, not listed)" option so nothing silently drops.
  function populateRoleSelect(select, models, currentId) {
    select.textContent = "";
    const def = document.createElement("option");
    def.value = "";
    def.textContent = "Default (newest available)";
    select.appendChild(def);
    let matched = !currentId;
    (models || []).forEach(function (m) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = modelOptionLabel(m);
      if (m.status !== "available") opt.disabled = true;
      if (m.id === currentId) { opt.selected = true; matched = true; }
      select.appendChild(opt);
    });
    if (!matched && currentId) {
      const opt = document.createElement("option");
      opt.value = currentId;
      opt.textContent = currentId + " · (saved, not listed)";
      opt.selected = true;
      select.appendChild(opt);
    }
    if (!currentId) def.selected = true;
  }

  // An MCP memory server's settings: its side, where to reach it, where its token FILE is (never
  // the token), optional tool names (blank = discovered), default tags and the "who am I" query.
  // onSave gets the server object; onClear, when given, adds a "Use the default" button.
  function memoryServerForm(idPrefix, server, onSave, onClear) {
    const wrap = el("div", "bento-memory-server");
    const side = selectField(idPrefix + "-side", "Side");
    [["work", "Work"], ["personal", "Personal"]].forEach(function (pair) {
      const opt = el("option", null, pair[1]);
      opt.value = pair[0];
      side.input.appendChild(opt);
    });
    side.input.value = server.side || "work";
    wrap.appendChild(side.field);
    const fields = [
      ["url", "Server URL"], ["url_env", "…or env var holding the URL"],
      ["credential_file", "Token file path"], ["credential_file_env", "…or env var holding the token file path"],
      ["search_tool", "Search tool (blank = discover)"], ["store_tool", "Store tool (blank = discover)"],
      ["delete_tool", "Delete tool (blank = discover)"], ["context_query", "\"Who am I\" search"],
    ].map(function (pair) {
      const f = textField(idPrefix + "-" + pair[0], pair[1], server[pair[0]] || "");
      wrap.appendChild(f.field);
      return [pair[0], f.input];
    });
    const tags = textField(idPrefix + "-tags", "Default tags (comma-separated)", (server.default_tags || []).join(", "));
    wrap.appendChild(tags.field);
    wrap.appendChild(el("p", "bento-field__hint",
      "A work server should carry the redhat tag, so Red Hat nuggets stay out of the agents that may not see them."));
    const buttons = el("div", "bento-field");
    const save = el("button", "pf-v6-c-button pf-m-secondary");
    save.type = "button";
    save.appendChild(el("span", "pf-v6-c-button__text", "Save memory server"));
    save.addEventListener("click", function () {
      const out = { side: side.input.value };
      fields.forEach(function (f) { out[f[0]] = f[1].value.trim(); });
      out.default_tags = tags.input.value.split(",").map(function (t) { return t.trim(); }).filter(Boolean);
      onSave(out);
    });
    buttons.appendChild(save);
    if (onClear) {
      const clear = el("button", "pf-v6-c-button pf-m-link");
      clear.type = "button";
      clear.appendChild(el("span", "pf-v6-c-button__text", "Use the default"));
      clear.addEventListener("click", onClear);
      buttons.appendChild(clear);
    }
    wrap.appendChild(buttons);
    return wrap;
  }

  function switchField(id, labelText, checked) {
    const wrap = el("label", "pf-v6-c-switch");
    wrap.setAttribute("for", id);
    const input = el("input", "pf-v6-c-switch__input");
    input.type = "checkbox";
    input.id = id;
    input.checked = !!checked;
    wrap.appendChild(input);
    wrap.appendChild(el("span", "pf-v6-c-switch__toggle"));
    wrap.appendChild(el("span", "pf-v6-c-switch__label", labelText));
    return { wrap: wrap, input: input };
  }

  function renderSettingsForm(settings) {
    settingsForm.textContent = "";
    const s = settings || {};
    lastSettings = s;
    appSettings = s;  // keep the client-pref mirror (inbox brief, theme) fresh when settings open

    // Sources are per-account now (the Accounts sliders below); the old global Gmail/Slack
    // toggles are gone.

    // --- Accounts (per detected account: enable, name, colour) ---
    const accountsSet = el("fieldset", "bento-fieldset");
    accountsSet.appendChild(el("legend", null, "Accounts"));
    accountsSet.appendChild(
      el(
        "p",
        "bento-field__hint",
        "Each account you've approved. Turn one off to hide it from All inboxes " +
          "and the nav and stop syncing it; its stored mail stays. A newly detected account " +
          "stores nothing until you approve it."
      )
    );
    const accountsList = el("div", "bento-accounts");
    accountsList.setAttribute("aria-live", "polite");
    accountsList.appendChild(el("p", "bento-field__hint", "Loading accounts…"));
    accountsSet.appendChild(accountsList);
    settingsForm.appendChild(accountsSet);
    accountsListEl = accountsList; // so a colour save can repaint these rows without a reload
    populateAccounts(accountsList);

    // --- Appearance (theme) ---
    settingsForm.appendChild(appearanceFieldset());

    // --- Newsletter memory: the Bento-wide default MCP memory server ---
    const memSet = el("fieldset", "bento-fieldset");
    memSet.appendChild(el("legend", null, "Newsletter memory"));
    memSet.appendChild(el("p", "bento-field__hint",
      "The MCP memory server newsletter nuggets read context from and save to, for accounts without "
        + "their own. An account only uses a server for its side: personal or work."));
    const memStatus = el("div", "bento-settings__status");
    const saveMode = el("label", "bento-newsletter-sender");
    saveMode.appendChild(document.createTextNode("Save nuggets to memory: "));
    const saveSel = el("select");
    [["manual", "When I press Save"], ["auto", "Automatically"]].forEach(function (pair) {
      const opt = el("option", null, pair[1]);
      opt.value = pair[0];
      saveSel.appendChild(opt);
    });
    saveSel.value = s.newsletter_save === "auto" ? "auto" : "manual";
    saveSel.addEventListener("change", function () {
      patchSettings({ newsletter_save: saveSel.value }, memStatus);
    });
    saveMode.appendChild(saveSel);
    memSet.appendChild(saveMode);
    memSet.appendChild(memoryServerForm("set-mem", s.memory_server || {}, function (server) {
      patchSettings({ memory_server: server }, memStatus);
    }));
    memSet.appendChild(memStatus);
    settingsForm.appendChild(memSet);

    // --- Inbox brief (per-device visibility + initial state) ---
    settingsForm.appendChild(inboxBriefFieldset());

    // --- Keyboard shortcuts + phone swipe ---
    settingsForm.appendChild(shortcutsFieldset());

    // --- Local cache (per device: size + clear) ---
    settingsForm.appendChild(localCacheFieldset());

    // --- Connectors (read-only dashboard over accounts + the AI model connection) ---
    const connSet = el("fieldset", "bento-fieldset");
    connSet.appendChild(el("legend", null, "Connectors"));
    connSet.appendChild(
      el(
        "p", "bento-field__hint",
        "What Bento is connected to. Manage accounts and models in the sections below."
      )
    );
    const connBody = el("div", "bento-connectors");
    connBody.setAttribute("aria-live", "polite");
    connBody.appendChild(el("p", "bento-field__hint", "Loading…"));
    connSet.appendChild(connBody);
    settingsForm.appendChild(connSet);
    populateConnectors(connBody, s);

    // AI models are configured per account now (Accounts → <name> → AI models), with the provider
    // fixed by the account: Red Hat on Vertex, personal on OpenRouter. There is no global model picker.

    // --- Sync interval ---
    const syncSet = el("fieldset", "bento-fieldset");
    syncSet.appendChild(el("legend", null, "Sync"));
    const interval = textField(
      "set-sync-interval", "Sync interval (seconds)",
      s.sync_interval_seconds != null ? s.sync_interval_seconds : "", "number"
    );
    interval.input.min = "0";
    syncSet.appendChild(interval.field);

    // --- Sync window (how far back the list shows mail) ---
    const windowDaysRaw = s.sync_window_days;
    const allMail = windowDaysRaw === 0;
    const allSwitch = switchField("set-window-all", "Show all mail", allMail);
    const allField = el("div", "bento-field"); allField.appendChild(allSwitch.wrap);
    syncSet.appendChild(allField);
    const windowDays = textField(
      "set-window-days", "Show mail from the last (days)",
      windowDaysRaw != null && windowDaysRaw > 0 ? windowDaysRaw : 90, "number"
    );
    windowDays.input.min = "1";
    windowDays.input.disabled = allMail;
    syncSet.appendChild(windowDays.field);
    allSwitch.input.addEventListener("change", function () {
      windowDays.input.disabled = allSwitch.input.checked;
    });
    settingsForm.appendChild(syncSet);

    // --- Reading (thread page size) ---
    const readSet = el("fieldset", "bento-fieldset");
    readSet.appendChild(el("legend", null, "Reading"));
    readSet.appendChild(el("p", "bento-field__hint",
      "How many of a conversation's newest messages a thread loads at once. A \"Load older\" control "
        + "at the top pages the rest in on demand, so a very long thread opens fast."));
    const pageSizeRaw = s.thread_page_size;
    const pageSize = textField(
      "set-thread-page-size", "Messages per page",
      pageSizeRaw != null && pageSizeRaw > 0 ? pageSizeRaw : 50, "number"
    );
    pageSize.input.min = "10";
    pageSize.input.max = "500";
    readSet.appendChild(pageSize.field);
    settingsForm.appendChild(readSet);

    // --- Browser extension ---
    const extSet = el("fieldset", "bento-fieldset");
    extSet.appendChild(el("legend", null, "Browser extension"));
    extSet.appendChild(
      el(
        "p",
        "bento-field__hint",
        "The extension reads your open Gmail and Slack tabs and sends them to Bento."
      )
    );
    const dl = el("a", "pf-v6-c-button pf-m-secondary");
    dl.href = "/extension/bento-chrome.zip";
    dl.appendChild(el("span", "pf-v6-c-button__text", "Download the extension"));
    extSet.appendChild(dl);
    const extInfo = el("div", "bento-ext-info");
    extInfo.setAttribute("aria-live", "polite");
    extInfo.appendChild(el("p", "bento-field__hint", "Checking the installed extension…"));
    extSet.appendChild(extInfo);
    // Ask the installed extension to reload itself (and re-run its content scripts) over the
    // long-poll — no visit to chrome://extensions.
    const reloadWrap = el("div", "bento-ext-reload");
    const reloadBtn = el("button", "pf-v6-c-button pf-m-secondary");
    reloadBtn.type = "button";
    reloadBtn.appendChild(el("span", "pf-v6-c-button__text", "Reload extension"));
    const reloadStatus = el("span", "bento-field__hint");
    reloadBtn.addEventListener("click", async function () {
      reloadStatus.textContent = "Asking the extension to reload…";
      try {
        await postJSON("/api/extension/reload", {});
        reloadStatus.textContent =
          "Reload requested. If a browser tab is connected, it'll reload within a few seconds.";
      } catch (err) {
        reloadStatus.textContent = "Couldn't reach Bento to request a reload.";
      }
    });
    reloadWrap.appendChild(reloadBtn);
    reloadWrap.appendChild(reloadStatus);
    extSet.appendChild(reloadWrap);
    const steps = el("ol", "bento-ext-steps");
    [
      "Unzip the download.",
      "Open chrome://extensions and turn on Developer mode.",
      "Load unpacked and choose the bento-chrome folder — or, if it's already installed, click Reload.",
    ].forEach(function (t) {
      steps.appendChild(el("li", null, t));
    });
    extSet.appendChild(steps);
    settingsForm.appendChild(extSet);
    populateExtensionInfo(extInfo);

    // --- Save + confirmation ---
    const actions = el("div", "bento-field");
    const save = el("button", "pf-v6-c-button pf-m-primary");
    save.type = "submit";
    save.appendChild(el("span", "pf-v6-c-button__text", "Save"));
    actions.appendChild(save);
    settingsForm.appendChild(actions);

    const status = el("div", "bento-settings__status");
    status.setAttribute("aria-live", "polite");
    settingsForm.appendChild(status);

    settingsForm.onsubmit = function (e) {
      e.preventDefault();
      const body = {};
      const secs = parseInt(interval.input.value, 10);
      if (!isNaN(secs)) body.sync_interval_seconds = secs;
      if (allSwitch.input.checked) {
        body.sync_window_days = 0;
      } else {
        const days = parseInt(windowDays.input.value, 10);
        if (!isNaN(days) && days >= 1) body.sync_window_days = days;
      }
      const size = parseInt(pageSize.input.value, 10);
      // Clamp to the server's bounds so a stray value can't load a whole giant thread or page one at a time.
      if (!isNaN(size)) body.thread_page_size = Math.max(10, Math.min(size, 500));
      saveSettings(body, status, save);
    };
  }

  function showSettingsStatus(status, kind, message) {
    status.textContent = "";
    status.appendChild(buildAlert(kind, "status", message));
  }

  // PATCH one account's fields and refresh the nav so an enable/disable takes effect at once.
  async function patchAccount(id, body) {
    const resp = await fetch("/api/accounts/" + encodeURIComponent(id), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!resp.ok) throw new Error("account update failed: " + resp.status);
    await loadFolders();
  }

  // Repaint every surface that shows an account's colour after a successful colour save, so a new
  // colour shows at once instead of waiting for a reload. patchAccount -> loadFolders has already
  // refreshed nav and renderSidebar(), so the sidebar dots are done; this covers the rest, all from
  // that one refreshed source: the inbox rows and the open thread read nav via accountColor(), so
  // re-render them in place from the threads already in memory (no refetch); the Settings account
  // list holds its own account objects, so re-fetch and rebuild it from the server.
  function repaintAccountColors() {
    applyCurrentView(); // inbox rows + avatars, from allThreads already loaded
    if (!detailView.hidden && currentThread) renderThread(currentThread.thread_id); // open thread view
    if (!settingsView.hidden && accountsListEl) populateAccounts(accountsListEl); // Settings account list
  }

  // A round colour dot for an account OBJECT (settings rows / detail), using its own stored
  // colour. Colour reaches the DOM only as an inline style on a known-safe swatch, after the
  // #rrggbb is validated — the same safe path accountDot() uses. Never innerHTML, never a class
  // built from the value.
  function accountObjDot(account) {
    const dot = el("span", "bento-account-dot");
    const color = account && account.color;
    dot.style.backgroundColor = /^#[0-9a-fA-F]{6}$/.test(color || "") ? color : "#6a6e73";
    return dot;
  }

  // Human summary of an account's lookback override: null = inherit, 0 = all mail, N = N days.
  function lookbackSummary(lookbackDays) {
    if (lookbackDays == null) return "Lookback: default";
    if (lookbackDays === 0) return "Lookback: all mail";
    return "Lookback: last " + lookbackDays + " day" + (lookbackDays === 1 ? "" : "s");
  }

  // One account row in Settings → Accounts: a clickable button (dot, name, kind, lookback,
  // best-effort last check-in) that opens the per-account detail, plus an enable switch as a
  // sibling so toggling on/off never also opens the detail.
  function accountSettingRow(account, extInfo) {
    const row = el("div", "bento-account-row");

    const open = el("button", "bento-account-row__open");
    open.type = "button";
    open.appendChild(accountObjDot(account));
    const body = el("div", "bento-account-row__body");
    body.appendChild(el("div", "bento-account-row__title", account.display_name || account.address));
    const meta = el("div", "bento-account-row__meta");
    meta.appendChild(el("span", "bento-account-row__kind-text", bentoAccountKindLabel(account.kind)));
    meta.appendChild(el("span", "bento-account-row__dot-sep", "·"));
    meta.appendChild(el("span", null, lookbackSummary(account.lookback_days)));
    // Last check-in is global (the extension reports one check-in, not per account), shown here
    // best-effort; it's labelled "last check-in" and repeated on every row on purpose.
    if (extInfo && extInfo.last_checkin) {
      meta.appendChild(el("span", "bento-account-row__dot-sep", "·"));
      meta.appendChild(
        el("span", null, "last check-in " + formatDetailDate(extInfo.last_checkin, extInfo.last_checkin))
      );
    }
    body.appendChild(meta);
    open.appendChild(body);
    open.appendChild(el("span", "bento-account-row__chevron", "›"));
    open.addEventListener("click", function () { openAccountDetail(account); });
    row.appendChild(open);

    const toggle = switchField(
      "set-acct-enabled-" + account.id, "", !!account.enabled
    );
    toggle.input.setAttribute(
      "aria-label", (account.enabled ? "Disable " : "Enable ") + (account.display_name || account.address)
    );
    toggle.input.addEventListener("change", function () {
      patchAccount(account.id, { enabled: toggle.input.checked }).catch(function (err) {
        console.warn("Bento: account toggle failed", err);
        toggle.input.checked = !toggle.input.checked; // revert on failure
      });
    });
    row.appendChild(toggle.wrap);

    return row;
  }

  // Fill Settings → Accounts from /api/accounts: the detected-but-unapproved accounts first, each
  // with Approve / Dismiss, then the approved list. Fetches extension-info once (best-effort) so
  // each row can show the last check-in.
  async function populateAccounts(container) {
    let accounts;
    let pending;
    try {
      const resp = await fetch("/api/accounts", { headers: { Accept: "application/json" } });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const listing = (await resp.json()) || {};
      accounts = listing.accounts || [];
      pending = listing.pending || [];
    } catch (err) {
      console.warn("Bento: /api/accounts unavailable", err);
      container.textContent = "";
      container.appendChild(el("p", "bento-field__hint", "Couldn't load accounts."));
      return;
    }
    let extInfo = null;
    try { extInfo = await getJSON("/api/extension-info"); } catch (err) { console.warn("Bento: loading extension info failed", err); extInfo = null; }
    container.textContent = "";
    // A new account stores nothing until approved; a dismissed one never comes back here.
    if (pending.length) {
      const section = el("div", "bento-accounts__pending");
      section.appendChild(el("p", "bento-accounts__pending-heading", "Detected — waiting for your approval"));
      pending.forEach(function (a) {
        const row = el("div", "bento-account-row bento-account-row--pending");
        row.appendChild(accountObjDot(a));
        const body = el("div", "bento-account-row__body");
        body.appendChild(el("div", "bento-account-row__title", a.display_name || a.address));
        const meta = el("div", "bento-account-row__meta");
        meta.appendChild(el("span", "bento-account-row__kind-text", bentoAccountKindLabel(a.kind)));
        meta.appendChild(el("span", "bento-account-row__dot-sep", "·"));
        meta.appendChild(el("span", null, a.address));
        body.appendChild(meta);
        row.appendChild(body);
        const approve = el("button", "pf-v6-c-button pf-m-primary pf-m-small");
        approve.type = "button";
        approve.appendChild(el("span", "pf-v6-c-button__text", "Approve"));
        const dismiss = el("button", "pf-v6-c-button pf-m-secondary pf-m-small");
        dismiss.type = "button";
        dismiss.appendChild(el("span", "pf-v6-c-button__text", "Dismiss"));
        // patchAccount refreshes the nav; re-fill this list so the row moves or disappears.
        function decide(status) {
          approve.disabled = true;
          dismiss.disabled = true;
          patchAccount(a.id, { status: status })
            .then(function () { return populateAccounts(container); })
            .catch(function (err) {
              console.warn("Bento: account " + status + " failed", err);
              approve.disabled = false;
              dismiss.disabled = false;
            });
        }
        approve.addEventListener("click", function () { decide("approved"); });
        dismiss.addEventListener("click", function () { decide("dismissed"); });
        row.appendChild(approve);
        row.appendChild(dismiss);
        section.appendChild(row);
      });
      container.appendChild(section);
    }
    if (!accounts.length && !pending.length) {
      container.appendChild(
        el("p", "bento-field__hint", "No accounts yet — open Gmail or Slack with the extension on.")
      );
      return;
    }
    accounts.forEach(function (a) { container.appendChild(accountSettingRow(a, extInfo)); });
  }

  // Open Settings → Accounts → <name> over the Settings overlay.
  function openAccountDetail(account) {
    accountDetailTitle.textContent = account.display_name || account.address;
    renderAccountDetail(account);
    openOverlay(accountDetailView, accountDetailPanel);
  }

  // Build the per-account detail form: editable display name, colour, enabled; a 3-mode Lookback
  // control; a read-only model-routing line; a Resync button; and clearly-inert placeholders for
  // fields with no backend yet.
  function renderAccountDetail(account) {
    accountDetailForm.textContent = "";
    accountDetailForm.onsubmit = function (e) { e.preventDefault(); };

    const status = el("div", "bento-settings__status");
    status.setAttribute("aria-live", "polite");

    // --- Identity: display name + colour + enabled ---
    const idSet = el("fieldset", "bento-fieldset");
    idSet.appendChild(el("legend", null, account.address));

    const name = textField("acct-detail-name", "Display name", account.display_name || "");
    name.input.addEventListener("change", function () {
      const value = name.input.value.trim();
      if (!value) { name.input.value = account.display_name || ""; return; }
      patchAccount(account.id, { display_name: value })
        .then(function () {
          account.display_name = value;
          accountDetailTitle.textContent = value;
          showSettingsStatus(status, "success", "Saved.");
        })
        .catch(function (err) { console.warn("Bento: saving account name failed", err); showSettingsStatus(status, "danger", "Couldn't save the name."); });
    });
    idSet.appendChild(name.field);

    const colorField = el("div", "bento-field");
    const colorLabel = el("label", null, "Colour");
    colorLabel.setAttribute("for", "acct-detail-color");
    colorField.appendChild(colorLabel);
    const color = el("input", "bento-account-row__color");
    color.id = "acct-detail-color";
    color.type = "color";
    color.value = /^#[0-9a-fA-F]{6}$/.test(account.color || "") ? account.color : "#0066cc";
    color.addEventListener("change", function () {
      patchAccount(account.id, { color: color.value })
        .then(function () { account.color = color.value; repaintAccountColors(); showSettingsStatus(status, "success", "Saved."); })
        .catch(function (err) { console.warn("Bento: saving account colour failed", err); showSettingsStatus(status, "danger", "Couldn't save the colour."); });
    });
    colorField.appendChild(color);
    idSet.appendChild(colorField);

    const enabled = switchField("acct-detail-enabled", "Enabled", !!account.enabled);
    enabled.input.addEventListener("change", function () {
      patchAccount(account.id, { enabled: enabled.input.checked })
        .then(function () { account.enabled = enabled.input.checked; })
        .catch(function (err) {
          console.warn("Bento: toggling account failed", err);
          enabled.input.checked = !enabled.input.checked;
          showSettingsStatus(status, "danger", "Couldn't change the toggle.");
        });
    });
    const enabledField = el("div", "bento-field");
    enabledField.appendChild(enabled.wrap);
    idSet.appendChild(enabledField);
    accountDetailForm.appendChild(idSet);

    // --- Lookback: 3 modes mapping to lookback_days null / 0 / N ---
    const lbSet = el("fieldset", "bento-fieldset");
    lbSet.appendChild(el("legend", null, "Lookback"));
    lbSet.appendChild(
      el("p", "bento-field__hint", "How far back to sync this account. Overrides the global window.")
    );
    const modeField = el("div", "bento-field");
    const modeLabel = el("label", null, "Mode");
    modeLabel.setAttribute("for", "acct-detail-lookback-mode");
    modeField.appendChild(modeLabel);
    const modeCtl = el("span", "pf-v6-c-form-control");
    const mode = el("select");
    mode.id = "acct-detail-lookback-mode";
    [["default", "Use default"], ["all", "All mail"], ["days", "Last N days"]].forEach(function (pair) {
      const opt = el("option", null, pair[1]);
      opt.value = pair[0];
      mode.appendChild(opt);
    });
    modeCtl.appendChild(mode);
    modeField.appendChild(modeCtl);
    lbSet.appendChild(modeField);

    const days = textField(
      "acct-detail-lookback-days", "Days",
      account.lookback_days != null && account.lookback_days > 0 ? account.lookback_days : 30, "number"
    );
    days.input.min = "1";
    lbSet.appendChild(days.field);

    // Initial mode from the stored value: null = default, 0 = all, N = days.
    const initialMode = account.lookback_days == null ? "default" : (account.lookback_days === 0 ? "all" : "days");
    mode.value = initialMode;
    days.field.hidden = initialMode !== "days";

    function saveLookback() {
      let value;
      if (mode.value === "default") value = null;
      else if (mode.value === "all") value = 0;
      else {
        const n = parseInt(days.input.value, 10);
        if (isNaN(n) || n < 1) { showSettingsStatus(status, "danger", "Enter a number of days (1 or more)."); return; }
        value = n;
      }
      patchAccount(account.id, { lookback_days: value })
        .then(function () { account.lookback_days = value; showSettingsStatus(status, "success", "Saved."); })
        .catch(function (err) { console.warn("Bento: saving lookback failed", err); showSettingsStatus(status, "danger", "Couldn't save the lookback."); });
    }
    mode.addEventListener("change", function () {
      days.field.hidden = mode.value !== "days";
      saveLookback();
    });
    days.input.addEventListener("change", function () { if (mode.value === "days") saveLookback(); });
    accountDetailForm.appendChild(lbSet);

    // --- Default reading tab ---
    const tabSet = el("fieldset", "bento-fieldset");
    tabSet.appendChild(el("legend", null, "Reading"));
    tabSet.appendChild(el("p", "bento-field__hint",
      "Which tab a conversation opens on. Summaries read poorly for chat, so Slack defaults to Original."));
    const tabField = el("div", "bento-field");
    const tabLabel = el("label", null, "Open messages on");
    tabLabel.setAttribute("for", "acct-detail-default-tab");
    tabField.appendChild(tabLabel);
    const tabCtl = el("span", "pf-v6-c-form-control");
    const tabSel = el("select");
    tabSel.id = "acct-detail-default-tab";
    [["summary", "Summary"], ["original", "Original"]].forEach(function (pair) {
      const opt = el("option", null, pair[1]);
      opt.value = pair[0];
      tabSel.appendChild(opt);
    });
    tabCtl.appendChild(tabSel);
    tabField.appendChild(tabCtl);
    tabSet.appendChild(tabField);
    // Effective current value: the saved override, else the kind default (chat=original, else summary).
    tabSel.value = (account.default_tab === "summary" || account.default_tab === "original")
      ? account.default_tab
      : (bentoIsChatSource(account.kind) ? "original" : "summary");
    tabSel.addEventListener("change", function () {
      patchAccount(account.id, { default_tab: tabSel.value })
        .then(function () {
          account.default_tab = tabSel.value;
          accountTabs[account.address] = tabSel.value;
          showSettingsStatus(status, "success", "Saved.");
        })
        .catch(function (err) { console.warn("Bento: saving reading tab failed", err); showSettingsStatus(status, "danger", "Couldn't save the reading tab."); });
    });
    accountDetailForm.appendChild(tabSet);

    // --- Newsletter nuggets (per account) ---
    const nlSet = el("fieldset", "bento-fieldset");
    nlSet.appendChild(el("legend", null, "Newsletter nuggets"));
    nlSet.appendChild(el("p", "bento-field__hint",
      "Newsletters get a summary of what matters to you, and the key facts are saved to your memory "
        + "server (each with an Undo). Only newsletters that arrive after you turn this on are done "
        + "automatically; an older one is done when you open its Summary tab."));
    const nlOn = switchField("acct-detail-nuggets", "Newsletter nuggets", !!account.newsletter_nuggets);
    nlOn.input.addEventListener("change", function () {
      patchAccount(account.id, { newsletter_nuggets: nlOn.input.checked })
        .then(function () { account.newsletter_nuggets = nlOn.input.checked; showSettingsStatus(status, "success", "Saved."); })
        .catch(function (err) {
          console.warn("Bento: toggling newsletter nuggets failed", err);
          nlOn.input.checked = !nlOn.input.checked;
          showSettingsStatus(status, "danger", "Couldn't change the toggle.");
        });
    });
    const nlField = el("div", "bento-field");
    nlField.appendChild(nlOn.wrap);
    nlSet.appendChild(nlField);
    nlSet.appendChild(el("p", "bento-field__hint", account.memory_status
      ? "Nuggets won't be saved: " + account.memory_status + "."
      : "Saving to a " + account.memory_side + " memory server."));
    nlSet.appendChild(el("p", "bento-field__hint",
      account.memory_server ? "This account uses its own memory server:" : "This account uses the Bento-wide "
        + "default (Settings → Newsletter memory). To give it its own, fill this in:"));
    nlSet.appendChild(memoryServerForm("acct-mem", account.memory_server || { side: account.memory_side },
      function (server) {
        patchAccount(account.id, { memory_server: server })
          .then(function () { account.memory_server = server; showSettingsStatus(status, "success", "Saved."); })
          .catch(function (err) { console.warn("Bento: saving memory server failed", err); showSettingsStatus(status, "danger", "Couldn't save the memory server."); });
      },
      function () {
        patchAccount(account.id, { memory_server: null })
          .then(function () { account.memory_server = null; showSettingsStatus(status, "success", "Using the default."); })
          .catch(function (err) { console.warn("Bento: clearing memory server failed", err); showSettingsStatus(status, "danger", "Couldn't clear it."); });
      }));
    accountDetailForm.appendChild(nlSet);

    // --- AI models (per account) ---
    // The provider is fixed by the account (server-classified, fail-closed) and shown read-only: Red Hat
    // on Vertex, personal on OpenRouter. The Summarizer and Drafter models come from
    // GET /api/models?account=<address> — only the models that provider can actually serve, with price.
    const aiSet = el("fieldset", "bento-fieldset");
    aiSet.appendChild(el("legend", null, "AI models"));
    const provider = account.provider || accountProvider(account.address);
    const keyPresent = provider === "openrouter"
      ? account.openrouter_key_present === true
      : true;
    const provRow = el("div", "bento-field");
    provRow.appendChild(el("label", null, "Provider"));
    provRow.appendChild(el("p", "bento-field__hint", providerLabel(provider)));
    aiSet.appendChild(provRow);

    if (provider === "openrouter" && !keyPresent) {
      // No key yet: nothing to pick, and AI is off for this account until one is added.
      aiSet.appendChild(el("p", "bento-field__hint", "Add an OpenRouter key to enable summaries."));
      accountDetailForm.appendChild(aiSet);
    } else {
      const sumRole = selectField("acct-detail-summarizer", "Summarizer model");
      const draftRole = selectField("acct-detail-drafter", "Drafter model");
      [sumRole.input, draftRole.input].forEach(function (sel) {
        sel.disabled = true;
        const o = document.createElement("option");
        o.value = "";
        o.textContent = "Loading models…";
        sel.appendChild(o);
      });
      aiSet.appendChild(el("p", "bento-field__hint",
        "Summarizer runs on every thread (keep it cheap); Drafter writes replies. "
          + "Default picks the newest model this provider serves."));
      aiSet.appendChild(sumRole.field);
      aiSet.appendChild(draftRole.field);
      accountDetailForm.appendChild(aiSet);

      // PATCH one model role; a 400 means the server rejected the pick as the wrong provider for this
      // account (the fail-closed rule) — surface it and revert the dropdown rather than leaving it wrong.
      function saveRole(field, value, selectEl, previous) {
        fetch("/api/accounts/" + encodeURIComponent(account.id), {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify((function () { const b = {}; b[field] = value; return b; })()),
        }).then(function (resp) {
          if (resp.status === 400) {
            if (selectEl) selectEl.value = previous;
            showSettingsStatus(status, "danger", "That model isn't available for this account's provider.");
            return;
          }
          if (!resp.ok) throw new Error("HTTP " + resp.status);
          account[field] = value;
          showSettingsStatus(status, "success", "Saved.");
        }).catch(function (err) {
          console.warn("Bento: saving model failed", err);
          if (selectEl) selectEl.value = previous;
          showSettingsStatus(status, "danger", "Couldn't save the model.");
        });
      }

      getJSON("/api/models?account=" + encodeURIComponent(account.address)).then(function (data) {
        const models = (data && data.models) || [];
        if (!models.length) {
          [sumRole.input, draftRole.input].forEach(function (sel) {
            sel.textContent = "";
            const o = document.createElement("option");
            o.textContent = "No models available";
            sel.appendChild(o);
          });
          return;
        }
        populateRoleSelect(sumRole.input, models, account.summarizer_model || "");
        populateRoleSelect(draftRole.input, models, account.drafter_model || "");
        sumRole.input.disabled = false;
        draftRole.input.disabled = false;
        sumRole.input.addEventListener("change", function () {
          saveRole("summarizer_model", sumRole.input.value, sumRole.input, account.summarizer_model || "");
        });
        draftRole.input.addEventListener("change", function () {
          saveRole("drafter_model", draftRole.input.value, draftRole.input, account.drafter_model || "");
        });
      }).catch(function (err) {
        console.warn("Bento: loading models failed", err);
        [sumRole.input, draftRole.input].forEach(function (sel) {
          sel.textContent = "";
          const o = document.createElement("option");
          o.textContent = "Couldn't load models";
          sel.appendChild(o);
        });
      });
    }

    // --- Clean up @ labels in Gmail (item 6) ---
    // Only for Red Hat Gmail (the account that carries the @-triage labels); personal Gmail has none.
    // Three states map to settings.gmail_label_mirror {enabled, dry_run}: Off / Dry run / On.
    if (account.kind === "gmail" && provider !== "openrouter") {
      const mirSet = el("fieldset", "bento-fieldset");
      mirSet.appendChild(el("legend", null, "Clean up @ labels in Gmail"));
      mirSet.appendChild(el("p", "bento-field__hint",
        "When you archive or file a thread under a customer label in Bento, also remove its "
          + "@Action / @Waiting / @Read / @FYI labels in Gmail. Dry run only logs what it would do."));
      const mirField = el("div", "bento-field");
      const mirLabel = el("label", null, "Mode");
      mirLabel.setAttribute("for", "acct-detail-label-mirror");
      mirField.appendChild(mirLabel);
      const mirCtl = el("span", "pf-v6-c-form-control");
      const mirSel = el("select");
      mirSel.id = "acct-detail-label-mirror";
      [["off", "Off"], ["dry", "Dry run"], ["on", "On"]].forEach(function (pair) {
        const opt = el("option", null, pair[1]);
        opt.value = pair[0];
        mirSel.appendChild(opt);
      });
      mirCtl.appendChild(mirSel);
      mirField.appendChild(mirCtl);
      mirSet.appendChild(mirField);

      const m = (appSettings && appSettings.gmail_label_mirror) || { enabled: true, dry_run: true };
      mirSel.value = !m.enabled ? "off" : (m.dry_run === false ? "on" : "dry");
      mirSel.addEventListener("change", function () {
        const v = mirSel.value;
        const cfg = v === "off" ? { enabled: false, dry_run: true }
          : v === "on" ? { enabled: true, dry_run: false }
          : { enabled: true, dry_run: true };
        patchSettings({ gmail_label_mirror: cfg }, status);
      });

      // Recent dry-run "would strip" lines, so Scott can see what On would do before flipping it.
      const recent = el("div", "bento-label-mirror-log");
      mirSet.appendChild(recent);
      getJSON("/api/label-mirror/recent?account=" + encodeURIComponent(account.address))
        .then(function (data) {
          const rows = (data && data.recent) || [];
          recent.textContent = "";
          if (!rows.length) {
            recent.appendChild(el("p", "bento-field__hint",
              "No dry-run cases yet — archive or file a thread and this shows what it would have stripped."));
            return;
          }
          recent.appendChild(el("p", "bento-field__hint", "Recently it would have stripped:"));
          const ul = el("ul", "bento-label-mirror-log__list");
          rows.forEach(function (r) {
            const subj = r.subject || "(no subject)";
            const li = el("li", null, (r.labels || []).join(", ") + " — " + subj);
            ul.appendChild(li);
          });
          recent.appendChild(ul);
        })
        .catch(function (err) { console.warn("Bento: label-mirror log fetch failed", err); /* non-fatal: the log is informational */ });
      accountDetailForm.appendChild(mirSet);
    }

    // --- Actions: Resync now ---
    const actSet = el("fieldset", "bento-fieldset");
    actSet.appendChild(el("legend", null, "Actions"));
    const resyncBtn = el("button", "pf-v6-c-button pf-m-secondary");
    resyncBtn.type = "button";
    resyncBtn.appendChild(el("span", "pf-v6-c-button__text", "Resync now"));
    // Queues a full sweep for this account; the worker runs it on the next long-poll.
    resyncBtn.addEventListener("click", function () {
      resyncBtn.disabled = true;
      postJSON("/api/sweep", { account: account.address, full: true })
        .then(function () { showSettingsStatus(status, "success", "Sweep queued."); })
        .catch(function (err) { console.warn("Bento: account resync request failed", err); showSettingsStatus(status, "danger", "Couldn't request a resync."); })
        .finally(function () { resyncBtn.disabled = false; });
    });
    actSet.appendChild(resyncBtn);

    // --- Delete account: Bento-only (Gmail and Slack are untouched), behind an inline two-step
    //     confirmation that names what goes. A re-detected address comes back pending. ---
    const delWrap = el("div", "bento-field");
    const delBtn = el("button", "pf-v6-c-button pf-m-danger bento-account-delete__trigger");
    delBtn.type = "button";
    delBtn.appendChild(el("span", "pf-v6-c-button__text", "Delete account"));
    const confirmBox = el("div", "bento-account-delete__confirm");
    confirmBox.hidden = true;
    const msgCount = account.message_count || 0;
    confirmBox.appendChild(el("p", null,
      "Delete " + (account.display_name || account.address) + " and its " + msgCount
        + (msgCount === 1 ? " message" : " messages") + " from Bento? This does not touch Gmail or Slack."));
    const confirmBtns = el("div", "bento-account-delete__buttons");
    const delYes = el("button", "pf-v6-c-button pf-m-danger");
    delYes.type = "button";
    delYes.appendChild(el("span", "pf-v6-c-button__text", "Delete"));
    const delNo = el("button", "pf-v6-c-button pf-m-link");
    delNo.type = "button";
    delNo.appendChild(el("span", "pf-v6-c-button__text", "Cancel"));
    confirmBtns.appendChild(delYes);
    confirmBtns.appendChild(delNo);
    confirmBox.appendChild(confirmBtns);
    delBtn.addEventListener("click", function () { delBtn.hidden = true; confirmBox.hidden = false; });
    delNo.addEventListener("click", function () { confirmBox.hidden = true; delBtn.hidden = false; });
    delYes.addEventListener("click", function () {
      delYes.disabled = true;
      delNo.disabled = true;
      fetch("/api/accounts/" + encodeURIComponent(account.id), { method: "DELETE" })
        .then(function (resp) {
          if (!resp.ok) throw new Error("HTTP " + resp.status);
          closeOverlay(accountDetailView);
          const list = settingsForm.querySelector(".bento-accounts");
          if (list) populateAccounts(list);
          return loadFolders();
        })
        .catch(function (err) {
          console.warn("Bento: account delete failed", err);
          delYes.disabled = false;
          delNo.disabled = false;
          showSettingsStatus(status, "danger", "Couldn't delete the account.");
        });
    });
    delWrap.appendChild(delBtn);
    delWrap.appendChild(confirmBox);
    actSet.appendChild(delWrap);
    accountDetailForm.appendChild(actSet);

    accountDetailForm.appendChild(status);

    // --- Inert placeholders: fields with NO backend yet. Rendered disabled and clearly labelled
    //     so they don't read as working. Wire these once the server grows the fields. ---
    const soonSet = el("fieldset", "bento-fieldset bento-fieldset--inert");
    soonSet.appendChild(el("legend", null, "Not available yet"));
    soonSet.appendChild(
      el("p", "bento-field__hint", "These aren't wired to the server yet — shown so you know they're coming.")
    );
    // Reply-from identity (no backend field).
    const replyFrom = textField("acct-detail-reply-from", "Reply-from identity", "");
    replyFrom.input.disabled = true;
    replyFrom.input.placeholder = account.address;
    soonSet.appendChild(replyFrom.field);
    // Signature (no backend field).
    const sigField = el("div", "bento-field");
    const sigLabel = el("label", null, "Signature");
    sigLabel.setAttribute("for", "acct-detail-signature");
    sigField.appendChild(sigLabel);
    const sigCtl = el("span", "pf-v6-c-form-control");
    const sig = el("textarea");
    sig.id = "acct-detail-signature";
    sig.rows = 3;
    sig.disabled = true;
    sigCtl.appendChild(sig);
    sigField.appendChild(sigCtl);
    soonSet.appendChild(sigField);
    // Per-label / per-channel sync toggles (no backend field).
    const perLabel = switchField("acct-detail-per-label", "Per-label / per-channel sync toggles", false);
    perLabel.input.disabled = true;
    const perLabelField = el("div", "bento-field");
    perLabelField.appendChild(perLabel.wrap);
    soonSet.appendChild(perLabelField);
    // Per-account sync-status detail (no backend field).
    soonSet.appendChild(el("p", "bento-field__hint", "Per-account sync status — pending backend support."));
    accountDetailForm.appendChild(soonSet);
  }

  // Read-only Connectors dashboard: a line per account (dot, name, kind, on/off, lookback) and the
  // AI model connection (backend, project, base model, two role models). Reuses /api/accounts and
  // the settings already rendered.
  async function populateConnectors(container, settings) {
    const s = settings || {};
    let accounts;
    try {
      accounts = ((await getJSON("/api/accounts")) || {}).accounts || [];
    } catch (err) {
      container.textContent = "";
      container.appendChild(el("p", "bento-field__hint", "Couldn't load connectors."));
      return;
    }
    container.textContent = "";

    container.appendChild(el("h3", "bento-connectors__heading", "Accounts"));
    if (!accounts.length) {
      container.appendChild(el("p", "bento-field__hint", "No accounts connected yet."));
    } else {
      accounts.forEach(function (a) {
        const line = el("div", "bento-connectors__row");
        line.appendChild(accountObjDot(a));
        line.appendChild(el("span", "bento-connectors__name", a.display_name || a.address));
        line.appendChild(el("span", "bento-account-row__dot-sep", "·"));
        line.appendChild(el("span", null, bentoAccountKindLabel(a.kind)));
        line.appendChild(el("span", "bento-account-row__dot-sep", "·"));
        line.appendChild(el("span", null, a.enabled ? "on" : "off"));
        line.appendChild(el("span", "bento-account-row__dot-sep", "·"));
        line.appendChild(el("span", null, lookbackSummary(a.lookback_days).replace(/^Lookback: /, "")));
        container.appendChild(line);
      });
    }

    // AI models are per account now: one line each showing the fixed provider and the chosen
    // Summarizer/Drafter (or "default", or the no-key state for a personal account without a key).
    container.appendChild(el("h3", "bento-connectors__heading", "AI models"));
    accounts.forEach(function (a) {
      const provider = a.provider || accountProvider(a.address);
      const line = el("div", "bento-connectors__row");
      line.appendChild(el("span", "bento-connectors__key", a.display_name || a.address));
      let detail;
      if (provider === "openrouter" && a.openrouter_key_present !== true) {
        detail = providerLabel(provider) + " · no key";
      } else {
        detail = providerLabel(provider)
          + " · " + (a.summarizer_model || "default")
          + " / " + (a.drafter_model || "default");
      }
      line.appendChild(el("span", null, detail));
      container.appendChild(line);
    });

    // Resync all: queue a full sweep across every account.
    const actions = el("div", "bento-connectors__actions");
    const resyncAll = el("button", "pf-v6-c-button pf-m-secondary");
    resyncAll.type = "button";
    resyncAll.appendChild(el("span", "pf-v6-c-button__text", "Resync all"));
    const connStatus = el("span", "bento-field__hint");
    resyncAll.addEventListener("click", function () {
      resyncAll.disabled = true;
      connStatus.textContent = "";
      postJSON("/api/sweep", { full: true })
        .then(function () { connStatus.textContent = "Sweep queued."; })
        .catch(function (err) { console.warn("Bento: resync request failed", err); connStatus.textContent = "Couldn't request a resync."; })
        .finally(function () { resyncAll.disabled = false; });
    });
    actions.appendChild(resyncAll);
    actions.appendChild(connStatus);
    container.appendChild(actions);
  }

  // Fill the Settings "Browser extension" block from /api/extension-info: the served vs
  // installed version (so a stale extension stands out), whether it's connected, and when
  // it last checked in.
  async function populateExtensionInfo(container) {
    let info;
    try {
      const resp = await fetch("/api/extension-info", { headers: { Accept: "application/json" } });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      info = await resp.json();
    } catch (err) {
      container.textContent = "";
      container.appendChild(
        el("p", "bento-field__hint", "Couldn't check the extension status.")
      );
      console.warn("Bento: extension-info unavailable", err);
      return;
    }
    container.textContent = "";
    const served = info.served_version || "";
    const installed = info.installed_version || "";
    if (!installed) {
      container.appendChild(
        el("p", "bento-field__hint", "No extension has checked in yet. Install or reload it.")
      );
    } else if (served && installed !== served) {
      container.appendChild(
        buildAlert(
          "warning",
          "status",
          "Installed " + installed + ", but " + served + " is available — reload the extension."
        )
      );
    } else {
      container.appendChild(el("p", "bento-field__hint", "Installed version " + installed + " (up to date)."));
    }
    const checkin = info.last_checkin ? formatDetailDate(info.last_checkin, info.last_checkin) : "never";
    container.appendChild(
      el(
        "p",
        "bento-field__hint",
        (info.connected ? "Connected · last check-in " : "Not connected · last check-in ") + checkin
      )
    );
    // Stale-copy visibility: every build still checking in (the server ages a version out once it
    // stops, within a couple of minutes). More than one means old copies are still loaded in
    // chrome://extensions and should be removed; a copy that has stopped drops off on its own.
    const seen = info.versions_seen || {};
    const versions = Object.keys(seen).sort();
    if (versions.length > 1) {
      container.appendChild(
        buildAlert(
          "warning",
          "status",
          versions.length + " extension copies active now: " + versions.join(", ") +
            " — remove the old ones in chrome://extensions."
        )
      );
    } else if (versions.length === 1) {
      container.appendChild(
        el("p", "bento-field__hint", "One extension copy active (" + versions[0] + ").")
      );
    }
  }

  async function saveSettings(body, status, saveBtn) {
    saveBtn.disabled = true;
    try {
      const resp = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
      });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      showSettingsStatus(status, "success", "Settings saved.");
      // Folder counts / sources may have changed; refresh the spine quietly.
      loadFolders();
    } catch (err) {
      showSettingsStatus(status, "danger", "Couldn't save settings.");
    } finally {
      saveBtn.disabled = false;
    }
  }

  // --- Overlay open/close (detail + settings + label picker) ---------------
  // A stack so overlays nest: the picker can open over the thread detail, and
  // closing it returns focus to the control that opened it.

  function openOverlay(overlay, panel) {
    overlayStack.push({ overlay: overlay, returnFocus: document.activeElement });
    overlay.hidden = false;
    if (panel) panel.focus();
    document.addEventListener("keydown", onOverlayKeydown);
  }

  function closeOverlay(overlay) {
    const idx = overlayStack.map(function (x) { return x.overlay; }).lastIndexOf(overlay);
    overlay.hidden = true;

    if (overlay === detailView) {
      currentThread = null;
      if (pageEl) pageEl.classList.remove("is-detail-open");  // desktop: reveal the list pane again
    }

    // When the label picker closes, reconcile honestly: label counts and row
    // chips may have changed on the server, so refresh the spine and the list.
    if (overlay === labelPickerView && pickerDirty) {
      showLabelUndoToast();
      loadLabels();
      loadFolders(); // refresh sidebar label counts (a customer label strips @-labels, changing counts)
      loadThreads();
      pickerDirty = false;
    }

    let returnFocus = null;
    if (idx !== -1) {
      returnFocus = overlayStack.splice(idx, 1)[0].returnFocus;
    }
    if (overlayStack.length === 0) {
      document.removeEventListener("keydown", onOverlayKeydown);
    }
    if (returnFocus && typeof returnFocus.focus === "function") {
      returnFocus.focus();
    }
  }

  function onOverlayKeydown(e) {
    if (e.key !== "Escape") return;
    if (overlayStack.length === 0) return;
    e.preventDefault();
    const top = overlayStack[overlayStack.length - 1].overlay;
    // Closing the detail must go through the router (so the #thread/<id> hash clears and
    // browser-back stays consistent); other overlays (picker/settings) close directly.
    if (top === detailView) { exitThread(); return; }
    closeOverlay(top);
  }

  // --- Sync status (freshness) --------------------------------------------

  // A last_sync ISO string as a local HH:MM, or "never" when we have none.
  function lastSyncedLabel(iso) {
    if (!iso) return "never";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "never";
    return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }

  function setSyncStatus(text) {
    lastSyncText = text;
    if (syncStatus) syncStatus.textContent = text; // desktop-only muted line
    // Also carry it on the toolbar ⟳ (its title/aria), so the phone still surfaces it on hover/AT.
    if (toolbarRefreshEl) {
      const hint = "Refresh" + (text ? " · " + text : "");
      toolbarRefreshEl.title = hint;
      toolbarRefreshEl.setAttribute("aria-label", hint);
    }
  }

  // Toggle the Refresh controls between idle and in-flight: the (desktop) masthead button spins and
  // disables, and the list-toolbar ⟳ (the phone's refresh) spins too.
  function setSyncing(busy) {
    syncing = busy;
    if (refreshBtn) {
      refreshBtn.disabled = busy;
      refreshBtn.setAttribute("aria-busy", String(busy));
    }
    if (refreshSpinner) refreshSpinner.hidden = !busy;
    if (refreshLabel) refreshLabel.textContent = busy ? "Refreshing…" : "Refresh";
    if (toolbarRefreshEl) toolbarRefreshEl.classList.toggle("is-spinning", busy);
  }

  // --- Wire up events ------------------------------------------------------

  // Refresh pulls fresh mail THROUGH the container: the phone can't reach the
  // extension, so we POST /api/sync (the server waits for the extension to
  // scrape and send), then re-fetch and report honestly whether the pull got
  // the latest.
  refreshBtn.addEventListener("click", async function () {
    setSyncing(true);
    let result;
    try {
      result = await getJSON("/api/sync", { method: "POST" });
    } catch (err) {
      setSyncing(false);
      showError("Couldn't reach the Bento service.");
      return;
    }
    // Re-render from whatever the sync landed, then set the honest status line.
    await loadFolders();
    await loadLabels();
    await loadThreads();
    setSyncing(false);
    if (result.synced) {
      setSyncStatus("Updated just now");
    } else if (result.responded) {
      setSyncStatus("Up to date — last synced " + lastSyncedLabel(result.last_sync));
    } else if (result.connected) {
      setSyncStatus("Browser didn't respond — last synced " + lastSyncedLabel(result.last_sync));
    } else {
      setSyncStatus("No browser connected — last synced " + lastSyncedLabel(result.last_sync));
    }
  });

  menuBtn.addEventListener("click", function () {
    if (sidebar.classList.contains("is-open")) {
      closeFolderDrawer();
      return;
    }
    sidebar.classList.add("is-open");
    folderScrim.hidden = false;
    menuBtn.setAttribute("aria-expanded", "true");
    // Focus the first nav control for keyboard users.
    const first = folderList.querySelector(".pf-v6-c-nav__link");
    if (first) first.focus();
  });
  folderScrim.addEventListener("click", function () { closeFolderDrawer(); });

  searchInput.addEventListener("input", function () {
    pageIndex = 0;
    if (searchMode) {
      // In server-search mode typing waits for Enter to re-search; emptying the box clears it.
      if (!searchInput.value.trim()) clearSearch();
      return;
    }
    applyCurrentView(); // normal mode: live as-you-type filter of the current view
  });
  // Enter escalates to a server-wide search across all stored mail.
  searchInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); runSearch(); }
  });

  settingsBtn.addEventListener("click", async function () {
    renderSettingsForm({}); // show the shell immediately
    openOverlay(settingsView, settingsPanel);
    try {
      const settings = await getJSON("/api/settings");
      renderSettingsForm(settings);
    } catch (err) {
      settingsForm.textContent = "";
      const note = el("p", "bento-note", "Couldn't load settings.");
      settingsForm.appendChild(note);
    }
  });
  settingsBack.addEventListener("click", function () { closeOverlay(settingsView); });
  accountDetailBack.addEventListener("click", function () { closeOverlay(accountDetailView); });
  document.getElementById("drafts-back").addEventListener("click", function () { closeOverlay(draftsView); });
  draftsView.addEventListener("click", function (e) {
    if (e.target === draftsView) closeOverlay(draftsView);
  });
  // The back arrow is created inside the action toolbar (messageToolbar); it calls exitThread directly.
  pickerBack.addEventListener("click", function () { closeOverlay(labelPickerView); });
  // Click outside the dropdown panel cancels (discards the pending toggles), Gmail-style. The popover
  // overlay fills the viewport but is transparent; a mousedown on it (not on the panel) closes.
  labelPickerView.addEventListener("mousedown", function (e) {
    if (e.target === labelPickerView) closeOverlay(labelPickerView);
  });

  // Editor: compose from the masthead, reply/forward from an open thread.
  composeBtn.addEventListener("click", function () { openEditor("compose", ""); });

  // --- Phone affordances: compose FAB + pull-to-refresh (Gmail-app style) ---
  // On narrow screens the header drops the Refresh/Compose buttons (CSS); compose moves to a floating
  // action button and refresh becomes a pull-down on the list. Both are inert/hidden on wide screens.
  (function phoneAffordances() {
    const page = document.getElementById("page");
    const main = document.querySelector(".bento-list-section"); // the actual scroll container
    if (!page || !main) return;

    const fab = el("button", "bento-fab");
    fab.type = "button";
    fab.setAttribute("aria-label", "Compose");
    fab.appendChild(svgIcon("edit"));
    fab.addEventListener("click", function () { openEditor("compose", ""); });
    page.appendChild(fab);

    // Pull-to-refresh: when the list is scrolled to the top, a downward drag past a threshold triggers
    // the same sync as the Refresh button. Passive listeners; we never block native scrolling.
    const ind = el("div", "bento-ptr", "Pull to refresh");
    main.insertBefore(ind, main.firstChild);
    let startY = 0;
    let pulling = false;
    let armed = false;
    const THRESHOLD = 70;
    main.addEventListener("touchstart", function (e) {
      if (main.scrollTop <= 0 && e.touches && e.touches.length === 1) {
        startY = e.touches[0].clientY;
        pulling = true;
        armed = false;
      }
    }, { passive: true });
    main.addEventListener("touchmove", function (e) {
      if (!pulling) return;
      const dy = e.touches[0].clientY - startY;
      if (dy <= 0 || main.scrollTop > 0) { ind.classList.remove("is-visible", "is-armed"); return; }
      ind.classList.add("is-visible");
      armed = dy > THRESHOLD;
      ind.classList.toggle("is-armed", armed);
      ind.textContent = armed ? "Release to refresh" : "Pull to refresh";
    }, { passive: true });
    function endPull() {
      if (pulling && armed) refreshBtn.click();
      ind.classList.remove("is-visible", "is-armed");
      pulling = false;
      armed = false;
    }
    main.addEventListener("touchend", endPull, { passive: true });
    main.addEventListener("touchcancel", endPull, { passive: true });
  })();
  replyBtn.addEventListener("click", function () {
    if (currentThread) openEditor("reply", currentThread.thread_id);
  });
  replyAllBtn.addEventListener("click", function () {
    if (currentThread) openEditor("reply_all", currentThread.thread_id);
  });
  forwardBtn.addEventListener("click", function () {
    if (currentThread) openEditor("forward", currentThread.thread_id);
  });
  editorBack.addEventListener("click", function () { closeEditor(); });
  editorSend.addEventListener("click", sendEditor);
  editorAi.addEventListener("click", aiDraft);
  editorDiscard.addEventListener("click", discardEditor);
  [editorTo, editorCc, editorSubject, editorBody].forEach(function (elm) {
    elm.addEventListener("input", scheduleEditorSave);
  });
  editorFrom.addEventListener("change", scheduleEditorSave);

  pickerCreateForm.addEventListener("submit", function (e) {
    e.preventDefault();
    const name = pickerNewName.value.trim();
    if (!name) return;
    createLabelAndApply(name);
  });

  // Backdrop click closes the overlay (relevant on wide screens, where the
  // sheet/modal sits over a visible backdrop; on phone the panel fills it).
  detailView.addEventListener("click", function (e) {
    if (e.target === detailView) exitThread();
  });
  settingsView.addEventListener("click", function (e) {
    if (e.target === settingsView) closeOverlay(settingsView);
  });
  accountDetailView.addEventListener("click", function (e) {
    if (e.target === accountDetailView) closeOverlay(accountDetailView);
  });
  labelPickerView.addEventListener("click", function (e) {
    if (e.target === labelPickerView) closeOverlay(labelPickerView);
  });

  // Type-ahead label filters (nav + picker). Both inputs live outside the lists they filter, so a
  // re-render preserves focus and caret while typing.
  if (labelFilterInput) {
    labelFilterInput.addEventListener("input", function () {
      navLabelFilter = labelFilterInput.value || "";
      renderSidebar();
    });
  }
  if (pickerFilterInput) {
    pickerFilterInput.addEventListener("input", function () {
      pickerFilter = pickerFilterInput.value || "";
      renderPicker();
    });
  }

  toggleSummary.addEventListener("click", function () { setViewMode("summary"); });
  toggleOriginal.addEventListener("click", function () { setViewMode("original"); });

  // Esc closes the folder drawer when no overlay is open.
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && detailView.hidden && settingsView.hidden &&
        labelPickerView.hidden && sidebar.classList.contains("is-open")) {
      closeFolderDrawer();
    }
  });

  // If the viewport grows past the breakpoint, make sure the drawer state is
  // cleared (the pane becomes a docked column and the scrim must not linger).
  narrowMQ.addEventListener("change", function (e) {
    if (!e.matches) closeFolderDrawer();
  });

  // --- Service worker (installable / offline app shell) --------------------
  // Registered with a feature check; failures are logged, never swallowed. The
  // worker only ever caches the static shell — never /api responses — so the
  // freshness line stays honest.
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("/sw.js").catch(function (err) {
        console.warn("Bento: service worker registration failed:", err);
      });
    });
  }

  // --- Initial load --------------------------------------------------------

  // A delta landed from GET /api/sync: patch what's on screen without a network
  // round-trip (the cache stores were already updated by cache.js).
  function onCacheDelta(delta) {
    if (!delta || !bentoCache) return;
    // The list in front of the reader: drop archived/deleted rows and refresh
    // changed ones in place. New threads surface on the next full load.
    if (!searchMode) {
      const res = bentoCache.patchThreadList(allThreads, delta);
      if (res.changed) { allThreads = res.list; applyCurrentView(); }
    }
    // The open thread (only when the detail pane is actually on screen): close it if
    // it's gone, else repaint from the now-updated cache when the server sent a fresh
    // detail for it.
    if (currentThread && !detailView.hidden) {
      const id = String(currentThread.thread_id);
      if (bentoCache.tombstonedThreadIds(delta).has(id)) {
        exitThread();
      } else if ((delta.details || []).some(function (d) { return String(d.thread_id) === id; })) {
        renderThread(id);
      }
    }
  }

  (async function init() {
    // Open the local cache first so the loads below can paint from it instantly.
    if (bentoCache) await bentoCache.init();
    await seedActionFailures();
    await seedSendFailures();
    // Load the free-form settings once so client prefs (inbox-brief per device, theme mirror) are
    // known before the first render -- the brief gate must decide BEFORE loadThreads calls /api/brief.
    try { appSettings = (await getJSON("/api/settings")) || {}; } catch (e) { console.warn("Bento: loading settings failed", e); appSettings = {}; }
    await loadFolders();
    await loadLabels();
    // Reload / deep-link: restore the list selection + page the hash names BEFORE loading, so the
    // first load fetches the right view at the right page (not always All inboxes, page 1).
    const route = hashState();
    if (route.view) { selection = route.view; renderSidebar(); }
    await loadThreads(route.view ? route.page : 0);
    // Then open whatever thread the hash names (after the list is loaded, so the stepper's "N of M"
    // and prev/next have allThreads to work with).
    applyRoute();
    // Start delta sync: poll GET /api/sync?since=<cursor> and patch changes in place.
    if (bentoCache) bentoCache.startDeltaSync(onCacheDelta);
    // Watch for actions Gmail refused (rollback) and sends that failed, as toasts.
    setInterval(pollActionFailures, 20000);
    setInterval(pollSendFailures, 20000);
  })();

  // Browser back/forward (and the back arrow's history.back()) drive the detail open/close.
  window.addEventListener("popstate", function () { applyRoute(); });

  // Never silently drop a held (undo-window) action when the app is hidden or closed — commit it with
  // a beacon/keepalive POST that survives the page going away. pagehide covers close/navigation;
  // visibilitychange→hidden covers the phone being backgrounded.
  window.addEventListener("pagehide", function () { commitPendingAction(true); });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") commitPendingAction(true);
  });

  // Drive the header freshness from /api/status -- the SAME connected signal Settings uses (a current
  // version check-in within the server's connected window) -- and keep it current on an interval, so
  // the header and Settings never disagree. "Browser didn't respond" is NOT set here: it belongs only
  // to the post-refresh path (an actual /api/sync POST the browser didn't answer); the periodic poll
  // only distinguishes connected ("Last synced …") from not connected ("No browser connected …").
  async function refreshSyncStatus() {
    try {
      const status = await getJSON("/api/status");
      setSyncStatus(
        (status.connected ? "Last synced " : "No browser connected — last synced ") +
          lastSyncedLabel(status.last_sync)
      );
    } catch (err) {
      // /api/status is unreachable. loadThreads already raised the danger alert for the same outage;
      // keep the indicator honest rather than claim a sync.
      console.warn("Bento: /api/status unavailable:", err);
      setSyncStatus("Last synced unknown");
    }
  }
  refreshSyncStatus();
  setInterval(refreshSyncStatus, 20000);
