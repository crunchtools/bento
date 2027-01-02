// Part of the Bento web app, split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; all parts share one global lexical scope. Shared state
// lives in app-state.js, loaded first.
"use strict";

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
  // Scott's own identity (name + address from his sent Gmail), loaded from /api/accounts, for the
  // initial on his own-message avatars. Account display names are account labels, not his name.
  let selfIdent = { name: "", address: "" };
  let labels = []; // flat list from /api/labels (every account), the picker's fallback
  let pickerLabels = []; // the open picker's list: the target thread's account's labels, or `labels`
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
  // Conversations optimistically snoozed (#121 step 9): hidden from the list the moment Scott picks a time,
  // before the POST confirms. The view filters these out; a confirmed snooze drops the row from allThreads,
  // a refused one just clears the id here so the row reappears in its canonical place. A Set, so overlapping
  // snoozes compose without index math.
  const snoozePendingIds = new Set();
  let loadSeq = 0; // monotonic token: only the latest loadThreads() may touch allThreads/render
  let threadLoadSeq = 0; // monotonic token: only the latest renderThread() may touch currentThread/detail UI
  // Server-side search (Enter in the box): searches ALL stored mail via /api/threads?q=, replacing
  // the list until cleared. Distinct from the live as-you-type filter of the current view.
  let searchMode = false;
  let searchResults = [];
  let searchShownIds = new Set(); // thread ids in searchResults, kept in step so Load more dedups without rescanning
  let searchQuery = "";
  let searchPending = false; // the first read of the results hasn't answered yet
  const SEARCH_PAGE = 25; // results shown at first, and how many more each "Load more" brings (a2988)
  let searchWanted = SEARCH_PAGE; // how many results to show: a page, and one more per "Load more"
  let searchUnloaded = 0; // matches the server holds beyond the ones in searchResults
  let searchLoadingMore = false;
  let searchReadSeq = 0; // numbers each read of the results ...
  let searchShownSeq = 0; // ... and the one on screen, so a slow read can't replace a later one
  // Platform phrase search (a2871): the enabled accounts (with their source kind) cached from
  // /api/accounts so runSearch can pick the searchable ones without re-fetching; and the per-source
  // "searching…" strip model + its end-state meta, kept here so re-rendering the search view (threads
  // re-fetched as older hits merge) repaints the strip in place instead of losing it.
  let enabledAccounts = [];
  // A phrase search fired in the gap after the inbox shows but before startup has read the enabled accounts
  // (/api/accounts, loadAccountPrefs) and the source declarations (/api/sources) would compute an empty submit
  // set and quietly search nothing (a2871 follow-up). startPlatformSearch awaits these two settle-gates -- each
  // resolved once its first read lands, success or failure -- so the search waits for the values it needs WITHOUT
  // either read gating first render. accountsReadOk records whether any accounts read has succeeded, so a first
  // read that failed (loadAccountPrefs swallows its error) is retried once at search time rather than left empty.
  function bentoSettleGate() {
    let resolve;
    let settled = false;
    const promise = new Promise(function (r) { resolve = r; });
    return { promise: promise, settle: function () { if (!settled) { settled = true; resolve(); } } };
  }
  const accountsReadGate = bentoSettleGate();
  const sourcesReadGate = bentoSettleGate();
  let accountsReadOk = false;
  let searchStripRows = [];
  let searchStripMeta = { done: false, atDeadline: false };
  // Sync/refresh UI state: the last freshness line (now carried on the toolbar ⟳), whether a sync is
  // in flight (so the ⟳ spins), and a ref to the current toolbar ⟳ (rebuilt each render).
  let lastSyncText = "";
  let syncing = false;
  // A nav click (including re-clicking the current view) re-fetches the list; the toolbar ⟳ spins
  // while that fetch is in flight, so a re-click is never silent (a2872). Separate from `syncing`
  // (the heavier /api/sync pull) so the two never clobber each other's spin state. Still set when a search
  // took over before the list was read, and set when the list changes during one: clearSearch then reads it (a3000).
  let listReloading = false;
  let listAskedAt = 0; // when allThreads was asked of the server; 0 for a cached copy, whose age isn't known
  let toolbarRefreshEl = null;
  let currentThread = null; // open thread detail
  let viewMode = "summary"; // "summary" (default) | "original"
  let accountTabs = {}; // address -> saved default reading tab ("summary"|"original"); server-backed
  let accountAi = {};   // address -> { provider, keyPresent }: per-account AI routing, server-backed
  let accountsListEl = null; // the live Settings → Accounts list container, so a colour save can repaint it
  let appSettings = {}; // the free-form /api/settings object, fetched once at boot for client prefs
