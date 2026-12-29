// Bento web app — label colours and per-account AI routing. Split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js
// parts. Shared state is in app-state.js (loaded first).
"use strict";

  // --- Label colours (SECURITY-SENSITIVE) ----------------------------------
  //
  // A label.color is an attacker-influenced string from Gmail. It is NEVER put
  // into the DOM or CSS raw. We map it to one of this fixed allowlist of
  // PatternFly label colour classes. "" means the default (grey) label.
  const LABEL_COLOR_CLASSES = [
    "pf-m-blue",
    "pf-m-teal",
    "pf-m-green",
    "pf-m-yellow",
    "pf-m-orange",
    "pf-m-red",
    "pf-m-purple",
  ];

  // Scott's four triage labels, pinned to the top of every account's label tree in this order
  // (Gmail keeps them above the rest). Matched against a label's path, then its name.
  const ACTION_LABEL_ORDER = ["@Action", "@Waiting", "@Read", "@FYI"];

  // Fallback hex colours for an account dot when the account isn't in the nav yet (mirrors
  // the server's ACCOUNT_COLORS palette).
  const ACCOUNT_DOT_FALLBACK = [
    "#0066cc", "#4cb140", "#c9190b", "#f0ab00", "#8476d1",
    "#009596", "#ec7a08", "#b8bbbe", "#5752d1", "#38812f",
  ];

  // Per-participant avatar colours INSIDE a conversation (Gmail-style): a stable hue hashed from the
  // sender, from a palette of distinct hues. Account colours are filtered out at render (see
  // senderColor) so a participant never shares an account's colour. Scott's own messages use the
  // account colour instead (see isOwnMessage).
  const SENDER_PALETTE = [
    "#6a4fb3", "#c9449b", "#0f7b7b", "#b36a00", "#2a6f97", "#7a8c1e",
    "#9c3d54", "#2e7d32", "#8a5a2b", "#5560d1", "#117a65", "#a83f2e",
  ];

  // Map a strict #rrggbb to a colour class by hue, or "" (grey) for near-grey.
  // Returns null if the input is not a valid 6-digit hex.
  function hexToColorClass(raw) {
    if (typeof raw !== "string" || !/^#[0-9a-fA-F]{6}$/.test(raw.trim())) return null;
    const hex = raw.trim();
    const r = parseInt(hex.slice(1, 3), 16) / 255;
    const g = parseInt(hex.slice(3, 5), 16) / 255;
    const b = parseInt(hex.slice(5, 7), 16) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    const l = (max + min) / 2;
    const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
    if (s < 0.15 || l < 0.1 || l > 0.95) return ""; // grey / near-white/black
    let h = 0;
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
    if (h < 0) h += 360;
    if (h < 15 || h >= 345) return "pf-m-red";
    if (h < 45) return "pf-m-orange";
    if (h < 70) return "pf-m-yellow";
    if (h < 160) return "pf-m-green";
    if (h < 200) return "pf-m-teal";
    if (h < 260) return "pf-m-blue";
    return "pf-m-purple";
  }

  // Build one PatternFly label chip for a label object. Name/path are set as
  // text (safe); colour only ever reaches the DOM as an allowlisted class: prefer
  // the label's own #rrggbb mapped via the allowlist ("" is a valid grey answer),
  // else a stable hash of its path/name into LABEL_COLOR_CLASSES.
  function labelChip(label) {
    let cls = hexToColorClass(label && label.color);
    if (cls === null) {
      const key = (label && (label.path || label.name)) || "";
      let h = 0;
      for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
      cls = LABEL_COLOR_CLASSES[h % LABEL_COLOR_CLASSES.length];
    }
    const chip = el("span", "pf-v6-c-label pf-m-compact" + (cls ? " " + cls : ""));
    const content = el("span", "pf-v6-c-label__content");
    content.appendChild(el("span", "pf-v6-c-label__text", label.name || label.path || "(label)"));
    chip.appendChild(content);
    // .title is a property assignment (not HTML parsing) -> safe for arbitrary text.
    if (label.path) chip.title = label.path;
    return chip;
  }

  // A round coloured dot marking a row's account, using the account's own colour (from the
  // nav); the full account name/address is the hover title. A deterministic hash is the
  // fallback colour for an account not yet in the nav. Gmail-style: a dot, not a chip.
  // The ONE colour source for an account: its configured colour (nav lookup), falling back to a
  // stable hash of the address only when there's no valid configured colour. The nav dot, the list
  // avatar and the detail avatar all go through this so they always agree — changing an account's
  // colour in Settings repaints all three. Keyed on the ACCOUNT, never the individual sender.
  function accountColor(address) {
    const acct = (address || "").trim();
    const known = (nav.accounts || []).find(function (a) { return a.address === acct; });
    const color = known && known.color;
    if (color && /^#[0-9a-fA-F]{6}$/.test(color)) return color;
    let h = 0;
    for (let i = 0; i < acct.length; i++) h = (h * 31 + acct.charCodeAt(i)) >>> 0;
    return ACCOUNT_DOT_FALLBACK[acct ? h % ACCOUNT_DOT_FALLBACK.length : 0];
  }

  function _hexRgb(h) {
    const s = h.replace("#", "");
    return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
  }
  function _colorClose(a, b) {
    const rgbA = _hexRgb(a), rgbB = _hexRgb(b);
    const d = (rgbA[0] - rgbB[0]) ** 2 + (rgbA[1] - rgbB[1]) ** 2 + (rgbA[2] - rgbB[2]) ** 2;
    return d < 3600; // ~60/channel: close enough that a sender would read as "that account"
  }
  function _hashStr(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h;
  }
  // The sender palette with every in-use account colour removed, so no participant can look like an
  // account (Prime's rule). Falls back to the full palette if filtering would empty it.
  function senderPalette() {
    const accts = (nav.accounts || []).map(function (a) { return accountColor(a.address); });
    const pal = SENDER_PALETTE.filter(function (c) {
      return !accts.some(function (ac) {
        return /^#[0-9a-fA-F]{6}$/.test(ac) && _colorClose(c, ac);
      });
    });
    return pal.length ? pal : SENDER_PALETTE;
  }
  // Scott's own message in a thread: chat sources (Slack, Messages) mark it from_address='self';
  // Gmail's own sent message carries his account address as the sender. Those get the ACCOUNT
  // colour, not a sender hue.
  function isOwnMessage(m, account) {
    const addr = (m.from_address || "").trim().toLowerCase();
    if (bentoIsChatSource(m.source || "")) return addr === "self";
    return !!(addr && account && addr === String(account).trim().toLowerCase());
  }
  // The avatar colour for one message's sender: the account colour for Scott's own, else a stable
  // per-sender hue (keyed on the address, or the display name when there's no address, e.g. Slack).
  function senderColor(m, account) {
    if (isOwnMessage(m, account)) return accountColor(account);
    const key = ((m.from_address && m.from_address !== "self")
      ? m.from_address : (m.from_name || "")).trim().toLowerCase() || "?";
    const pal = senderPalette();
    return pal[_hashStr(key) % pal.length];
  }

  // The initial on Scott's OWN message avatars, the SAME letter on every source. It reads his identity
  // (selfIdent: name + address from his sent Gmail, loaded from /api/accounts) rather than any account's
  // display_name, which is an account label ("Personal Gmail"), not his name. Defaults to the name
  // source (his sent-Gmail name -> "S").
  function selfInitial() {
    const cfg = (appSettings && appSettings.self_avatar) || {};
    const id = selfIdent || {};
    return bentoSelfInitial(cfg.source, cfg.letter, id.name, id.address);
  }

  // The reading tab a conversation should OPEN on, from its account's saved preference: Gmail defaults
  // to Summary, chat (Slack, Messages) to Original (summaries read poorly for chat). Switching tabs in
  // the open pane is per-view and never changes this.
  function accountDefaultTab(address) {
    const t = accountTabs[(address || "").trim()];
    if (t === "summary" || t === "original") return t;
    const known = (nav.accounts || []).find(function (a) { return a.address === (address || "").trim(); });
    return known && bentoIsChatSource(known.kind) ? "original" : "summary";
  }

  // --- Per-account AI routing (mirrors the server; never sets it) -----------
  // The server classifies each account fail-closed: an explicit personal allowlist uses OpenRouter,
  // every other account uses Vertex. The authoritative call is the server's per-account `provider`
  // tag (see accountProvider); this map is only a fail-closed fallback for the brief window before
  // that tag loads, so it ships EMPTY -- no personal address in this repo -- and defaults to Vertex.
  const PERSONAL_ADDRESSES = {};
  function providerForAddress(address) {
    return PERSONAL_ADDRESSES[(address || "").trim().toLowerCase()] ? "openrouter" : "vertex";
  }
  // The provider actually in effect for an account: the server's tag when we have it, else the mirror.
  function accountProvider(address) {
    const ai = accountAi[(address || "").trim()];
    return (ai && ai.provider) || providerForAddress(address);
  }
  function providerLabel(provider) {
    return provider === "openrouter" ? "OpenRouter (personal)" : "Vertex (Red Hat)";
  }
  // Whether AI (summaries, drafts) can run for this account: Vertex always; OpenRouter only once the
  // key is present. Drives the no-key path — no Summary call, open on Original.
  function accountAiEnabled(address) {
    if (accountProvider(address) !== "openrouter") return true;
    const ai = accountAi[(address || "").trim()];
    return !!(ai && ai.keyPresent);
  }

  function accountDot(account) {
    const acct = (account || "").trim();
    if (!acct) return null;
    const known = (nav.accounts || []).find(function (a) { return a.address === acct; });
    const color = accountColor(acct);
    const dot = el("span", "bento-account-dot");
    dot.style.backgroundColor = color;
    dot.title = (known && known.display_name) ? known.display_name + " (" + acct + ")" : acct;
    dot.setAttribute("aria-label", "Account: " + ((known && known.display_name) || acct));
    return dot;
  }

  // A chips container for a list of label objects. Returns an element (possibly
  // empty; CSS hides :empty).
  function labelChipRow(labelList) {
    const wrap = el("div", "bento-chips");
    (labelList || []).forEach(function (l) {
      if (l && l.id != null) wrap.appendChild(labelChip(l));
    });
    return wrap;
  }

