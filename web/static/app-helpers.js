// Bento web app — shared helpers (theme, UI state, small helpers, icons, error alert). Split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js
// parts. Shared state is in app-state.js (loaded first).
"use strict";

  // --- Theme (dark mode) ---------------------------------------------------
  // localStorage is the source of truth (read synchronously pre-paint by an inline script in the head,
  // so there's no flash). Choice is "system" | "light" | "dark". We toggle PatternFly's OWN dark theme
  // class on <html> rather than hand-rolling colors, and keep the PWA status-bar <meta theme-color> in
  // step. In dark mode the message iframe is recolored Gmail-style inside its srcdoc (app-thread.js
// wrapEmailHtml) -- the email goes on a dark surface with light text, while images keep their colors.
  const THEME_KEY = "bento-theme";
  // The bundled PatternFly is v6, whose dark-theme class is pf-v6-theme-dark (pf-v5-theme-dark is a
  // no-op here). Keep this in sync with the pre-paint script in index.html.
  const PF_DARK_CLASS = "pf-v6-theme-dark";
  const THEME_COLOR_LIGHT = "#f2f2f2";
  const THEME_COLOR_DARK = "#1b1d21";
  function themeChoice() {
    try { return localStorage.getItem(THEME_KEY) || "system"; } catch (e) { return "system"; }
  }
  function applyTheme() {
    const choice = themeChoice();
    // On "system", follow the OS preference via matchMedia (guarded: unavailable -> light).
    let dark = choice === "dark";
    if (!dark && choice === "system") {
      try { dark = window.matchMedia("(prefers-color-scheme: dark)").matches; } catch (e) { console.warn("Bento: matchMedia unavailable", e); dark = false; }
    }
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
  // Read the persisted UI state (guarded against private mode / bad JSON -> empty object).
  let uiState;
  try { uiState = JSON.parse(localStorage.getItem(UI_STATE_KEY) || "{}") || {}; }
  catch (e) { console.warn("Bento: loading UI state failed", e); uiState = {}; }
  function persistUiState() {
    try { localStorage.setItem(UI_STATE_KEY, JSON.stringify(uiState)); } catch (e) { console.warn("Bento: UI state not persisted", e); }
  }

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

  // Label picker targets. The picker edits a set of TARGET THREADS, each
  // { thread_id, account, labels: [labelObj] } -- the labels the caller already holds, so opening
  // never fetches message bodies and applying is one request per thread (a2887).
  let pickerTargets = [];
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
    call: "M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z",
    video: "M8 5v14l11-7z",
    photo: "M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z",
    audio: "M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5-3c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z",
    file: "M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z",
    link: "M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z",
    archive: "M20.54 5.23l-1.39-1.68C18.88 3.21 18.47 3 18 3H6c-.47 0-.88.21-1.16.55L3.46 5.23C3.17 5.57 3 6.02 3 6.5V19c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V6.5c0-.48-.17-.93-.46-1.27zM12 17.5L6.5 12H10v-2h4v2h3.5L12 17.5zM5.12 5l.82-1h12l.93 1H5.12z",
    inbox: "M19 3H4.99c-1.11 0-1.98.9-1.98 2L3 19c0 1.1.88 2 1.99 2H19c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 12h-4c0 1.66-1.35 3-3 3s-3-1.34-3-3H4.99V5H19v10zm-3-5h-2V7h-4v3H8l4 4 4-4z",
    delete: "M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z",
    unread: "M20 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z",
    read: "M12 2C6.49 2 2 6.49 2 12s4.49 10 10 10 10-4.49 10-10S17.51 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z",
    snooze: "M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z",
    move: "M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z",
    inbox: "M19 3H4.99c-1.11 0-1.98.9-1.98 2L3 19c0 1.1.88 2 1.99 2H19c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 12h-4c0 1.66-1.35 3-3 3s-3-1.34-3-3H4.99V5H19v10zm-3-5h-2V7h-4v3H8l4 4 4-4z",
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

  // --- Shared email-action set --------------------------------------------
  // ONE source of truth for the email action buttons' icon + tooltip wording, so the open-conversation
  // (reader) toolbar in app-thread.js and the list bulk toolbar in app-inbox.js can't drift in icon,
  // order or wording (a2885). Both import these: the reader reads BENTO_ACTIONS[key] for each button it
  // shows, the bulk toolbar renders BENTO_BULK_ORDER in order. Icons are named svgIcon() icons, never emoji.
  const BENTO_ACTIONS = {
    archive: { icon: "archive", label: "Archive" },
    delete:  { icon: "delete",  label: "Delete" },
    read:    { icon: "read",    label: "Mark read" },
    unread:  { icon: "unread",  label: "Mark unread" },
    snooze:  { icon: "snooze",  label: "Snooze" },
    move:    { icon: "move",    label: "Move to" },
    label:   { icon: "label",   label: "Labels" },
    spam:    { icon: "spam",    label: "Report spam" },
  };
  // The list bulk toolbar's actions, in the reader toolbar's left-to-right order. Mark read and mark
  // unread are both shown (a selection can mix states); the reader shows one toggling button instead.
  // Both toolbars build their buttons with cardIcon(svgIcon(icon), label, fn) off these descriptors.
  const BENTO_BULK_ORDER = ["archive", "delete", "read", "unread", "snooze", "move", "label"];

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
    // A day-only source label (a Messages weekday / "Dec 20" / "yesterday") lands at local midnight: it
    // carries no time-of-day, so even when it is today, show the date, never a fabricated "12:00 AM".
    const dayOnly = d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0;
    if (sameDay && !dayOnly) {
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

  // POST/PATCH JSON and parse the JSON reply; throws on a non-2xx so callers can toast, with the server's own
  // ``reason`` when it gave one.
  function postJSON2(method, url, body) {
    return fetch(url, {
      method: method,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    }).then(async function (resp) {
      if (resp.ok) return resp.json();
      const said = await resp.json().catch(function (err) { // not every refusal is JSON
        console.warn("Bento: no reason came with HTTP " + resp.status, err);
        return null;
      });
      throw Object.assign(new Error("HTTP " + resp.status), { reason: (said && said.error) || "" });
    });
  }

  // DELETE a draft, saying plainly when the server refuses it (409, already being sent) so a discard that
  // didn't happen never looks like it did (a2828). Resolves true when gone, false when refused.
  function deleteDraft(id) {
    return fetch("/api/drafts/" + encodeURIComponent(id), { method: "DELETE" }).then(function (resp) {
      if (resp.status === 409) { showToast("That message is already being sent, so it can't be discarded.", "danger"); return false; }
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      return true;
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

// Node export for unit tests (the browser ignores this). Exposes the pure date helpers only.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { formatListDate, parseDate, deleteDraft, BENTO_ACTIONS, BENTO_BULK_ORDER };
}

