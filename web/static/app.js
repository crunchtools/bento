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
 * #rrggbb, otherwise by hashing the label's path). See labelChip().
 *
 * Layout: a Gmail-style app built on PatternFly components. A left pane (Inbox,
 * then a nested label tree, then Drafts and Archive) and a compact thread list
 * sit side by side on wide screens; on narrow screens the pane collapses into a
 * slide-in drawer behind the masthead hamburger. Opening a thread, settings, or
 * the label picker takes over the screen on phone and becomes a sheet/modal on
 * desktop; overlays nest (the picker can open over the detail).
 */

// Pure, DOM-free source/kind helpers at module scope (outside the IIFE), exported under the node
// guard so tests/js can cover them like the extension modules.
//
// A "chat" source is a conversation mirror (Slack, Google Messages), not mail: own-message detection
// by the 'self' sender, the Original tab by default, and the same vocabulary tags a message's
// `source` and an account's `kind`. The thread view itself is drawn the same email shape for every
// source (one sender header with a "to …" line, same layout, same toolbar); this predicate only
// decides the few things a chat mirror genuinely lacks (an email address to show, an email subject).
function bentoIsChatSource(sourceOrKind) {
  return sourceOrKind === "slack" || sourceOrKind === "messages";
}

// Whether Bento can send into a source. The only real capability split in the thread view: Gmail and
// Slack take a reply/draft (Slack posts it into the thread via the Slack tab), while Google Messages
// is a read-only mirror Bento never texts into. Everything presentational is identical regardless.
function bentoSourceCanSend(sourceOrKind) {
  return sourceOrKind !== "messages";
}

// The human label for an account kind, shown in Settings and the connectors list.
function bentoAccountKindLabel(kind) {
  if (kind === "slack") return "Slack";
  if (kind === "messages") return "Messages";
  return "Gmail";
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    isChatSource: bentoIsChatSource,
    sourceCanSend: bentoSourceCanSend,
    accountKindLabel: bentoAccountKindLabel,
  };
}

(function () {
  "use strict";

  // No DOM under node (tests import this file only for the module-scope helpers above), so bail
  // before touching document. In the browser this always runs; nothing else guards on it.
  if (typeof document === "undefined") return;

  // --- DOM handles ---------------------------------------------------------
  const menuBtn = document.getElementById("menu-btn");
  const sidebar = document.getElementById("sidebar");
  const folderScrim = document.getElementById("folder-scrim");
  const folderList = document.getElementById("folder-list");
  const searchInput = document.getElementById("search-input");

  const inboxRoot = document.getElementById("inbox-root");
  const alertSection = document.getElementById("alert-section");
  const refreshBtn = document.getElementById("refresh-btn");
  const refreshSpinner = document.getElementById("refresh-spinner");
  const refreshLabel = document.getElementById("refresh-label");
  const syncStatus = document.getElementById("sync-status");

  const pageEl = document.getElementById("page");
  const detailView = document.getElementById("detail-view");
  const detailPanel = detailView.querySelector(".bento-panel");
  const detailActionRow = document.getElementById("detail-actionrow");
  const detailTitle = document.getElementById("detail-title");
  const detailSubtitle = document.getElementById("detail-subtitle");
  const detailContent = document.getElementById("detail-content");
  const detailLabels = document.getElementById("detail-labels");
  const toggleSummary = document.getElementById("toggle-summary");
  const toggleOriginal = document.getElementById("toggle-original");

  const settingsBtn = document.getElementById("settings-btn");
  const settingsView = document.getElementById("settings-view");
  const settingsPanel = settingsView.querySelector(".bento-panel");
  const settingsBack = document.getElementById("settings-back");
  const settingsForm = document.getElementById("settings-form");

  const accountDetailView = document.getElementById("account-detail-view");
  const accountDetailPanel = accountDetailView.querySelector(".bento-panel");
  const accountDetailBack = document.getElementById("account-detail-back");
  const draftsView = document.getElementById("drafts-view");
  const draftsPanel = draftsView.querySelector(".bento-panel");
  const draftsListEl = document.getElementById("drafts-list");
  // Drafts that need Scott (failed sends, sends waiting to go out, unsent text), from /api/drafts.
  let draftsNeeding = [];
  const accountDetailForm = document.getElementById("account-detail-form");
  const accountDetailTitle = document.getElementById("account-detail-title");

  const composeBtn = document.getElementById("compose-btn");
  const replyBtn = document.getElementById("reply-btn");
  const replyAllBtn = document.getElementById("reply-all-btn");
  const forwardBtn = document.getElementById("forward-btn");
  const editorView = document.getElementById("editor-view");
  const editorPanel = editorView.querySelector(".bento-panel");
  const editorBack = document.getElementById("editor-back");
  const editorStatus = document.getElementById("editor-status");
  const editorFrom = document.getElementById("editor-from");
  const editorTo = document.getElementById("editor-to");
  const editorCc = document.getElementById("editor-cc");
  const editorSubject = document.getElementById("editor-subject");
  const editorBody = document.getElementById("editor-body");
  const editorSend = document.getElementById("editor-send");
  const editorAi = document.getElementById("editor-ai");
  const editorDiscard = document.getElementById("editor-discard");

  const labelPickerView = document.getElementById("label-picker-view");
  const labelPickerPanel = labelPickerView.querySelector(".bento-panel");
  const pickerBack = document.getElementById("picker-back");
  const pickerListEl = document.getElementById("picker-list");
  const pickerStatus = document.getElementById("picker-status");
  const pickerCreateForm = document.getElementById("picker-create");
  const pickerNewName = document.getElementById("picker-new-name");
  const pickerFooter = document.getElementById("picker-footer");
  const labelFilterInput = document.getElementById("label-filter");
  const pickerFilterInput = document.getElementById("picker-filter");
  let navLabelFilter = "";   // type-ahead filter for the sidebar label trees
  let pickerFilter = "";     // type-ahead filter for the label picker

  // --- State ---------------------------------------------------------------
  // The nav, Gmail "All inboxes" style: an all-inboxes view plus one section per enabled
  // account, each with its folders and its own label list. Served by /api/folders.
  let nav = { all_inboxes: { id: "allinboxes", label: "All inboxes", count: 0 }, accounts: [] };
  let labels = []; // flat list from /api/labels, for the label picker
  const labelsById = new Map(); // id -> label object (union across accounts, for titles)
  const expandedLabels = new Set(); // ids of labels whose children are shown
  const expandedAccounts = new Set(); // addresses of account sections shown open
  let navInitialized = false; // first load auto-expands the sections/tree

  // The active selection:
  //   { kind: "allinboxes" }                      the union of enabled inboxes
  //   { kind: "folder", account, folder }         one account's Inbox/All Mail/...
  //   { kind: "label", account, id }              one label, scoped to that account
  let selection = { kind: "allinboxes" };

  let allThreads = []; // threads for the current selection, before client search
  let loadSeq = 0; // monotonic token: only the latest loadThreads() may touch allThreads/render
  let threadLoadSeq = 0; // monotonic token: only the latest renderThread() may touch currentThread/detail UI
  // Server-side search (Enter in the box): searches ALL stored mail via /api/threads?q=, replacing
  // the list until cleared. Distinct from the live as-you-type filter of the current view.
  let searchMode = false;
  let searchResults = [];
  let searchQuery = "";
  // Sync/refresh UI state: the last freshness line (now carried on the toolbar ⟳), whether a sync is
  // in flight (so the ⟳ spins), and a ref to the current toolbar ⟳ (rebuilt each render).
  let lastSyncText = "";
  let syncing = false;
  let toolbarRefreshEl = null;
  let currentThread = null; // open thread detail
  let viewMode = "summary"; // "summary" (default) | "original"
  let accountTabs = {}; // address -> saved default reading tab ("summary"|"original"); server-backed
  let accountAi = {};   // address -> { provider, keyPresent }: per-account AI routing, server-backed
  let accountsListEl = null; // the live Settings → Accounts list container, so a colour save can repaint it
  let appSettings = {}; // the free-form /api/settings object, fetched once at boot for client prefs

  // Phone = narrow viewport; the one breakpoint the responsive UI keys on (toolbar overflow, header,
  // brief-per-device). Live (re-evaluated per call) so a rotate/resize is reflected on next render.
  const PHONE_MAX_PX = 600;

  // Inbox-brief preferences (item 7), stored in the free-form settings under `inbox_brief`:
  //   show_desktop (default ON), show_phone (default OFF), collapsed (default ON).
  function briefPrefs() {
    const b = (appSettings && appSettings.inbox_brief) || {};
    return {
      desktop: b.show_desktop !== false,
      phone: b.show_phone === true,
      collapsed: b.collapsed !== false
    };
  }
  // Whether to show (and FETCH) the inbox brief on THIS device. When false we never call /api/brief.
  function briefEnabledHere() {
    const p = briefPrefs();
    return window.matchMedia("(max-width: " + PHONE_MAX_PX + "px)").matches ? p.phone : p.desktop;
  }

  // --- Theme (dark mode) ---------------------------------------------------
  // localStorage is the source of truth (read synchronously pre-paint by an inline script in the head,
  // so there's no flash). Choice is "system" | "light" | "dark". We toggle PatternFly's OWN dark theme
  // class on <html> rather than hand-rolling colors, and keep the PWA status-bar <meta theme-color> in
  // step. The message iframe is deliberately NOT darkened (it keeps the sender's colors on a white card).
  const THEME_KEY = "bento-theme";
  // The bundled PatternFly is v6, whose dark-theme class is pf-v6-theme-dark (pf-v5-theme-dark is a
  // no-op here). Keep this in sync with the pre-paint script in index.html.
  const PF_DARK_CLASS = "pf-v6-theme-dark";
  const THEME_COLOR_LIGHT = "#f2f2f2";
  const THEME_COLOR_DARK = "#1b1d21";
  function themeChoice() {
    try { return localStorage.getItem(THEME_KEY) || "system"; } catch (e) { return "system"; }
  }
  function prefersDark() {
    try { return window.matchMedia("(prefers-color-scheme: dark)").matches; } catch (e) { console.warn("Bento: matchMedia unavailable", e); return false; }
  }
  function applyTheme() {
    const choice = themeChoice();
    const dark = choice === "dark" || (choice === "system" && prefersDark());
    document.documentElement.classList.toggle(PF_DARK_CLASS, dark);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", dark ? THEME_COLOR_DARK : THEME_COLOR_LIGHT);
  }
  function setThemeChoice(choice) {
    try { localStorage.setItem(THEME_KEY, choice); } catch (e) { console.warn("Bento: theme not persisted (private mode?)", e); }
    applyTheme();
  }
  // Re-apply on OS theme change while on "System".
  (function watchSystemTheme() {
    try {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = function () { if (themeChoice() === "system") applyTheme(); };
      if (mq.addEventListener) mq.addEventListener("change", onChange);
      else if (mq.addListener) mq.addListener(onChange);
    } catch (e) { console.warn("Bento: matchMedia unavailable", e); }
  })();
  applyTheme(); // ensure in sync (the head script already set it pre-paint)

  // --- localStorage-persisted UI state (per device) ------------------------
  // Expanded accounts / label groups and the brief's collapsed state live in localStorage so they
  // survive reloads and are readable before first render (no flicker). Guarded against private mode.
  const UI_STATE_KEY = "bento-ui-state";
  function loadUiState() {
    try { return JSON.parse(localStorage.getItem(UI_STATE_KEY) || "{}") || {}; }
    catch (e) { console.warn("Bento: loading UI state failed", e); return {}; }
  }
  function saveUiState(state) {
    try { localStorage.setItem(UI_STATE_KEY, JSON.stringify(state)); } catch (e) { console.warn("Bento: UI state not persisted", e); }
  }
  const uiState = loadUiState();
  function persistUiState() { saveUiState(uiState); }

  // Snapshot the current sidebar expand state to localStorage: accounts by address, label groups by
  // PATH (stable across reloads/rebuilds, unlike row ids). Called after every expand/collapse toggle.
  function syncExpandState() {
    uiState.expandedAccounts = Array.from(expandedAccounts);
    const paths = [];
    expandedLabels.forEach(function (id) {
      const l = labelsById.get(id);
      if (l && l.path) paths.push(l.path);
    });
    uiState.expandedLabelPaths = paths;
    persistUiState();
  }

  // A labelled checkbox row for the settings form. onChange(checked) fires after each toggle.
  function settingCheckbox(labelText, checked, onChange) {
    const row = el("label", "bento-setting-row");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "bento-setting-row__cb";
    input.checked = !!checked;
    input.addEventListener("change", function () { onChange(input.checked); });
    row.appendChild(input);
    row.appendChild(el("span", "bento-setting-row__label", labelText));
    return row;
  }

  // POST a partial settings object (shallow-merged server-side) and mirror it into appSettings.
  function patchSettings(partial, statusEl) {
    appSettings = Object.assign({}, appSettings, partial);
    fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(partial)
    }).then(function (resp) {
      if (statusEl) showSettingsStatus(statusEl, resp.ok ? "success" : "danger",
        resp.ok ? "Saved." : "Couldn't save.");
    }).catch(function (err) {
      console.warn("Bento: saving settings failed", err);
      if (statusEl) showSettingsStatus(statusEl, "danger", "Couldn't save.");
    });
  }

  function appearanceFieldset() {
    const set = el("fieldset", "bento-fieldset");
    set.appendChild(el("legend", null, "Appearance"));
    set.appendChild(el("p", "bento-field__hint",
      "Theme for this device. System follows your OS setting."));
    const group = el("div", "bento-theme-choices");
    const current = themeChoice();
    [["system", "System"], ["light", "Light"], ["dark", "Dark"]].forEach(function (pair) {
      const row = el("label", "bento-setting-row");
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "bento-theme-choice";
      input.value = pair[0];
      input.className = "bento-setting-row__cb";
      input.checked = current === pair[0];
      input.addEventListener("change", function () {
        if (input.checked) {
          setThemeChoice(pair[0]);
          // Mirror to server settings too (localStorage stays the pre-paint source of truth).
          patchSettings({ theme: pair[0] });
        }
      });
      row.appendChild(input);
      row.appendChild(el("span", "bento-setting-row__label", pair[1]));
      group.appendChild(row);
    });
    set.appendChild(group);
    return set;
  }

  function inboxBriefFieldset() {
    const set = el("fieldset", "bento-fieldset");
    set.appendChild(el("legend", null, "Inbox brief"));
    set.appendChild(el("p", "bento-field__hint",
      "The one-line “what needs you today” brief above All inboxes. When off for a device it's "
        + "never generated there."));
    const status = el("p", "bento-settings__status");
    status.setAttribute("aria-live", "polite");
    const p = briefPrefs();
    function save() {
      patchSettings({ inbox_brief: {
        show_desktop: p.desktop, show_phone: p.phone, collapsed: p.collapsed
      } }, status);
    }
    set.appendChild(settingCheckbox("Show on desktop", p.desktop, function (v) { p.desktop = v; save(); }));
    set.appendChild(settingCheckbox("Show on phone", p.phone, function (v) { p.phone = v; save(); }));
    set.appendChild(settingCheckbox("Collapsed by default", p.collapsed, function (v) {
      p.collapsed = v;
      delete uiState.briefExpanded; // fall back to the new default until the user toggles again
      persistUiState();
      save();
    }));
    set.appendChild(status);
    return set;
  }
  function shortcutsFieldset() {
    const set = el("fieldset", "bento-fieldset");
    set.appendChild(el("legend", null, "Keyboard & swipe"));
    const status = el("p", "bento-settings__status");
    status.setAttribute("aria-live", "polite");

    // Desktop keyboard shortcuts on/off (default on). Press ? in the app to see the list.
    set.appendChild(el("p", "bento-field__hint",
      "Gmail-style keyboard shortcuts on the desktop. Press ? in the list to see them all."));
    set.appendChild(settingCheckbox(
      "Keyboard shortcuts",
      !appSettings || appSettings.keyboard_shortcuts !== false,
      function (v) { patchSettings({ keyboard_shortcuts: v }, status); }
    ));

    // Phone swipe action per direction.
    const swipe = (appSettings && appSettings.swipe) || { left: "archive", right: "archive" };
    set.appendChild(el("p", "bento-field__hint",
      "On the phone, swipe a conversation to act on it."));
    function swipeSelect(dirLabel, dir) {
      const field = el("div", "bento-field");
      const label = el("label", null, "Swipe " + dirLabel);
      const selId = "set-swipe-" + dir;
      label.setAttribute("for", selId);
      field.appendChild(label);
      const ctl = el("span", "pf-v6-c-form-control");
      const sel = el("select");
      sel.id = selId;
      [["archive", "Archive"], ["moveto", "Move to"], ["trash", "Delete"], ["read", "Mark read"], ["none", "None"]]
        .forEach(function (pair) {
          const opt = el("option", null, pair[1]);
          opt.value = pair[0];
          sel.appendChild(opt);
        });
      sel.value = ["archive", "moveto", "trash", "read", "none"].indexOf(swipe[dir]) >= 0 ? swipe[dir] : "archive";
      sel.addEventListener("change", function () {
        swipe[dir] = sel.value;
        patchSettings({ swipe: { left: swipe.left, right: swipe.right } }, status);
      });
      ctl.appendChild(sel);
      field.appendChild(ctl);
      return field;
    }
    set.appendChild(swipeSelect("left", "left"));
    set.appendChild(swipeSelect("right", "right"));
    set.appendChild(status);
    return set;
  }

  let lastSettings = {}; // the settings object last rendered, for the per-account model-routing readout

  // Settings → Local cache: a size readout and a Clear button. The cache holds
  // real mail in plaintext in this browser profile, so the hint repeats the
  // "only a browser you own" rule from the design.
  function localCacheFieldset() {
    const set = el("fieldset", "bento-fieldset");
    set.appendChild(el("legend", null, "Local cache"));
    set.appendChild(el("p", "bento-field__hint",
      "Bento keeps recent conversations in this browser so they open instantly and update quietly. "
        + "The cache is stored unencrypted in this browser profile and holds your mail — open Bento "
        + "only in a browser you own."));
    const status = el("p", "bento-settings__status");
    status.setAttribute("aria-live", "polite");
    const readout = el("p", "bento-field__hint", "Measuring cache size…");
    set.appendChild(readout);
    function refreshSize() {
      if (!bentoCache) { readout.textContent = "Local cache is off in this browser."; return; }
      bentoCache.size().then(function (bytes) {
        if (bytes == null) { readout.textContent = "Storage size isn't available in this browser."; return; }
        // Human-readable size. The figure is origin-wide — it also counts the offline app
        // files — so it won't drop to zero after a clear; it reflects all of Bento's storage.
        let v = Number(bytes) || 0;
        const units = ["B", "KB", "MB", "GB"];
        let i = 0;
        while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
        const size = i === 0 ? v + " B" : v.toFixed(1) + " " + units[i];
        readout.textContent = "Bento is using about " + size + " of browser storage on this device.";
      });
    }
    refreshSize();
    const btn = el("button", "pf-v6-c-button pf-m-secondary");
    btn.type = "button";
    btn.disabled = !bentoCache;
    btn.appendChild(el("span", "pf-v6-c-button__text", "Clear local cache"));
    btn.addEventListener("click", function () {
      if (!bentoCache) return;
      btn.disabled = true;
      bentoCache.clear().then(function () {
        showSettingsStatus(status, "success", "Local cache cleared.");
        refreshSize();
        btn.disabled = false;
      });
    });
    set.appendChild(btn);
    set.appendChild(status);
    return set;
  }

  // Client-side paging and selection over the loaded threads. The list is fetched in one
  // go (up to the server limit) and paged locally; both are purely local per spec.
  const PAGE_SIZE = 50;
  let pageIndex = 0; // zero-based page of the current filtered list
  let filteredThreads = []; // last computed filter result (for paging + select-all)
  let pageThreads = []; // the slice shown on the current page
  const selectedIds = new Set(); // thread_ids ticked in the list (survives paging)

  // Label picker target + callback. The picker edits a set of messages (one for
  // the thread detail; the whole thread's messages for a list row).
  let pickerMessages = [];
  let pickerOnApplied = null;
  let pickerDirty = false; // whether anything was WRITTEN while the picker was open (drives undo/reload)
  let pickerMoveHandler = null; // set in "Move to" mode: picking ONE label applies it then archives
  let pickerAnchor = null; // the trigger element to anchor the dropdown under (null -> centred)
  // Deferred write (Gmail "Label as:"): nothing is applied until Apply. For each label id, its initial
  // tri-state across the targets ("on"/"off"/"some") and the user's desired state after toggles.
  let pickerInitialState = new Map();
  let pickerDesiredState = new Map();
  // Label-undo for the picker session: the messages' original label ids (to restore to), the label
  // ids added during the session (to remove on undo), and a name for the "Labeled 'X'" toast.
  let labelUndoSnapshot = null;
  let labelUndoAdded = new Set();
  let labelUndoName = "";

  const overlayStack = []; // [{ overlay, returnFocus }] — supports nesting

  const narrowMQ = window.matchMedia("(max-width: 47.99rem)");

  // The local cache + delta sync (cache.js). Null if the script failed to load;
  // every method is also a no-op when IndexedDB is unavailable, so call sites only
  // guard against it being wholly absent.
  const bentoCache = window.BentoCache || null;

  // --- Small helpers -------------------------------------------------------

  // Always set text via textContent here (never innerHTML) so every email-derived
  // string that flows through this helper is inert markup, not parsed HTML.
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text; // textContent = safe by default
    return node;
  }

  // --- Icons ---------------------------------------------------------------
  // One consistent, monochrome, inline-SVG icon set (Material Symbols-style, 24x24, currentColor),
  // used everywhere instead of emoji glyphs -- emoji rendered inconsistently and as missing-glyph
  // bars on Scott's phone. Each entry is an SVG path's `d`. svgIcon(name) returns an <svg> node.
  const ICON_PATHS = {
    archive: "M20.54 5.23l-1.39-1.68C18.88 3.21 18.47 3 18 3H6c-.47 0-.88.21-1.16.55L3.46 5.23C3.17 5.57 3 6.02 3 6.5V19c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V6.5c0-.48-.17-.93-.46-1.27zM12 17.5L6.5 12H10v-2h4v2h3.5L12 17.5zM5.12 5l.82-1h12l.93 1H5.12z",
    delete: "M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z",
    unread: "M20 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z",
    read: "M12 2C6.49 2 2 6.49 2 12s4.49 10 10 10 10-4.49 10-10S17.51 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z",
    snooze: "M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z",
    move: "M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z",
    label: "M17.63 5.84C17.27 5.33 16.67 5 16 5L5 5.01C3.9 5.01 3 5.9 3 7v10c0 1.1.9 1.99 2 1.99L16 19c.67 0 1.27-.33 1.63-.84L22 12l-4.37-6.16z",
    star: "M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z",
    starOutline: "M22 9.24l-7.19-.62L12 2 9.19 8.62 2 9.24l5.46 4.73L5.82 21 12 17.27 18.18 21l-1.63-7.03L22 9.24zM12 15.4l-3.76 2.27 1-4.28-3.32-2.88 4.38-.38L12 6.1l1.71 4.04 4.38.38-3.32 2.88 1 4.28L12 15.4z",
    reply: "M10 9V5l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z",
    replyAll: "M7 8V5l-7 7 7 7v-3l-4-4 4-4zm6 1V5l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z",
    forward: "M12 8V4l8 8-8 8v-4H4V8z",
    more: "M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z",
    spam: "M12 2L1 21h22L12 2zm1 16h-2v-2h2v2zm0-4h-2v-5h2v5z",
    tasks: "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z",
    print: "M19 8H5c-1.66 0-3 1.34-3 3v6h4v4h12v-4h4v-6c0-1.66-1.34-3-3-3zm-3 11H8v-5h8v5zm3-7c-.55 0-1-.45-1-1s.45-1 1-1 1 .45 1 1-.45 1-1 1zm-1-9H6v4h12V3z",
    openNew: "M19 19H5V5h7V3H5c-1.11 0-2 .9-2 2v14c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z",
    prev: "M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z",
    next: "M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z",
    react: "M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm3.5-9c.83 0 1.5-.67 1.5-1.5S16.33 8 15.5 8 14 8.67 14 9.5s.67 1.5 1.5 1.5zm-7 0c.83 0 1.5-.67 1.5-1.5S9.33 8 8.5 8 7 8.67 7 9.5 7.67 11 8.5 11zm3.5 6.5c2.33 0 4.31-1.46 5.11-3.5H6.89c.8 2.04 2.78 3.5 5.11 3.5z",
    edit: "M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a.9959.9959 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"
  };
  const SVG_NS = "http://www.w3.org/2000/svg";
  function svgIcon(name, extraClass) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "bento-svg" + (extraClass ? " " + extraClass : ""));
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", ICON_PATHS[name] || ICON_PATHS.more);
    path.setAttribute("fill", "currentColor");
    svg.appendChild(path);
    return svg;
  }

  // Parse an ISO-8601/RFC date string into a valid Date, or null if it can't be
  // parsed. Never throws.
  function parseDate(value) {
    if (value == null || value === "") return null;
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }

  // The raw string to show when nothing parses: prefer the server timestamp,
  // else the legacy field. Keeps us from ever printing "Invalid Date".
  function rawDate(timestamp, fallback) {
    if (timestamp != null && timestamp !== "") return String(timestamp);
    if (fallback != null && fallback !== "") return String(fallback);
    return "";
  }

  // LIST column (per thread row), Gmail-style: a time ("6:18 PM") when the date
  // is today, a short month+day ("Dec 23") within this calendar year, else a
  // numeric short date ("12/3/25"). Prefers the server `timestamp`, falling back
  // to the legacy date field; returns the raw string if neither parses.
  function formatListDate(timestamp, fallback) {
    const d = parseDate(timestamp) || parseDate(fallback);
    if (!d) return rawDate(timestamp, fallback);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) {
      return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    }
    if (d.getFullYear() === now.getFullYear()) {
      return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    }
    return d.toLocaleDateString(undefined, {
      year: "2-digit", month: "numeric", day: "numeric",
    });
  }

  // THREAD DETAIL (per message), full form: "Tue, Dec 23, 6:18 PM". Prefers the
  // server `timestamp`, falling back to the legacy date field; returns the raw
  // string if neither parses.
  function formatDetailDate(timestamp, fallback) {
    const d = parseDate(timestamp) || parseDate(fallback);
    if (!d) return rawDate(timestamp, fallback);
    return d.toLocaleString(undefined, {
      weekday: "short", month: "short", day: "numeric",
      hour: "numeric", minute: "2-digit",
    });
  }

  function getJSON(url, opts) {
    return fetch(url, Object.assign({ headers: { Accept: "application/json" } }, opts || {}))
      .then(function (resp) {
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        return resp.json();
      });
  }

  function postJSON(url, body) {
    return postJSON2("POST", url, body);
  }

  // POST/PATCH JSON and parse the JSON reply; throws on a non-2xx so callers can toast.
  function postJSON2(method, url, body) {
    return fetch(url, {
      method: method,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    }).then(function (resp) {
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      return resp.json();
    });
  }

  // --- Error alert ---------------------------------------------------------

  // Build a PatternFly inline alert node. `variant` is a pf modifier such as
  // "danger" or "success"; `role` is the ARIA role ("alert" vs "status"); the
  // icon is a check for success and a warning sign otherwise. `message` is
  // email-derived/arbitrary text, so it goes in via el(...) (textContent).
  function buildAlert(variant, role, message) {
    const alert = el("div", "pf-v6-c-alert pf-m-inline pf-m-" + variant);
    alert.setAttribute("role", role);
    const icon = el("div", "pf-v6-c-alert__icon");
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = variant === "success" ? "✓" : "⚠";
    alert.appendChild(icon);
    alert.appendChild(el("p", "pf-v6-c-alert__title", message));
    return alert;
  }

  function showError(message) {
    alertSection.textContent = "";
    alertSection.appendChild(buildAlert("danger", "alert", message));
    alertSection.hidden = false;
  }

  // A transient toast at the bottom of the screen, for action outcomes ("Archived 3
  // conversations") and rollback notices. `variant` is "success" or "danger".
  let toastTimer = null;
  function showToast(message, variant, action) {
    let host = document.getElementById("bento-toast");
    if (!host) {
      host = el("div", "bento-toast");
      host.id = "bento-toast";
      host.setAttribute("role", "status");
      host.setAttribute("aria-live", "polite");
      document.body.appendChild(host);
    }
    host.textContent = "";
    const alert = buildAlert(variant || "success", "status", message);
    // Optional action (e.g. Retry): a button inside the alert that runs onClick then hides.
    if (action && action.label) {
      const act = el("div", "pf-v6-c-alert__action-group");
      const btn = el("button", "pf-v6-c-button pf-m-link pf-m-inline");
      btn.type = "button";
      btn.appendChild(el("span", "pf-v6-c-button__text", action.label));
      btn.addEventListener("click", function () {
        host.classList.remove("is-shown");
        if (typeof action.onClick === "function") action.onClick();
      });
      act.appendChild(btn);
      alert.appendChild(act);
    }
    host.appendChild(alert);
    host.classList.add("is-shown");
    if (toastTimer) clearTimeout(toastTimer);
    // An actionable toast lingers longer so Scott can hit Retry.
    toastTimer = setTimeout(function () { host.classList.remove("is-shown"); },
      action ? 9000 : 3500);
  }

  // --- Thread actions (archive / delete / read / unread / star) -------------
  //
  // An action is applied to Bento at once (optimistic, mirrored locally for an instant
  // reaction), then POSTed; the server queues it for the extension to mirror in Gmail and
  // rolls Bento back if Gmail refuses. We learn of a rollback by polling /api/actions/failures.

  // The highest failure id we've already toasted, so the poll only surfaces new ones. Seeded
  // at init from the server's current max action id (nothing to catch up on at load).
  let actionFailureSince = 0;

  function isInboxView() {
    return (
      selection.kind === "allinboxes" ||
      (selection.kind === "folder" && selection.folder === "inbox")
    );
  }

  // Mirror an applied action in the loaded threads so the list reacts before the server replies.
  function applyActionLocally(verb, ids) {
    const set = new Set(ids);
    if (verb === "archive" || verb === "trash") {
      // Archive drops it from the inbox views; trash drops it from every view but Trash.
      const inTrashView = selection.kind === "folder" && selection.folder === "trash";
      const removeFromView = verb === "trash" ? !inTrashView : isInboxView();
      if (removeFromView) {
        allThreads = allThreads.filter(function (t) { return !set.has(t.thread_id); });
      }
    } else if (verb === "read" || verb === "unread") {
      allThreads.forEach(function (t) {
        if (set.has(t.thread_id)) t.unread = verb === "unread";
      });
    } else if (verb === "star" || verb === "unstar") {
      allThreads.forEach(function (t) {
        if (set.has(t.thread_id)) t.starred = verb === "star";
      });
    }
  }

  function actionToast(verb, n) {
    const noun = n === 1 ? "conversation" : "conversations";
    const label = {
      archive: "Archived", trash: "Moved to Trash", read: "Marked read",
      unread: "Marked unread", star: "Starred", unstar: "Unstarred",
    }[verb] || "Done";
    return label + " " + n + " " + noun;
  }

  // ---- Undoable, hold-then-commit actions (Gmail's undo toast) ----------------
  //
  // An action is applied to the list IMMEDIATELY (optimistic — the row leaves at once) but the server
  // call is HELD for UNDO_WINDOW_MS behind an "… · Undo" toast. Undo within the window cancels it, so
  // nothing ever reaches Bento or Gmail. Otherwise it commits. A held action is flushed (committed)
  // when a second action starts and when the app is hidden/closed (pagehide / visibilitychange), via
  // sendBeacon/keepalive, so closing the phone within the window never silently drops an archive.
  const UNDO_WINDOW_MS = 8000;
  let pendingAction = null; // { verb, threadIds, snapshot, timer }

  function hideToast() {
    const h = document.getElementById("bento-toast");
    if (h) h.classList.remove("is-shown");
  }

  // Snapshot enough of the list to restore it if the action is undone: the thread order (so removed
  // rows come back in place) and each affected thread's unread/starred flags (for read/star undo).
  function captureActionSnapshot(ids) {
    const set = new Set(ids);
    const affected = allThreads.filter(function (t) { return set.has(t.thread_id); });
    return {
      all: allThreads.slice(),
      states: affected.map(function (t) {
        return { t: t, unread: t.unread, starred: t.starred };
      }),
    };
  }

  // Send the held action to the server. ``useBeacon`` (page hiding/closing) uses sendBeacon or a
  // keepalive fetch so the POST survives the page going away. Clears the pending slot either way.
  function commitPendingAction(useBeacon) {
    if (!pendingAction) return;
    const p = pendingAction;
    pendingAction = null;
    if (p.timer) clearTimeout(p.timer);
    const body = JSON.stringify({ action: p.verb, thread_ids: p.threadIds });
    if (useBeacon && typeof navigator !== "undefined" && navigator.sendBeacon) {
      try {
        // sendBeacon returns false when the agent refused to queue it (payload/queue limits);
        // only return on a true queue, otherwise fall through to the keepalive fetch so the
        // action is never silently dropped as the page goes away.
        if (navigator.sendBeacon("/api/actions", new Blob([body], { type: "application/json" }))) {
          return;
        }
      } catch (e) { console.warn("Bento: sendBeacon failed, using keepalive fetch", e); }
    }
    const wanted = p.threadIds.length;
    fetch("/api/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body,
      keepalive: !!useBeacon,
    }).then(function (resp) {
      // The page is going away on the beacon path; nothing can react to the result, so don't try.
      if (useBeacon) return null;
      // fetch only rejects on a network failure, not on a 4xx/5xx — check the status ourselves so a
      // refused POST is never swallowed as success.
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      return resp.json();
    }).then(function (data) {
      if (!data) return;
      // The server applies each thread it can locate and returns how many it actually recorded. A
      // thread it could not (e.g. re-keyed by a sync between the optimistic removal and this commit)
      // is silently absent from the count, so the delete never reached the server for it. Treat a
      // short count as a failure: warn and reload so the mail comes back rather than staying gone.
      const applied = typeof data.applied === "number" ? data.applied : 0;
      if (applied < wanted) {
        showToast("Couldn't apply that action — restored.", "danger");
        loadThreads();
      }
    }).catch(function (err) {
      console.warn("Bento: applying action failed", err);
      if (!useBeacon) { showToast("Couldn't apply that action.", "danger"); loadThreads(); }
    });
  }

  // Cancel the held action and put the list back exactly as it was.
  function undoPendingAction() {
    if (!pendingAction) return;
    const p = pendingAction;
    pendingAction = null;
    if (p.timer) clearTimeout(p.timer);
    allThreads = p.snapshot.all;
    p.snapshot.states.forEach(function (s) { s.t.unread = s.unread; s.t.starred = s.starred; });
    applyCurrentView();
    hideToast();
    // Composite action (Move to): also revert the label that was applied before the archive.
    if (p.onUndoExtra) p.onUndoExtra();
  }

  // ``opts`` lets a composite action (Move to = label + archive) override the toast text and add an
  // extra undo step (reverting the label) that runs alongside the archive's own snapshot restore.
  function doThreadAction(action, threadIds, value, opts) {
    if (!threadIds || !threadIds.length) return;
    opts = opts || {};
    // The star button passes the desired state; the server wants an explicit verb.
    const verb = action === "star" ? (value ? "star" : "unstar") : action;
    // Flush any previously-held action before starting a new one — never drop it.
    commitPendingAction(false);

    const ids = threadIds.slice();
    const snapshot = captureActionSnapshot(ids);
    applyActionLocally(verb, ids);
    selectedIds.clear();
    applyCurrentView();

    const timer = setTimeout(function () {
      commitPendingAction(false);
      hideToast();
    }, UNDO_WINDOW_MS);
    pendingAction = {
      verb: verb, threadIds: ids, snapshot: snapshot, timer: timer,
      onUndoExtra: opts.onUndoExtra || null,
    };
    // "Archived N conversations · Undo" — the toast lingers through the undo window.
    showToast(opts.toastText || actionToast(verb, ids.length), "success",
      { label: "Undo", onClick: undoPendingAction });
  }

  // ---- Keyboard shortcuts (Gmail's set; on by default) ------------------------
  //
  // The pure key→intent mapping lives in keymap.js (BentoKeymap, unit-tested). This adds the DOM
  // glue: a row cursor (j/k), suppression while typing, the g-prefix, and a help overlay. A setting
  // (Settings → Appearance) turns the whole thing off.
  let cursorIndex = -1; // highlighted row index into pageThreads (-1 = none)
  let pendingG = false; // armed briefly after a bare "g" (for g-then-i / g-then-a)
  let gTimer = null;

  function shortcutsEnabled() {
    return !appSettings || appSettings.keyboard_shortcuts !== false; // default on
  }
  function listRowEls() { return inboxRoot.querySelectorAll("li.bento-thread"); }
  function cursorThread() {
    return cursorIndex >= 0 && cursorIndex < pageThreads.length ? pageThreads[cursorIndex] : null;
  }
  // Re-apply the cursor highlight after a re-render, clamping it to the rows that now exist.
  function reapplyCursor() {
    const rows = listRowEls();
    if (cursorIndex >= rows.length) cursorIndex = rows.length - 1;
    rows.forEach(function (r, i) { r.classList.toggle("is-cursor", i === cursorIndex); });
  }
  function setCursor(i) {
    const rows = listRowEls();
    if (!rows.length) { cursorIndex = -1; return; }
    cursorIndex = Math.max(0, Math.min(i, rows.length - 1));
    rows.forEach(function (r, k) { r.classList.toggle("is-cursor", k === cursorIndex); });
    const row = rows[cursorIndex];
    if (row && row.scrollIntoView) row.scrollIntoView({ block: "nearest" });
  }
  function moveCursor(delta) { setCursor(cursorIndex < 0 ? 0 : cursorIndex + delta); }

  // Whether the shortcut's target (the open thread, else the cursor row) is a chat conversation
  // (Slack or Messages). Slack has no Reply all / Forward (a/f) equivalent, so those stay no-ops on
  // any chat thread; Reply and Delete go by capability (targetCanSend / the server), not this.
  function targetIsChat() {
    const th = currentThread || cursorThread();
    return !!(th && (bentoIsChatSource(th.source) || (th.chip != null && th.chip !== "")));
  }

  // Whether Bento can send into the shortcut's target: Gmail and Slack yes, a read-only text no.
  function targetCanSend() {
    const th = currentThread || cursorThread();
    return !!th && bentoSourceCanSend(th.source);
  }

  // The threads a shortcut acts on: the open thread, else the ticked set, else the cursor row.
  function shortcutTargets() {
    if (currentThread) return [currentThread.thread_id];
    if (selectedIds.size) return Array.from(selectedIds);
    const t = cursorThread();
    return t ? [t.thread_id] : [];
  }

  function toggleShortcutHelp() {
    const existing = document.getElementById("bento-shortcut-help");
    if (existing) { existing.remove(); return; }
    const overlay = el("div", "bento-shortcut-help");
    overlay.id = "bento-shortcut-help";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-label", "Keyboard shortcuts");
    const panel = el("div", "bento-shortcut-help__panel");
    panel.appendChild(el("h2", "bento-shortcut-help__title", "Keyboard shortcuts"));
    const dl = el("dl", "bento-shortcut-help__list");
    (window.BentoKeymap.HELP || []).forEach(function (pair) {
      const row = el("div", "bento-shortcut-help__row");
      row.appendChild(el("dt", null, pair[0]));
      row.appendChild(el("dd", null, pair[1]));
      dl.appendChild(row);
    });
    panel.appendChild(dl);
    const close = el("button", "pf-v6-c-button pf-m-primary");
    close.type = "button";
    close.appendChild(el("span", "pf-v6-c-button__text", "Close"));
    close.addEventListener("click", function () { overlay.remove(); });
    panel.appendChild(close);
    overlay.appendChild(panel);
    overlay.addEventListener("click", function (e) { if (e.target === overlay) overlay.remove(); });
    document.body.appendChild(overlay);
  }

  function onShortcutKey(e) {
    if (!shortcutsEnabled()) return;
    const helpOpen = document.getElementById("bento-shortcut-help");
    if (helpOpen) { if (e.key === "Escape") { e.preventDefault(); helpOpen.remove(); } return; }
    // A modal (settings, account detail, editor, label picker) owns the keyboard while open; the
    // thread detail is NOT a modal here — its own shortcuts (u/e/r/…) stay live.
    if (!settingsView.hidden || !accountDetailView.hidden || !editorView.hidden
        || !labelPickerView.hidden || !draftsView.hidden) return;
    const t = e.target;
    // Never hijack typing (search box, editor, any input/contenteditable).
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT"
        || t.isContentEditable)) return;
    const intent = window.BentoKeymap.keyToAction(e, { pendingG: pendingG });
    if (!intent) return;
    if (pendingG && intent.type !== "startG") { pendingG = false; if (gTimer) clearTimeout(gTimer); }
    const inDetail = !!currentThread;
    switch (intent.type) {
      case "startG":
        pendingG = true;
        if (gTimer) clearTimeout(gTimer);
        gTimer = setTimeout(function () { pendingG = false; }, 1200);
        e.preventDefault();
        break;
      case "cancelG":
        break;
      case "goto":
        e.preventDefault();
        if (intent.where === "inbox") selectAllInboxes();
        else if (nav.accounts && nav.accounts[0]) selectFolder(nav.accounts[0].address, "allmail");
        break;
      case "help":
        e.preventDefault();
        toggleShortcutHelp();
        break;
      case "search":
        e.preventDefault();
        searchInput.focus();
        break;
      case "cursor":
        if (!inDetail) { e.preventDefault(); moveCursor(intent.delta); }
        break;
      case "open":
        if (!inDetail) {
          // Don't steal Enter from a focused button/link.
          if (e.key === "Enter" && t && (t.tagName === "BUTTON" || t.tagName === "A"
              || t.getAttribute("role") === "button")) break;
          const th = cursorThread();
          if (th) { e.preventDefault(); openThread(th.thread_id); }
        }
        break;
      case "back":
        if (inDetail) { e.preventDefault(); exitThread(); }
        break;
      case "action": {
        const ids = shortcutTargets();
        if (!ids.length) break;
        e.preventDefault();
        if (intent.verb === "star") {
          const th = currentThread || cursorThread();
          doThreadAction("star", ids, th ? !th.starred : true);
        } else {
          doThreadAction(intent.verb, ids);
          if (inDetail && (intent.verb === "archive" || intent.verb === "trash")) {
            exitThread();
          }
        }
        break;
      }
      case "compose": {
        e.preventDefault();
        if (intent.kind === "compose") { openEditor("compose", ""); break; }
        // Reply (r) goes where the source can send (Gmail, Slack); a read-only text takes none.
        // Reply all / Forward (a/f) are email-only, so they stay no-ops on any chat thread.
        if (!targetCanSend()) break;
        if (targetIsChat() && intent.kind !== "reply") break;
        const th = currentThread || cursorThread();
        if (th) openEditor(intent.kind, th.thread_id);
        break;
      }
      case "label": {
        const th = currentThread || cursorThread();
        if (th) { e.preventDefault(); openLabelPickerForThreadRow(th); }
        break;
      }
      case "move": {
        const ids = shortcutTargets();
        if (ids.length) { e.preventDefault(); doMoveTo(ids); }
        break;
      }
      case "select":
        if (!inDetail) {
          const th = cursorThread();
          if (th) {
            e.preventDefault();
            if (selectedIds.has(th.thread_id)) selectedIds.delete(th.thread_id);
            else selectedIds.add(th.thread_id);
            applyCurrentView();
          }
        }
        break;
    }
  }
  document.addEventListener("keydown", onShortcutKey);

  // Seed the failure cursor so the poll only ever reports rollbacks that happen after load.
  async function seedActionFailures() {
    try {
      const res = await getJSON("/api/actions/failures");
      actionFailureSince = (res && res.max_id) || 0;
    } catch (err) { console.warn("Bento: seeding action failures failed", err); }
  }

  // Poll for actions Gmail refused (server already rolled Bento back); toast and refresh.
  async function pollActionFailures() {
    try {
      const res = await getJSON("/api/actions/failures?since=" + actionFailureSince);
      if (res && res.max_id) actionFailureSince = res.max_id;
      const failures = (res && res.failures) || [];
      if (failures.length) {
        const n = failures.length;
        showToast(
          "Gmail refused " + n + " " + (n === 1 ? "action" : "actions") + " — restored.",
          "danger"
        );
        loadThreads();
      }
    } catch (err) { console.warn("Bento: action-failure poll failed", err); }
  }

  // Send failures: the extension couldn't deliver a queued draft (back to 'draft' with a reason).
  let sendFailureCursor = "";
  async function seedSendFailures() {
    try {
      const res = await getJSON("/api/sends/failures");
      sendFailureCursor = (res && res.cursor) || "";
    } catch (err) { console.warn("Bento: seeding send failures failed", err); }
  }
  async function pollSendFailures() {
    try {
      const res = await getJSON("/api/sends/failures?since=" + encodeURIComponent(sendFailureCursor));
      if (res && res.cursor) sendFailureCursor = res.cursor;
      const failures = (res && res.failures) || [];
      failures.forEach(function (d) {
        showToast("Couldn't send: " + (d.result || "unknown error"), "danger", {
          label: "Retry",
          onClick: function () { openDraftById(d.id); },
        });
      });
    } catch (err) { console.warn("Bento: send-failure poll failed", err); }
  }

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

  // --- Left pane: All inboxes + per-account sections -----------------------

  // A count pill, or null when the count is 0 — Gmail shows no "0" pills (Starred/Sent/Drafts/Spam/
  // Trash and an empty inbox read as "nothing here", not a literal 0). Callers append only non-null.
  function countBadge(count, noun) {
    const n = Number(count) || 0;
    if (n === 0) return null;
    const badge = el("span", "pf-v6-c-badge pf-m-read bento-folder__count", String(n));
    badge.setAttribute("aria-label", n + " " + (noun || "items"));
    return badge;
  }

  // The "All inboxes" row at the very top: the union of every enabled account's inbox.
  // Whether the unified LABELS section under All inboxes is collapsed. Persisted so it survives reloads.
  // Unlike the per-account sections there is no chevron: a second tap on the (already-current) All
  // inboxes row toggles it.
  function allInboxesLabelsCollapsed() {
    try { return localStorage.getItem("bento-allinboxes-labels-collapsed") === "1"; }
    catch (e) { console.warn("Bento: reading labels-collapsed pref failed", e); return false; }
  }
  function setAllInboxesLabelsCollapsed(collapsed) {
    try { localStorage.setItem("bento-allinboxes-labels-collapsed", collapsed ? "1" : "0"); }
    catch (e) { void e; }
  }

  function allInboxesNavItem() {
    const info = nav.all_inboxes || { label: "All inboxes", count: 0 };
    const item = el("li", "pf-v6-c-nav__item");
    item.setAttribute("role", "listitem");
    const link = el("button", "pf-v6-c-nav__link bento-allinboxes");
    link.type = "button";
    const current = !searchMode && selection.kind === "allinboxes";
    if (current) {
      link.classList.add("pf-m-current");
      link.setAttribute("aria-current", "page");
    }
    link.appendChild(el("span", "bento-folder__label", info.label || "All inboxes"));
    const aiBadge = countBadge(info.count, "threads");
    if (aiBadge) link.appendChild(aiBadge);
    link.addEventListener("click", function () {
      // First tap selects All inboxes; a second tap on the already-current row toggles its LABELS
      // section (no chevron, Gmail-ish). The state persists in localStorage. Read the selection live
      // (not the captured flag): selectAllInboxes doesn't rebuild the sidebar, so a stale capture would
      // never see the row become current.
      if (!searchMode && selection.kind === "allinboxes") {
        setAllInboxesLabelsCollapsed(!allInboxesLabelsCollapsed());
        renderSidebar();
      } else {
        selectAllInboxes();
      }
    });
    item.appendChild(link);
    return item;
  }

  // One account's folder row. Only Inbox and All Mail are backed; the rest render greyed
  // and inert, like Gmail showing an empty Starred/Sent/Trash.
  function accountFolderItem(account, f) {
    // Every folder opens, empty or not (an empty Spam is just empty). An empty system folder is
    // drawn muted so the full ones stand out.
    const empty = f.id !== "inbox" && f.id !== "allmail" && !(Number(f.count) || 0);
    const item = el("li", "pf-v6-c-nav__item");
    item.setAttribute("role", "listitem");
    const link = el("button", "pf-v6-c-nav__link");
    link.type = "button";
    if (empty) link.classList.add("bento-folder--empty");
    const isCurrent =
      !searchMode &&
      selection.kind === "folder" &&
      selection.account === account.address &&
      selection.folder === f.id;
    if (isCurrent) {
      link.classList.add("pf-m-current");
      link.setAttribute("aria-current", "page");
    }
    link.appendChild(el("span", "bento-folder__label", f.label || f.id));
    const fBadge = countBadge(f.count, "threads");
    if (fBadge) link.appendChild(fBadge);
    link.addEventListener("click", function () {
      selectFolder(account.address, f.id);
    });
    item.appendChild(link);
    return item;
  }

  // Build the label forest (roots + nested children) from one account's flat label list.
  function buildLabelTree(labelList) {
    const nodes = new Map();
    labelList.forEach(function (l) { nodes.set(l.id, { label: l, children: [] }); });
    const roots = [];
    nodes.forEach(function (node) {
      const pid = node.label.parent_id;
      if (pid != null && nodes.has(pid)) nodes.get(pid).children.push(node);
      else roots.push(node);
    });
    const byName = function (a, b) {
      return String(a.label.name || a.label.path || "")
        .localeCompare(String(b.label.name || b.label.path || ""));
    };
    (function sortRec(arr) {
      arr.sort(byName);
      arr.forEach(function (n) { sortRec(n.children); });
    })(roots);
    // Pin Scott's four action labels to the top, in his triage order, the way Gmail keeps them
    // above the rest. Everything else stays alphabetical below. Matched by path (fallback name).
    const pinIndex = function (node) {
      const key = (node.label.path || node.label.name || "");
      return ACTION_LABEL_ORDER.indexOf(key);
    };
    roots.sort(function (a, b) {
      const ia = pinIndex(a);
      const ib = pinIndex(b);
      if (ia !== -1 || ib !== -1) {
        if (ia === -1) return 1;
        if (ib === -1) return -1;
        return ia - ib;
      }
      return byName(a, b);
    });
    return roots;
  }

  // Prune a label forest to a case-insensitive substring query against each node's FULL path
  // ("jpmc" matches "organizations/Customers/JPMC"). A node is kept if it matches OR has a kept
  // descendant, so a matched child's ancestors stay for context. Empty query returns the forest as-is.
  function filterLabelForest(roots, query) {
    const q = (query || "").trim().toLowerCase();
    if (!q) return roots;
    function filterNode(node) {
      const path = String(node.label.path || node.label.name || "").toLowerCase();
      const kids = [];
      (node.children || []).forEach(function (c) {
        const fc = filterNode(c);
        if (fc) kids.push(fc);
      });
      if (path.indexOf(q) !== -1 || kids.length) {
        return { label: node.label, children: kids };
      }
      return null;
    }
    const out = [];
    (roots || []).forEach(function (r) {
      const f = filterNode(r);
      if (f) out.push(f);
    });
    return out;
  }

  // Render one label node (and its children) under an account. ``filtering`` forces every branch open
  // so filtered matches are visible without the user expanding each ancestor.
  function labelNavItem(account, node, level, filtering) {
    const label = node.label;
    const hasChildren = node.children.length > 0;
    const expanded = hasChildren && (filtering || expandedLabels.has(label.id));

    const item = el("li", "pf-v6-c-nav__item bento-label-item");
    item.setAttribute("role", "listitem");

    const rowWrap = el("div", "bento-label-row");
    // Indent by depth. The multiplier is an integer we control — never a
    // label-derived value — so writing it into an inline style is safe.
    rowWrap.style.paddingInlineStart = 0.75 + level * 0.75 + "rem";

    if (hasChildren) {
      const toggle = el("button", "bento-label-toggle");
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.setAttribute(
        "aria-label",
        (expanded ? "Collapse " : "Expand ") + (label.name || "label")
      );
      const icon = el("span", "bento-label-toggle__icon", "▸");
      icon.setAttribute("aria-hidden", "true");
      toggle.appendChild(icon);
      toggle.addEventListener("click", function (e) {
        e.stopPropagation();
        if (expandedLabels.has(label.id)) expandedLabels.delete(label.id);
        else expandedLabels.add(label.id);
        syncExpandState();
        renderSidebar();
      });
      rowWrap.appendChild(toggle);
    } else {
      const spacer = el("span", "bento-label-spacer");
      spacer.setAttribute("aria-hidden", "true");
      rowWrap.appendChild(spacer);
    }

    const link = el("button", "pf-v6-c-nav__link");
    link.type = "button";
    const isCurrent =
      !searchMode &&
      selection.kind === "label" &&
      selection.account === account.address &&
      selection.id === label.id;
    if (isCurrent) {
      link.classList.add("pf-m-current");
      link.setAttribute("aria-current", "page");
    }
    link.appendChild(el("span", "bento-folder__label", label.name || label.path || "(label)"));
    const lBadge = countBadge(label.count, "threads");
    if (lBadge) link.appendChild(lBadge);
    link.addEventListener("click", function () {
      selectLabel(account.address, label.id, label.path);
    });
    rowWrap.appendChild(link);

    item.appendChild(rowWrap);

    if (hasChildren) {
      const subnav = el("ul", "pf-v6-c-nav__list bento-subnav");
      subnav.setAttribute("role", "list");
      subnav.hidden = !expanded;
      node.children.forEach(function (child) {
        subnav.appendChild(labelNavItem(account, child, level + 1, filtering));
      });
      item.appendChild(subnav);
    }

    return item;
  }

  // One collapsible account section: a header (colour dot + name), then the account's folders
  // and its own label/channel tree.
  function accountSection(account) {
    // While a label filter is active, show the account's label tree pruned to matches and force the
    // account open only when it HAS a match (so unrelated accounts collapse out of the way).
    const filtering = !!navLabelFilter;
    const labelForest = filtering
      ? filterLabelForest(buildLabelTree(account.labels || []), navLabelFilter)
      : buildLabelTree(account.labels || []);
    const open = filtering ? labelForest.length > 0 : expandedAccounts.has(account.address);
    const item = el("li", "pf-v6-c-nav__item bento-account");
    item.setAttribute("role", "listitem");

    const header = el("button", "bento-account__header");
    header.type = "button";
    header.setAttribute("aria-expanded", String(open));
    const caret = el("span", "bento-account__caret", open ? "▾" : "▸");
    caret.setAttribute("aria-hidden", "true");
    header.appendChild(caret);
    const dot = el("span", "bento-account__dot");
    dot.style.backgroundColor = accountColor(account.address);
    header.appendChild(dot);
    header.appendChild(
      el("span", "bento-account__name", account.display_name || account.address)
    );
    // Unread conversation count for this account (Gmail-style), omitted at zero.
    const unreadN = Number(account.unread) || 0;
    if (unreadN > 0) {
      const count = el("span", "bento-account__count", String(unreadN));
      count.setAttribute("aria-label", unreadN + " unread");
      header.appendChild(count);
    }
    header.addEventListener("click", function () {
      if (expandedAccounts.has(account.address)) expandedAccounts.delete(account.address);
      else expandedAccounts.add(account.address);
      syncExpandState();
      renderSidebar();
    });
    item.appendChild(header);

    if (open) {
      const sub = el("ul", "pf-v6-c-nav__list bento-account__body");
      sub.setAttribute("role", "list");
      // Folders are hidden while filtering labels — the filter is about finding a label, not a folder.
      if (!filtering) {
        (account.folders || []).forEach(function (f) {
          sub.appendChild(accountFolderItem(account, f));
        });
      }
      if (labelForest.length) {
        const heading = el("li", "bento-nav__heading", "Labels");
        heading.setAttribute("role", "presentation");
        sub.appendChild(heading);
        labelForest.forEach(function (root) {
          sub.appendChild(labelNavItem(account, root, 0, filtering));
        });
      } else if (account.kind === "gmail" && !filtering) {
        const hint = el("li", "bento-nav__hint", "Open a label in Gmail to sync it");
        hint.setAttribute("role", "presentation");
        sub.appendChild(hint);
      }
      item.appendChild(sub);
    }
    return item;
  }

  // The unified LABELS section directly under All inboxes: every label in use by any account, merged
  // by path. Opening one shows that label's conversations across all accounts. The label-filter box
  // prunes it like the per-account trees. Rendered with a pseudo-account whose address is "" so a
  // click selects the label un-scoped (selection.account "" -> server unions every account).
  function unifiedLabelsSection() {
    const labels = (nav.all_inboxes && nav.all_inboxes.labels) || [];
    if (!labels.length) return null;
    const filtering = !!navLabelFilter;
    const forest = filtering
      ? filterLabelForest(buildLabelTree(labels), navLabelFilter)
      : buildLabelTree(labels);
    if (!forest.length) return null;
    const frag = document.createDocumentFragment();
    const heading = el("li", "bento-nav__heading", "Labels");
    heading.setAttribute("role", "presentation");
    frag.appendChild(heading);
    const allAccount = { address: "" };
    forest.forEach(function (root) {
      frag.appendChild(labelNavItem(allAccount, root, 0, filtering));
    });
    return frag;
  }

  async function loadDrafts() {
    try {
      const res = await getJSON("/api/drafts");
      draftsNeeding = (res && res.drafts) || [];
    } catch (err) {
      // Server unreachable: no Drafts row until the next refresh, like the folders on the same failure.
      draftsNeeding = [];
      console.warn("Bento: /api/drafts unavailable:", err);
    }
    renderSidebar();
    if (!draftsView.hidden) renderDraftsList();
  }

  // Why a draft is listed, in Scott's words.
  function draftStateText(d) {
    if (d.state === "sending") return "Sending now…";
    if (d.state === "queued") return "Waiting to send" + (d.result ? ": " + d.result : "");
    if (d.result) return "Not sent: " + d.result;
    return "Not sent yet";
  }

  function renderDraftsList() {
    draftsListEl.textContent = "";
    if (!draftsNeeding.length) {
      draftsListEl.appendChild(el("li", "bento-field__hint", "No drafts need you."));
      return;
    }
    draftsNeeding.forEach(function (d) {
      const li = el("li", "bento-draft");
      const open = el("button", "bento-draft__open");
      open.type = "button";
      const who = d.source === "messages" ? "Message" : d.source === "slack" ? "Slack reply"
        : (d.to ? "To " + d.to : "No recipient");
      open.appendChild(el("div", "bento-draft__head", d.subject || "(no subject)"));
      open.appendChild(el("div", "bento-draft__meta", who + " · from " + d.account));
      const failed = d.state === "draft" && !!d.result;
      open.appendChild(el("div", "bento-draft__state" + (failed ? " bento-draft__state--failed" : ""),
        draftStateText(d)));
      open.disabled = d.state !== "draft";
      open.addEventListener("click", function () {
        closeOverlay(draftsView);
        openDraftById(d.id);
      });
      li.appendChild(open);
      const actions = el("div", "bento-draft__actions");
      if (d.state === "queued") {
        actions.appendChild(draftButton("Stop sending", function () {
          return postJSON("/api/drafts/" + d.id + "/unqueue", {});
        }));
      } else if (d.state === "draft") {
        actions.appendChild(draftButton("Discard", function () {
          return fetch("/api/drafts/" + d.id, { method: "DELETE" });
        }));
      }
      li.appendChild(actions);
      draftsListEl.appendChild(li);
    });
  }

  function draftButton(label, act) {
    const btn = el("button", "pf-v6-c-button pf-m-link pf-m-inline", label);
    btn.type = "button";
    btn.addEventListener("click", function () {
      btn.disabled = true;
      Promise.resolve(act()).then(loadDrafts, function (err) {
        console.warn("Bento: draft " + label + " failed", err);
        btn.disabled = false;
        showToast("Couldn't do that.", "danger");
      });
    });
    return btn;
  }

  function openDraftsView() {
    renderDraftsList();
    openOverlay(draftsView, draftsPanel);
    loadDrafts();
  }

  function renderSidebar() {
    folderList.textContent = "";
    folderList.appendChild(allInboxesNavItem());
    // Archived, Spam and Trash across every account and platform, right under All inboxes.
    [["archived", "Archived"], ["spam", "Spam"], ["trash", "Trash"]].forEach(function (pair) {
      const item = el("li", "pf-v6-c-nav__item");
      item.setAttribute("role", "listitem");
      const link = el("button", "pf-v6-c-nav__link");
      link.type = "button";
      if (!searchMode && selection.kind === "folder" && selection.account === "" && selection.folder === pair[0]) {
        link.classList.add("pf-m-current");
        link.setAttribute("aria-current", "page");
      }
      link.appendChild(el("span", "bento-folder__label", pair[1]));
      link.addEventListener("click", function () { selectFolder("", pair[0]); });
      item.appendChild(link);
      folderList.appendChild(item);
    });
    // The Drafts row, only while a draft needs Scott; it opens the Drafts panel.
    if (draftsNeeding.length) {
      const item = el("li", "pf-v6-c-nav__item");
      item.setAttribute("role", "listitem");
      const link = el("button", "pf-v6-c-nav__link");
      link.type = "button";
      link.appendChild(el("span", "bento-folder__label", "Drafts"));
      link.appendChild(countBadge(draftsNeeding.length, "drafts"));
      link.addEventListener("click", openDraftsView);
      item.appendChild(link);
      folderList.appendChild(item);
    }
    // Hide the unified LABELS section when collapsed -- unless a label filter is active, so filtering
    // still reveals matches.
    const unified = (allInboxesLabelsCollapsed() && !navLabelFilter)
      ? null
      : unifiedLabelsSection();
    if (unified) folderList.appendChild(unified);
    (nav.accounts || []).forEach(function (account) {
      folderList.appendChild(accountSection(account));
    });
  }

  async function loadFolders() {
    loadDrafts(); // the Drafts row rides along with every sidebar refresh
    try {
      const payload = await getJSON("/api/folders");
      nav = {
        all_inboxes: (payload && payload.all_inboxes) || nav.all_inboxes,
        accounts: (payload && payload.accounts) || [],
      };
    } catch (err) {
      nav = {
        all_inboxes: { id: "allinboxes", label: "All inboxes", count: 0 },
        accounts: [],
      };
      console.warn("Bento: /api/folders unavailable:", err);
    }
    // Per-account default reading tab, for picking the initial tab when a thread opens. Best-effort:
    // if /api/accounts is unavailable, accountDefaultTab falls back by account kind.
    try {
      const acctPayload = await getJSON("/api/accounts");
      accountTabs = {};
      accountAi = {};
      ((acctPayload && acctPayload.accounts) || []).forEach(function (a) {
        if (!a || !a.address) return;
        accountTabs[a.address] = a.default_tab || "";
        // Per-account AI routing: provider (server-classified, fail-closed) and whether its provider
        // key is present. Falls back to the client allowlist mirror when the server omits provider.
        accountAi[a.address] = {
          provider: a.provider || providerForAddress(a.address),
          keyPresent: a.openrouter_key_present === true,
        };
      });
    } catch (acctErr) {
      void acctErr;
    }
    // Rebuild the id->label map from every account's labels, for titles.
    labelsById.clear();
    (nav.accounts || []).forEach(function (a) {
      (a.labels || []).forEach(function (l) {
        if (l && l.id != null) labelsById.set(l.id, l);
      });
    });
    // Expand state: restore from localStorage (per device) if the user has set it; otherwise the
    // first-ever default opens every account + nested group, then persists that. navInitialized is
    // per-session, so each reload re-seeds from the stored state (read before the sidebar renders).
    if (!navInitialized) {
      const storedAccts = uiState.expandedAccounts;
      const storedPaths = uiState.expandedLabelPaths;
      const hasStored = Array.isArray(storedAccts) || Array.isArray(storedPaths);
      if (hasStored) {
        (storedAccts || []).forEach(function (a) { expandedAccounts.add(a); });
        (nav.accounts || []).forEach(function (a) {
          (a.labels || []).forEach(function (l) {
            if (l && l.path && (storedPaths || []).indexOf(l.path) !== -1) expandedLabels.add(l.id);
          });
        });
      } else {
        (nav.accounts || []).forEach(function (a) {
          expandedAccounts.add(a.address);
          // Pre-collect the set of parent ids once (O(n)) instead of re-scanning every label for a
          // child on each label (O(n^2)): open any label that is some other label's parent.
          const parentIds = new Set();
          (a.labels || []).forEach(function (c) {
            if (c && c.parent_id != null) parentIds.add(c.parent_id);
          });
          (a.labels || []).forEach(function (l) {
            if (parentIds.has(l.id)) expandedLabels.add(l.id);
          });
        });
        syncExpandState();
      }
      navInitialized = true;
    }
    // Keep the selection valid: if an ACCOUNT-SCOPED selection's account vanished (disabled), fall
    // back to All inboxes. A unified folder/label view carries account === "" (it spans every
    // account) and must be preserved -- the old check reset it on every nav refresh because no real
    // address equals "".
    if (selection.kind !== "allinboxes" && selection.account) {
      const present = (nav.accounts || []).some(function (a) {
        return a.address === selection.account;
      });
      if (!present) selection = { kind: "allinboxes" };
    }
    renderSidebar();
  }

  // The flat label list for the picker (assigning labels to a thread). The nav gets its
  // labels per-account from /api/folders; this is only for the picker.
  async function loadLabels() {
    try {
      const payload = await getJSON("/api/labels");
      labels = (payload && payload.labels) || [];
    } catch (err) {
      labels = [];
      console.warn("Bento: /api/labels unavailable:", err);
    }
  }

  function selectAllInboxes() {
    selection = { kind: "allinboxes" };
    renderSidebar();
    searchInput.value = "";
    closeFolderDrawer();
    loadThreads();
  }

  function selectFolder(account, folder) {
    selection = { kind: "folder", account: account, folder: folder };
    renderSidebar();
    searchInput.value = "";
    closeFolderDrawer();
    loadThreads();
  }

  function selectLabel(account, id, path) {
    // ``path`` is carried for a unified label (account ""): its click shows the full cross-source
    // history (every conversation ever, Gmail + Slack), not the windowed per-account list.
    selection = { kind: "label", account: account, id: id, path: path || "" };
    renderSidebar();
    searchInput.value = "";
    closeFolderDrawer();
    loadThreads();
  }

  // --- Folder drawer (narrow screens) --------------------------------------

  function closeFolderDrawer() {
    const wasOpen = sidebar.classList.contains("is-open");
    sidebar.classList.remove("is-open");
    folderScrim.hidden = true;
    menuBtn.setAttribute("aria-expanded", "false");
    if (wasOpen && narrowMQ.matches) menuBtn.focus();
  }

  // --- Thread list ---------------------------------------------------------

  function currentTitle() {
    if (selection.kind === "allinboxes") {
      return (nav.all_inboxes && nav.all_inboxes.label) || "All inboxes";
    }
    const account = (nav.accounts || []).find(function (a) {
      return a.address === selection.account;
    });
    const who = (account && (account.display_name || account.address)) || "Account";
    if (selection.kind === "label") {
      const l = labelsById.get(selection.id);
      return who + " · " + ((l && (l.name || l.path)) || "Label");
    }
    const f = account && (account.folders || []).find(function (x) {
      return x.id === selection.folder;
    });
    return who + " · " + ((f && f.label) || "Folder");
  }

  function renderEmptyState() {
    inboxRoot.textContent = "";

    const es = el("div", "pf-v6-c-empty-state");
    const content = el("div", "pf-v6-c-empty-state__content");

    // An empty inbox view (All inboxes, or an account's Inbox) most likely means "no mail
    // pulled yet": nudge the extension. Labels and the other folders are just empty.
    const needsExtension =
      selection.kind === "allinboxes" ||
      (selection.kind === "folder" && selection.folder === "inbox");

    const titleWrap = el("div", "pf-v6-c-empty-state__title");
    titleWrap.appendChild(
      el("h2", "pf-v6-c-empty-state__title-text",
        needsExtension ? "Your inbox is empty" : (currentTitle() + " is empty"))
    );
    content.appendChild(titleWrap);

    if (needsExtension) {
      content.appendChild(
        el("div", "pf-v6-c-empty-state__body",
          "Install the Bento Chrome extension, open a Gmail tab, and click the " +
            "extension's toolbar button to pull your mail in.")
      );
      const footer = el("div", "pf-v6-c-empty-state__footer");
      const actions = el("div", "pf-v6-c-empty-state__actions");
      const link = el("a", "pf-v6-c-button pf-m-primary", null);
      link.href = "/extension/";
      link.appendChild(el("span", "pf-v6-c-button__text", "Get the browser extension"));
      actions.appendChild(link);
      footer.appendChild(actions);
      content.appendChild(footer);
    } else {
      content.appendChild(
        el("div", "pf-v6-c-empty-state__body", "Nothing here yet.")
      );
    }

    es.appendChild(content);
    inboxRoot.appendChild(es);
  }

  // Small tag-glyph button that opens the label picker. Used on rows (editing a
  // whole thread) and in the detail (editing the thread's messages).
  function labelEditButton(ariaLabel, onClick) {
    const btn = el("button", "pf-v6-c-button pf-m-link pf-m-inline bento-label-edit");
    btn.type = "button";
    btn.setAttribute("aria-label", ariaLabel);
    btn.appendChild(svgIcon("label"));
    btn.appendChild(el("span", "pf-v6-c-button__text", "Labels"));
    btn.addEventListener("click", onClick);
    return btn;
  }

  // The From column text for a thread: its participants ("Alice, me, Bob"), with the message
  // count appended when a thread has more than one message. Falls back to the sender.
  function fromText(thread) {
    const parts = Array.isArray(thread.participants) ? thread.participants.slice() : [];
    let names = parts.join(", ");
    if (!names) {
      names = (thread.from_name || "").trim() || (thread.from_address || "").trim()
        || "(unknown sender)";
    }
    return names;
  }

  // An inert icon button for the hover action strip (archive/delete/read/snooze) — wired to do
  // nothing yet, but present so the row reads like Gmail. Stops propagation so it never opens
  // the thread.
  function hoverActionButton(glyph, ariaLabel) {
    const btn = el("button", "pf-v6-c-button pf-m-plain pf-m-small bento-rowaction");
    btn.type = "button";
    btn.setAttribute("aria-label", ariaLabel);
    btn.title = ariaLabel;
    if (glyph && glyph.nodeType) {
      btn.appendChild(glyph);
    } else {
      const g = el("span", "bento-icon", glyph);
      g.setAttribute("aria-hidden", "true");
      btn.appendChild(g);
    }
    btn.addEventListener("click", function (e) { e.stopPropagation(); });
    return btn;
  }

  // Overlay a sender's profile photo on a coloured-initial avatar. The initial stays underneath, so a
  // photo that fails to load (404 from /api/avatar, offline) simply reveals it again. Bento serves the
  // bytes, so we never hit Slack's CDN directly. No-op without an avatar_url (Gmail = initials).
  function addAvatarPhoto(av, avatarUrl) {
    if (!avatarUrl) return av;
    const img = el("img", "bento-avatar__img");
    img.src = "/api/avatar?u=" + encodeURIComponent(avatarUrl);
    img.alt = "";
    img.setAttribute("aria-hidden", "true");
    img.addEventListener("error", function () { img.remove(); av.classList.remove("has-photo"); });
    av.classList.add("has-photo");
    av.appendChild(img);
    return av;
  }

  // The round avatar (mobile), a coloured initial from the first participant / sender, with the
  // sender's profile photo overlaid when one is known.
  function avatarFor(thread) {
    const label = fromText(thread);
    const initial = (label.replace(/^[^A-Za-z0-9]+/, "")[0] || "?").toUpperCase();
    const av = el("span", "bento-avatar", initial);
    av.style.backgroundColor = accountColor(thread.account);
    av.setAttribute("aria-hidden", "true");
    return addAvatarPhoto(av, thread.avatar_url);
  }

  // Build one Gmail-style list row for a thread. Desktop is a single dense line (checkbox,
  // star, account dot, From column, label chips, subject – snippet, right-aligned date that
  // becomes hover actions); the narrow layout switches to the two-line app style via CSS.
  function renderThreadRow(thread) {
    const unread = !!thread.unread;
    const item = el("li", "bento-thread" + (unread ? " is-unread" : " is-read"));
    item.setAttribute("role", "button");
    item.tabIndex = 0;
    item.setAttribute("aria-label", "Open thread: " + (thread.subject || "(no subject)"));

    // Leading controls: checkbox + a decorative star, then the account dot.
    const lead = el("div", "bento-thread__lead");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "bento-thread__cb";
    cb.setAttribute("aria-label", "Select");
    cb.checked = selectedIds.has(thread.thread_id);
    cb.addEventListener("click", function (e) { e.stopPropagation(); });
    cb.addEventListener("change", function () {
      if (cb.checked) selectedIds.add(thread.thread_id);
      else selectedIds.delete(thread.thread_id);
      item.classList.toggle("is-selected", cb.checked);
      syncToolbarSelection();
    });
    if (cb.checked) item.classList.add("is-selected");
    lead.appendChild(cb);
    const starred = !!thread.starred;
    const star = hoverActionButton(svgIcon(starred ? "star" : "starOutline"), starred ? "Unstar" : "Star");
    star.classList.add("bento-thread__star");
    if (starred) star.classList.add("is-on");
    star.addEventListener("click", function (e) {
      e.stopPropagation();
      doThreadAction("star", [thread.thread_id], !starred);
    });
    lead.appendChild(star);
    lead.appendChild(avatarFor(thread)); // shown on narrow only (CSS)
    const dot = accountDot(thread.account);
    if (dot) { dot.classList.add("bento-thread__dot"); lead.appendChild(dot); }
    item.appendChild(lead);

    // From column.
    const from = el("div", "bento-thread__from");
    from.appendChild(el("span", "bento-thread__names", fromText(thread)));
    const count = Number(thread.message_count) || 0;
    if (count > 1) from.appendChild(el("span", "bento-thread__count", String(count)));
    item.appendChild(from);

    // Body: label chips inline, then subject – snippet (single line, ellipsis).
    const body = el("div", "bento-thread__body");
    if (thread.labels && thread.labels.length) {
      const chips = labelChipRow(thread.labels);
      chips.classList.add("bento-thread__chips");
      body.appendChild(chips);
    }
    // Chat rows (Slack, Messages): title is the thread's root message (server-set `title`); a grey
    // chip shows the channel/DM ("#rhel-pm" / "DM" / "Group DM"); the snippet is prefixed with the
    // latest sender. Gmail rows are unchanged (subject as title, no chip, no sender prefix).
    const isChat = bentoIsChatSource(thread.source) || thread.chip != null;
    const titleText = (isChat && thread.title) ? thread.title : (thread.subject || "(no subject)");
    body.appendChild(el("span", "bento-thread__subject", titleText));
    if (isChat && thread.chip) {
      body.appendChild(el("span", "bento-thread__chip", thread.chip));
    }
    if (thread.snippet) {
      body.appendChild(el("span", "bento-thread__sep", " – "));
      const snip = (isChat && thread.from_name)
        ? thread.from_name + ": " + thread.snippet
        : thread.snippet;
      body.appendChild(el("span", "bento-thread__snippet", snip));
    }
    item.appendChild(body);

    // Trailing: date (default) and hover actions (archive/delete/read/snooze + labels).
    const end = el("div", "bento-thread__end");
    end.appendChild(
      thread.snoozed_until
        ? el("span", "bento-thread__date bento-thread__date--snoozed", snoozeWhenText(new Date(thread.snoozed_until)))
        : el("span", "bento-thread__date",
          formatListDate(thread.timestamp, thread.date || thread.last_received))
    );
    const actions = el("div", "bento-thread__actions");
    const archiveBtn = hoverActionButton(svgIcon("archive"), "Archive");
    archiveBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      doThreadAction("archive", [thread.thread_id]);
    });
    actions.appendChild(archiveBtn);
    const deleteBtn = hoverActionButton(svgIcon("delete"), "Delete");
    deleteBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      doThreadAction("trash", [thread.thread_id]);
    });
    actions.appendChild(deleteBtn);
    const readBtn = hoverActionButton(
      svgIcon(unread ? "unread" : "read"), unread ? "Mark as read" : "Mark as unread"
    );
    readBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      doThreadAction(unread ? "read" : "unread", [thread.thread_id]);
    });
    actions.appendChild(readBtn);
    const snoozeBtn = hoverActionButton(svgIcon("snooze"), "Snooze");
    snoozeBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      openSnoozePicker([thread.thread_id]);
    });
    actions.appendChild(snoozeBtn);
    const editBtn = labelEditButton(
      "Edit labels on thread: " + (thread.subject || "(no subject)"),
      function (e) {
        e.stopPropagation();
        openLabelPickerForThreadRow(thread, e.currentTarget || (e.target && e.target.closest("button")));
      }
    );
    actions.appendChild(editBtn);
    end.appendChild(actions);
    item.appendChild(end);

    const open = function () { openThread(thread.thread_id); };
    item.addEventListener("click", function (e) {
      // Ignore clicks on interactive children (checkbox, star, actions); only the row opens.
      if (e.target.closest("button, input") && e.target.closest("button, input") !== item) return;
      open();
    });
    item.addEventListener("keydown", function (e) {
      if (e.target !== item) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open();
      }
    });
    attachSwipe(item, thread);

    return item;
  }

  // Phone swipe-to-act on a list row (Gmail's default). A horizontal drag past a threshold runs the
  // per-direction action (archive / delete / mark read / none) through the SAME undoable path as the
  // toolbar, so it gets the undo toast. A mostly-vertical drag is left to the scroller. No-op without
  // touch (desktop never fires these). Direction→action resolves via BentoKeymap.swipeAction.
  function attachSwipe(item, thread) {
    let x0 = 0, y0 = 0, dx = 0, active = false, decided = false;
    item.addEventListener("touchstart", function (e) {
      if (e.touches.length !== 1) { active = false; return; }
      x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; dx = 0;
      active = true; decided = false;
    }, { passive: true });
    item.addEventListener("touchmove", function (e) {
      if (!active) return;
      dx = e.touches[0].clientX - x0;
      const dy = e.touches[0].clientY - y0;
      if (!decided) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        if (Math.abs(dy) >= Math.abs(dx)) { active = false; return; } // vertical: let it scroll
        decided = true;
      }
      e.preventDefault(); // horizontal swipe owns the gesture
      item.style.transform = "translateX(" + dx + "px)";
      item.classList.add("is-swiping");
      item.classList.toggle("swipe-left", dx < 0);
      item.classList.toggle("swipe-right", dx > 0);
    }, { passive: false });
    function endSwipe() {
      if (!decided) { active = false; return; }
      active = false; decided = false;
      item.classList.remove("is-swiping", "swipe-left", "swipe-right");
      item.style.transform = "";
      const threshold = Math.max(60, item.offsetWidth * 0.25);
      if (Math.abs(dx) < threshold) return; // not far enough: snapped back above
      const action = window.BentoKeymap.swipeAction(dx < 0 ? "left" : "right",
        (appSettings && appSettings.swipe) || null);
      if (action === "none") return;
      if (action === "moveto") { doMoveTo([thread.thread_id]); return; } // opens the picker, then archives
      doThreadAction(action, [thread.thread_id]); // archive | trash | read — all undoable
    }
    item.addEventListener("touchend", endSwipe, { passive: true });
    item.addEventListener("touchcancel", function () {
      active = false; decided = false;
      item.classList.remove("is-swiping", "swipe-left", "swipe-right");
      item.style.transform = "";
    }, { passive: true });
  }

  // --- Inbox category tabs (Primary / Social / Promotions / Updates / Forums) ---------
  // Gmail's inbox categories, captured by the sweep as reserved labels and surfaced per thread
  // as `categories` tokens. Shown as tabs only in an inbox view, and only when the scrape has
  // actually seen categories; filtering is purely local, like paging.
  const CATEGORY_TABS = [
    { token: "primary", label: "Primary" }, // gatehouse: allow-secret -- UI tab id, not a credential
    { token: "social", label: "Social" }, // gatehouse: allow-secret -- UI tab id, not a credential
    { token: "promotions", label: "Promotions" }, // gatehouse: allow-secret -- UI tab id, not a credential
    { token: "updates", label: "Updates" }, // gatehouse: allow-secret -- UI tab id, not a credential
    { token: "forums", label: "Forums" }, // gatehouse: allow-secret -- UI tab id, not a credential
  ];
  let categoryTab = "primary";

  function threadCategories(t) {
    return Array.isArray(t.categories) ? t.categories : [];
  }
  // Non-primary category tokens present across the loaded inbox (drives which tabs to show).
  function presentCategories() {
    const present = new Set();
    allThreads.forEach(function (t) {
      threadCategories(t).forEach(function (c) { present.add(c); });
    });
    return present;
  }
  function categoryMatches(t, token) {
    const cats = threadCategories(t);
    // Primary = inbox mail with none of the other categories; a named tab = carries that one.
    return token === "primary" ? cats.length === 0 : cats.indexOf(token) >= 0;
  }

  function renderCategoryTabs(present) {
    const tabs = el("div", "bento-cattabs");
    tabs.setAttribute("role", "tablist");
    CATEGORY_TABS.forEach(function (tab) {
      if (tab.token !== "primary" && !present.has(tab.token)) return;
      const b = el(
        "button",
        "bento-cattab" + (categoryTab === tab.token ? " is-active" : ""),
        tab.label
      );
      b.type = "button";
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(categoryTab === tab.token));
      b.addEventListener("click", function () {
        categoryTab = tab.token;
        pageIndex = 0;
        selectedIds.clear();
        applyCurrentView();
      });
      tabs.appendChild(b);
    });
    return tabs;
  }

  // --- Inbox brief (model) ------------------------------------------------------------
  // A "what needs me today" brief across accounts, shown at the top of All inboxes. Cached on
  // the server; generated on demand (a button, not auto, so it doesn't spend on every load).
  let inboxBrief = null; // { groups:[{provider,label,content}], created_at } or null until loaded

  // Light, safe plaintext cleanup of the model's markdown-ish lines (no innerHTML, ever).
  function briefLineText(line) {
    return line
      .replace(/\*\*/g, "")
      .replace(/^\s*#+\s*/, "")
      .replace(/^\s*[-*]\s+/, "• ");
  }

  // One-line teaser from brief content: first meaningful line, cleaned and clamped.
  function briefOneLine(content) {
    const lines = String(content || "").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const t = briefLineText(lines[i]).replace(/^•\s*/, "").trim();
      if (t) return t.length > 80 ? t.slice(0, 79) + "…" : t;
    }
    return "";
  }

  // Normalize a /api/brief response into provider sections, work first, dropping any that are empty.
  // Accepts the two-group shape ({groups:[{provider,content}]}) and the older single-string shape
  // ({content}), which is treated as the Work group so an older server still renders.
  function briefGroups(res) {
    if (!res) return [];
    const labelFor = function (p) { return p === "personal" ? "Personal" : "Work"; };
    let raw = [];
    if (Array.isArray(res.groups)) {
      raw = res.groups.map(function (g) {
        const provider = g.provider === "personal" ? "personal" : "work";
        return { provider: provider, label: g.label || labelFor(provider), content: g.content || "" };
      });
    } else if (res.content) {
      raw = [{ provider: "work", label: "Work", content: res.content }];
    }
    raw = raw.filter(function (g) { return String(g.content || "").trim(); });
    raw.sort(function (a, b) {
      return (a.provider === "work" ? 0 : 1) - (b.provider === "work" ? 0 : 1);
    });
    return raw;
  }

  // The brief sections to show for the current selection: both in All inboxes; only the matching
  // provider's section in a single-account view (personal → the Personal group, else Work).
  function briefVisibleGroups() {
    const groups = (inboxBrief && inboxBrief.groups) || [];
    if (selection.kind === "allinboxes") return groups;
    const want = accountProvider(selection.account) === "openrouter" ? "personal" : "work";
    return groups.filter(function (g) { return g.provider === want; });
  }

  // The inbox brief as a compact, collapsible one-line bar ("Brief · <teaser> ▸"), never a big card.
  // Tap to expand into the full brief with a Refresh/Brief-me affordance. Initial state follows the
  // "Collapsed by default" setting until the user toggles it this session.
  function renderBriefBar() {
    const prefs = briefPrefs();
    // Persisted per device (localStorage via uiState); falls back to the "collapsed by default" setting.
    const stored = uiState.briefExpanded;
    const expanded = (stored === true || stored === false) ? stored : !prefs.collapsed;
    const wrap = el("div", "bento-briefbar" + (expanded ? " is-open" : ""));

    const briefBar = el("button", "bento-briefbar__bar");
    briefBar.type = "button";
    briefBar.setAttribute("aria-expanded", String(expanded));
    briefBar.appendChild(el("span", "bento-briefbar__label", "Brief"));
    briefBar.appendChild(el("span", "bento-briefbar__sep", "·"));
    const groups = briefVisibleGroups();
    const hasBrief = groups.length > 0;
    const teaser = hasBrief ? (briefOneLine(groups[0].content) || "Ready")
      : "Summarize what needs you today";
    briefBar.appendChild(el("span", "bento-briefbar__teaser", teaser));
    briefBar.appendChild(svgIcon(expanded ? "prev" : "next", "bento-briefbar__caret"));
    briefBar.addEventListener("click", function () {
      uiState.briefExpanded = !expanded;
      persistUiState();
      applyCurrentView();
    });
    wrap.appendChild(briefBar);

    if (expanded) wrap.appendChild(renderBriefBody(groups));
    return wrap;
  }

  // The expanded brief panel: one labelled section per provider group (Work, then Personal). The label
  // only shows when more than one section is present, so a single-provider view reads clean. An empty
  // group is never passed here (briefGroups drops it), so there's never an empty Personal heading.
  function renderBriefBody(groups) {
    const body = el("div", "bento-briefbar__panel");
    const hasBrief = groups && groups.length > 0;
    const refresh = el("button", "pf-v6-c-button pf-m-link pf-m-small bento-briefbar__refresh");
    refresh.type = "button";
    refresh.textContent = hasBrief ? "Refresh" : "Brief me";
    refresh.addEventListener("click", function (e) { e.stopPropagation(); generateBrief(); });
    if (hasBrief) {
      const multi = groups.length > 1;
      groups.forEach(function (g) {
        if (multi) body.appendChild(el("div", "bento-brief__section-label", g.label));
        g.content.split("\n").forEach(function (line) {
          const t = briefLineText(line);
          body.appendChild(el("div", "bento-brief__line" + (t ? "" : " is-gap"), t));
        });
      });
      if (inboxBrief && inboxBrief.created_at) {
        body.appendChild(el("div", "bento-brief__meta", "Updated " + lastSyncedLabel(inboxBrief.created_at)));
      }
    } else {
      body.appendChild(el("div", "bento-brief__empty", "Summarize what needs you today across all accounts."));
    }
    body.appendChild(refresh);
    return body;
  }

  async function generateBrief() {
    showToast("Summarizing your inbox…", "success");
    try {
      const res = await postJSON("/api/brief", {});
      const groups = briefGroups(res);
      if (groups.length) {
        inboxBrief = { groups: groups, created_at: res && res.created_at };
      } else {
        showToast("Inbox brief needs the model configured.", "danger");
      }
    } catch (err) {
      showToast("Couldn't generate the brief.", "danger");
    }
    applyCurrentView();
  }

  // Load the cached brief (if any) when showing All inboxes, so it appears without a round of
  // generation. Best-effort; leaves the card's "Brief me" affordance when none is cached.
  async function loadCachedBrief() {
    try {
      const res = await getJSON("/api/brief");
      const groups = briefGroups(res);
      inboxBrief = groups.length ? { groups: groups, created_at: res && res.created_at } : null;
    } catch (err) {
      console.warn("Bento: loading inbox brief failed", err);
      inboxBrief = null;
    }
  }

  // Run a server-side search of ALL stored mail (Enter in the box). Replaces the list until cleared.
  async function runSearch() {
    const q = searchInput.value.trim();
    if (!q) { clearSearch(); return; }
    searchMode = true;
    searchQuery = q;
    pageIndex = 0;
    cursorIndex = -1;
    selectedIds.clear();
    renderSidebar(); // drop the nav highlight while searching
    inboxRoot.textContent = "";
    inboxRoot.appendChild(el("div", "bento-status", "Searching…"));
    const seq = ++loadSeq;
    try {
      const payload = await getJSON("/api/threads?limit=200&q=" + encodeURIComponent(q));
      if (seq !== loadSeq) return;
      searchResults = (payload && payload.threads) || [];
      applyCurrentView();
    } catch (err) {
      if (seq !== loadSeq) return;
      searchResults = [];
      inboxRoot.textContent = "";
      showError("Couldn't run the search.");
    }
  }

  // Leave search mode and return to the current nav view (allThreads is still loaded).
  function clearSearch() {
    searchMode = false;
    searchResults = [];
    searchQuery = "";
    searchInput.value = "";
    pageIndex = 0;
    renderSidebar(); // restore the nav highlight
    applyCurrentView();
  }

  // The "Search results for …" header with a clear (×) button, shown above server-search results.
  function renderSearchHeader(count) {
    const header = el("div", "bento-search-header");
    header.appendChild(el("span", "bento-search-header__text",
      "Search results for “" + searchQuery + "” (" + count + ")"));
    const clear = el("button", "bento-search-header__clear");
    clear.type = "button";
    clear.setAttribute("aria-label", "Clear search");
    clear.textContent = "×";
    clear.addEventListener("click", clearSearch);
    header.appendChild(clear);
    return header;
  }

  // Render server-search results: no client filter, no category tabs, just the header + paged list.
  function renderSearchView() {
    filteredThreads = searchResults;
    const pageCount = Math.max(1, Math.ceil(filteredThreads.length / PAGE_SIZE));
    if (pageIndex > pageCount - 1) pageIndex = pageCount - 1;
    if (pageIndex < 0) pageIndex = 0;
    const start = pageIndex * PAGE_SIZE;
    pageThreads = filteredThreads.slice(start, start + PAGE_SIZE);
    inboxRoot.textContent = "";
    inboxRoot.appendChild(renderSearchHeader(filteredThreads.length));
    if (filteredThreads.length === 0) {
      inboxRoot.appendChild(el("div", "bento-status", "No mail matches “" + searchQuery + "”."));
      return;
    }
    inboxRoot.appendChild(renderListToolbar());
    const ul = el("ul", "pf-v6-c-data-list pf-m-compact bento-list");
    ul.setAttribute("role", "list");
    ul.setAttribute("aria-label", "Search results");
    pageThreads.forEach(function (t) { ul.appendChild(renderThreadRow(t)); });
    inboxRoot.appendChild(ul);
    reapplyCursor();
  }

  // Render allThreads through the search filter, then the category tab, one page at a time.
  // Render the list, then mirror the view (selection + page) into the hash so back/reload restore it.
  function applyCurrentView() {
    renderCurrentView();
    syncListHash();
  }

  function renderCurrentView() {
    if (searchMode) { renderSearchView(); return; }
    const q = searchInput.value.trim().toLowerCase();
    let list = q
      ? allThreads.filter(function (t) {
          const labelText = (t.labels || [])
            .map(function (l) { return (l.name || "") + " " + (l.path || ""); })
            .join(" ");
          const hay = [t.from_name, t.from_address, t.subject, t.snippet, labelText]
            .map(function (x) { return String(x || "").toLowerCase(); })
            .join(" ");
          return hay.indexOf(q) >= 0;
        })
      : allThreads.slice();

    // Category tabs apply only in an inbox view, and only once the scrape has seen categories.
    const present = presentCategories();
    const showTabs = isInboxView() && present.size > 0;
    if (showTabs) {
      // Clamp to an existing tab (Primary always exists when the bar shows).
      if (categoryTab !== "primary" && !present.has(categoryTab)) categoryTab = "primary";
      list = list.filter(function (t) { return categoryMatches(t, categoryTab); });
    }
    filteredThreads = list;

    // Clamp the page to the current list, then slice it.
    const pageCount = Math.max(1, Math.ceil(filteredThreads.length / PAGE_SIZE));
    if (pageIndex > pageCount - 1) pageIndex = pageCount - 1;
    if (pageIndex < 0) pageIndex = 0;
    const start = pageIndex * PAGE_SIZE;
    pageThreads = filteredThreads.slice(start, start + PAGE_SIZE);

    inboxRoot.textContent = "";
    // The Inbox brief: a one-line collapsible bar at the top of All inboxes, only when enabled here.
    if (selection.kind === "allinboxes" && briefEnabledHere()) inboxRoot.appendChild(renderBriefBar());
    if (showTabs) inboxRoot.appendChild(renderCategoryTabs(present));

    if (filteredThreads.length === 0) {
      if (q) {
        inboxRoot.appendChild(el("div", "bento-status", "No messages match your search."));
      } else if (showTabs) {
        // Empty tab, but mail exists in others: keep the tabs, say this one's empty.
        inboxRoot.appendChild(el("div", "bento-status", "Nothing in this category."));
      } else {
        renderEmptyState();
      }
      return;
    }
    inboxRoot.appendChild(renderListToolbar());
    const ul = el("ul", "pf-v6-c-data-list pf-m-compact bento-list");
    ul.setAttribute("role", "list");
    ul.setAttribute("aria-label", currentTitle() + " threads");
    pageThreads.forEach(function (t) { ul.appendChild(renderThreadRow(t)); });
    inboxRoot.appendChild(ul);
    reapplyCursor();
  }

  // Thread-ids on the current page (used by select-all and the toolbar actions).
  function pageIds() {
    return pageThreads.map(function (t) { return t.thread_id; });
  }


  // The Gmail-style toolbar above the list: a select-all checkbox (with dropdown caret),
  // refresh and a ⋮ menu on the left; "1–N of N" with ‹ › paging on the right. The select-all
  // checkbox, Refresh and paging are wired; the caret and ⋮ menu are decorative. Category tabs
  // (Primary/Promotions/…) are intentionally omitted, since the scrape does not expose Gmail's
  // categories, per spec ("hide the tab bar if not").
  // References into the live toolbar so selection changes can refresh it in place
  // (without re-rendering every row). Rebuilt each time renderListToolbar runs.
  let toolbarSelectAll = null;
  let toolbarSelActions = null;

  function renderListToolbar() {
    const total = filteredThreads.length;
    const listbar = el("div", "bento-listbar");

    const left = el("div", "bento-listbar__left");
    const selWrap = el("span", "bento-listbar__select");
    const sel = document.createElement("input");
    sel.type = "checkbox";
    sel.setAttribute("aria-label", "Select all on this page");
    sel.addEventListener("click", function (e) { e.stopPropagation(); });
    sel.addEventListener("change", function () {
      const ids = pageIds();
      if (sel.checked) ids.forEach(function (id) { selectedIds.add(id); });
      else ids.forEach(function (id) { selectedIds.delete(id); });
      applyCurrentView(); // re-render rows to reflect the bulk change
    });
    toolbarSelectAll = sel;
    selWrap.appendChild(sel);
    selWrap.appendChild(el("span", "bento-listbar__caret", "▾"));
    left.appendChild(selWrap);

    const refresh = el("button", "pf-v6-c-button pf-m-plain pf-m-small bento-listbar__refresh");
    refresh.type = "button";
    const refreshHint = "Refresh" + (lastSyncText ? " · " + lastSyncText : "");
    refresh.setAttribute("aria-label", refreshHint);
    refresh.title = refreshHint;
    if (syncing) refresh.classList.add("is-spinning");
    refresh.appendChild(el("span", "bento-icon", "⟳"));
    refresh.addEventListener("click", function () { refreshBtn.click(); });
    toolbarRefreshEl = refresh; // so setSyncing can spin it and setSyncStatus can retitle it
    left.appendChild(refresh);

    // Selection actions: archive / delete / read / unread / star, acting on every
    // ticked thread. Hidden until something on the page is selected.
    const selActions = el("div", "bento-listbar__selactions");
    function barAction(glyph, label, fn) {
      const b = el("button", "pf-v6-c-button pf-m-plain pf-m-small");
      b.type = "button"; b.setAttribute("aria-label", label); b.title = label;
      b.appendChild(el("span", "bento-icon", glyph));
      b.addEventListener("click", function () {
        const ids = Array.from(selectedIds);
        if (ids.length) fn(ids);
      });
      return b;
    }
    selActions.appendChild(barAction("\u{1F5C4}", "Archive selected",
      function (ids) { doThreadAction("archive", ids); }));
    selActions.appendChild(barAction("\u{1F4C1}", "Move selected to…",
      function (ids) { doMoveTo(ids); }));
    selActions.appendChild(barAction("\u{1F5D1}", "Delete selected",
      function (ids) { doThreadAction("trash", ids); }));
    selActions.appendChild(barAction("✉", "Mark selected read",
      function (ids) { doThreadAction("read", ids); }));
    selActions.appendChild(barAction("✓", "Mark selected unread",
      function (ids) { doThreadAction("unread", ids); }));
    selActions.appendChild(barAction("★", "Star selected",
      function (ids) { doThreadAction("star", ids, true); }));
    toolbarSelActions = selActions;
    left.appendChild(selActions);

    const more = el("button", "pf-v6-c-button pf-m-plain pf-m-small");
    more.type = "button";
    more.setAttribute("aria-label", "More");
    more.title = "More";
    more.appendChild(el("span", "bento-icon", "⋮"));
    left.appendChild(more);
    listbar.appendChild(left);

    const right = el("div", "bento-listbar__right");
    const start = total > 0 ? pageIndex * PAGE_SIZE + 1 : 0;
    const end = Math.min(total, (pageIndex + 1) * PAGE_SIZE);
    const range = total > 0 ? start + "–" + end + " of " + total : "0 of 0";
    right.appendChild(el("span", "bento-listbar__range", range));
    const prev = el("button", "pf-v6-c-button pf-m-plain pf-m-small");
    prev.type = "button"; prev.disabled = pageIndex <= 0;
    prev.setAttribute("aria-label", "Newer"); prev.appendChild(el("span", "bento-icon", "‹"));
    prev.addEventListener("click", function () {
      if (pageIndex > 0) { pageIndex -= 1; applyCurrentView(); }
    });
    const next = el("button", "pf-v6-c-button pf-m-plain pf-m-small");
    next.type = "button"; next.disabled = end >= total;
    next.setAttribute("aria-label", "Older"); next.appendChild(el("span", "bento-icon", "›"));
    next.addEventListener("click", function () {
      if (end < total) { pageIndex += 1; applyCurrentView(); }
    });
    right.appendChild(prev);
    right.appendChild(next);
    listbar.appendChild(right);

    syncToolbarSelection();
    return listbar;
  }

  // Reflect the current selection in the toolbar: the select-all tri-state and whether
  // the bulk-action group is shown.
  function syncToolbarSelection() {
    const onPage = pageIds().filter(function (id) { return selectedIds.has(id); }).length;
    if (toolbarSelectAll) {
      toolbarSelectAll.checked = onPage > 0 && onPage === pageThreads.length;
      toolbarSelectAll.indeterminate = onPage > 0 && onPage < pageThreads.length;
    }
    if (toolbarSelActions) {
      toolbarSelActions.classList.toggle("is-shown", selectedIds.size > 0);
    }
  }

  async function loadThreads(targetPage) {
    // Loading a nav view always exits server-search mode (a nav click clears the search box too).
    searchMode = false;
    searchResults = [];
    cursorIndex = -1;
    alertSection.hidden = true;
    alertSection.textContent = "";
    inboxRoot.textContent = "";
    inboxRoot.appendChild(el("div", "bento-status", "Loading…"));
    // A unified label (account "", with a path) shows the FULL cross-source history via the dedicated
    // endpoint -- every Gmail + Slack conversation ever carrying it, not just the sync window -- because
    // Scott wants "all the comms I've had with <customer> over time".
    const unifiedLabel =
      selection.kind === "label" && !selection.account && selection.path;
    let url;
    if (unifiedLabel) {
      url = "/api/labels/" + encodeURIComponent(selection.path) + "/conversations";
    } else {
      url = "/api/threads?limit=200";
    }
    if (!unifiedLabel && selection.kind === "label") {
      url += "&label=" + encodeURIComponent(selection.id);
      if (selection.account) url += "&account=" + encodeURIComponent(selection.account);
    } else if (selection.kind === "folder") {
      url +=
        "&account=" + encodeURIComponent(selection.account) +
        "&folder=" + encodeURIComponent(selection.folder);
    }
    // kind === "allinboxes": no account/folder params -> server unions enabled inboxes.
    // Guard against out-of-order resolves: if Scott clicks All Mail then Inbox, the slower
    // All-Mail fetch must not overwrite the inbox once it finally lands. Each call takes a
    // token; a stale token (a newer load started) bails without touching state or the DOM.
    const seq = ++loadSeq;
    // Stale-while-revalidate: paint the cached list for this view instantly (no
    // network), then fetch fresh below and re-render. A cold cache just skips this.
    if (bentoCache) {
      // Instant list paint from cache. getList swallows and logs its own failures
      // (returning null), so a cache fault just falls through to the network load.
      const cachedList = await bentoCache.getList(selection);
      if (seq === loadSeq && cachedList && cachedList.length) {
        allThreads = cachedList;
        pageIndex = typeof targetPage === "number" && targetPage > 0 ? targetPage : 0;
        applyCurrentView();
      }
    }
    try {
      const payload = await getJSON(url);
      if (seq !== loadSeq) return;
      // The full-history endpoint returns ``conversations``; the thread list returns ``threads``.
      allThreads = (payload && (payload.threads || payload.conversations)) || [];
      if (bentoCache) bentoCache.putList(selection, allThreads);
      // Default to page 0; a route restore (back/reload) passes the page to land on, clamped in
      // applyCurrentView once the filtered length is known.
      pageIndex = typeof targetPage === "number" && targetPage > 0 ? targetPage : 0;
      selectedIds.clear();
      // Only fetch the brief when it's enabled for this device (no model call otherwise).
      if (selection.kind === "allinboxes" && briefEnabledHere()) await loadCachedBrief();
      else inboxBrief = null;
      if (seq !== loadSeq) return;
      applyCurrentView();
    } catch (err) {
      if (seq !== loadSeq) return;
      allThreads = [];
      inboxRoot.textContent = "";
      showError("Couldn't reach the Bento service.");
    }
  }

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
})();
